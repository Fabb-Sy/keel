import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { type Clock, err, ok, type Result, systemClock } from "@keel/core";
import { chunkMarkdown } from "./chunking.js";
import { calendarDate, DEFAULT_TIME_ZONE } from "./dates.js";
import { type FrontMatter, parseMarkdownDocument } from "./front-matter.js";
import { l2Normalize } from "./ranking.js";
import type { Embedder, KbChunk, KbDocument, KnowledgeStore } from "./types.js";

export interface IngestOptions {
  /** Directory of Markdown files with front matter (searched recursively). */
  dir: string;
  store: KnowledgeStore;
  embedder: Embedder;
  clock?: Clock;
  timeZone?: string;
  /** Target minimum tokens before adjacent small sibling sections are merged. */
  minTokens?: number;
  /** Upper bound of tokens per chunk. */
  maxTokens?: number;
  /** Texts per `embed` call. */
  batchSize?: number;
}

export interface IngestReport {
  /** Documents written as a new revision. */
  published: Array<{ documentId: string; revision: number }>;
  unchanged: string[];
  /** Stored documents removed because their file is gone, now a draft, or expired. */
  deleted: string[];
  skipped: Array<{ path: string; documentId: string; reason: "draft" | "expired" }>;
  /** Published documents whose `review_date` has passed; they stay live. */
  reviewOverdue: string[];
  chunksEmbedded: number;
  chunksReused: number;
}

export type IngestError = {
  kind: "invalid_documents";
  issues: Array<{ path: string; message: string }>;
};

interface SourceDocument {
  path: string;
  frontMatter: FrontMatter;
  body: string;
}

const DEFAULT_BATCH_SIZE = 100;

/**
 * Syncs a directory of Markdown documents into a store. Drafts and expired documents are not
 * published (and are removed if an older revision was). Only chunks whose content hash or
 * embedding model changed are re-embedded; each changed document is published atomically.
 * If any file has invalid front matter, nothing is written.
 */
export async function ingestMarkdownDir(
  options: IngestOptions,
): Promise<Result<IngestReport, IngestError>> {
  const { store, embedder } = options;
  const asOf = calendarDate(
    (options.clock ?? systemClock).now(),
    options.timeZone ?? DEFAULT_TIME_ZONE,
  );
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;

  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new Error(`invalid batchSize: ${batchSize}`);
  }

  const loaded = await loadSources(options.dir);
  if (!loaded.ok) return loaded;

  const report: IngestReport = {
    published: [],
    unchanged: [],
    deleted: [],
    skipped: [],
    reviewOverdue: [],
    chunksEmbedded: 0,
    chunksReused: 0,
  };

  const live: SourceDocument[] = [];
  for (const source of loaded.value) {
    const { id, status, expiry_date: expiry } = source.frontMatter;
    if (status === "draft") {
      report.skipped.push({ path: source.path, documentId: id, reason: "draft" });
    } else if (expiry !== undefined && expiry <= asOf) {
      report.skipped.push({ path: source.path, documentId: id, reason: "expired" });
    } else {
      live.push(source);
    }
  }

  const liveIds = new Set(live.map((source) => source.frontMatter.id));
  const stale = (await store.listDocumentIds()).filter((id) => !liveIds.has(id));
  if (stale.length > 0) {
    await store.deleteDocuments(stale);
    report.deleted.push(...stale);
  }

  for (const source of live) {
    const { document, drafts } = prepareDocument(
      source,
      embedder.model,
      options.minTokens,
      options.maxTokens,
    );
    if (source.frontMatter.review_date < asOf) report.reviewOverdue.push(document.id);

    const state = await store.getDocumentState(document.id);
    if (
      state?.contentHash === document.contentHash &&
      state.chunks.length === drafts.length &&
      state.chunks.every(
        (chunk) =>
          chunk.embedding.length === embedder.dimensions && chunk.embeddingModel === embedder.model,
      )
    ) {
      report.unchanged.push(document.id);
      continue;
    }

    const reusable = new Map<string, number[]>();
    for (const chunk of state?.chunks ?? []) {
      if (chunk.embedding.length !== embedder.dimensions) continue;
      reusable.set(reuseKey(chunk.embeddingModel, chunk.contentHash), chunk.embedding);
    }
    const missing = drafts.filter(
      (draft) => !reusable.has(reuseKey(embedder.model, draft.contentHash)),
    );
    const fresh = await embedAll(
      embedder,
      missing.map((draft) => draft.embedInput),
      batchSize,
    );
    missing.forEach((draft, index) => {
      const vector = fresh[index];
      if (vector) reusable.set(reuseKey(embedder.model, draft.contentHash), vector);
    });
    report.chunksEmbedded += missing.length;
    report.chunksReused += drafts.length - missing.length;

    const chunks: KbChunk[] = drafts.map((draft) => {
      const embedding = reusable.get(reuseKey(embedder.model, draft.contentHash));
      if (!embedding) throw new Error(`no embedding for chunk ${draft.id}`);
      return {
        id: draft.id,
        documentId: document.id,
        ordinal: draft.ordinal,
        section: draft.section,
        text: draft.text,
        tokenCount: draft.tokenCount,
        contentHash: draft.contentHash,
        embeddingModel: embedder.model,
        embedding,
      };
    });
    const { revision } = await store.publishDocument({ document, chunks });
    report.published.push({ documentId: document.id, revision });
  }

  return ok(report);
}

/** The text embedded for a chunk: title and heading path give the vector its context. */
export function embeddingInput(title: string, section: string, text: string): string {
  return `${title}\n${section}\n\n${text}`;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function reuseKey(model: string, contentHash: string): string {
  return `${model}\u0000${contentHash}`;
}

function prepareDocument(
  source: SourceDocument,
  embeddingModel: string,
  minTokens: number | undefined,
  maxTokens: number | undefined,
): {
  document: KbDocument;
  drafts: Array<{
    id: string;
    ordinal: number;
    section: string;
    text: string;
    tokenCount: number;
    contentHash: string;
    embedInput: string;
  }>;
} {
  const fm = source.frontMatter;
  const drafts = chunkMarkdown(source.body, {
    title: fm.title,
    ...(minTokens === undefined ? {} : { minTokens }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  }).map((draft) => {
    const embedInput = embeddingInput(fm.title, draft.section, draft.text);
    const contentHash = sha256(embedInput);
    return {
      ...draft,
      id: `${fm.id}:${draft.ordinal}:${contentHash.slice(0, 12)}`,
      contentHash,
      embedInput,
    };
  });

  const metadata = {
    id: fm.id,
    title: fm.title,
    owner: fm.owner,
    audience: fm.audience,
    lang: fm.lang,
    effectiveDate: fm.effective_date,
    reviewDate: fm.review_date,
    expiryDate: fm.expiry_date ?? null,
    sourcePath: source.path,
  };
  const contentHash = sha256(
    JSON.stringify({ metadata, embeddingModel, chunks: drafts.map((draft) => draft.contentHash) }),
  );
  return { document: { ...metadata, status: fm.status, contentHash }, drafts };
}

async function embedAll(
  embedder: Embedder,
  texts: string[],
  batchSize: number,
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    const result = await embedder.embed(batch);
    if (result.length !== batch.length) {
      throw new Error(`embedder returned ${result.length} vectors for ${batch.length} texts`);
    }
    for (const vector of result) {
      if (vector.length !== embedder.dimensions) {
        throw new Error(
          `embedder ${embedder.model} returned ${vector.length} dimensions, expected ${embedder.dimensions}`,
        );
      }
      vectors.push(l2Normalize(vector));
    }
  }
  return vectors;
}

async function loadSources(dir: string): Promise<Result<SourceDocument[], IngestError>> {
  const issues: IngestError["issues"] = [];
  const sources: SourceDocument[] = [];
  const seen = new Map<string, string>();

  for (const file of await listMarkdownFiles(dir)) {
    const path = relative(dir, file).split(sep).join("/");
    const parsed = parseMarkdownDocument(await readFile(file, "utf8"));
    if (!parsed.ok) {
      issues.push({ path, message: parsed.error });
      continue;
    }
    const { id } = parsed.value.frontMatter;
    const previous = seen.get(id);
    if (previous !== undefined) {
      issues.push({ path, message: `duplicate document id '${id}' (also in ${previous})` });
      continue;
    }
    seen.set(id, path);
    sources.push({ path, ...parsed.value });
  }
  return issues.length > 0 ? err({ kind: "invalid_documents", issues }) : ok(sources);
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.toLowerCase().endsWith(".md") &&
        entry.name.toLowerCase() !== "readme.md" &&
        !entry.name.startsWith("_"),
    )
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}
