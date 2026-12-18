import { readdirSync, readFileSync } from "node:fs";
import {
  type Clock,
  err,
  type KnowledgeError,
  type KnowledgeHit,
  type KnowledgePort,
  type LlmError,
  type LlmMessage,
  type LlmPort,
  ok,
  type Result,
  type StudentId,
} from "@keel/core";
import type {
  RetentionRecord,
  ScheduledSession,
  StudentDirectory,
  StudentLookupError,
} from "../src/student-directory.js";

export function fixedClock(iso: string): Clock {
  const date = new Date(iso);
  return { now: () => new Date(date) };
}

export interface LlmCall {
  messages: readonly LlmMessage[];
  schemaName: string;
  jsonSchema: Record<string, unknown>;
  meta: { agent: string; promptVersion: string };
}

/**
 * A fake LlmPort. `respond` returns either the raw model JSON (validated through the caller's
 * `parse`, as the real adapter does) or an `LlmError`.
 */
export function createFakeLlm(
  respond: (call: LlmCall) => unknown | { error: LlmError },
): LlmPort & { calls: LlmCall[] } {
  const calls: LlmCall[] = [];
  return {
    calls,
    async generateObject(input) {
      const call: LlmCall = {
        messages: input.messages,
        schemaName: input.schemaName,
        jsonSchema: input.jsonSchema,
        meta: input.meta,
      };
      calls.push(call);
      const raw = respond(call);
      if (typeof raw === "object" && raw !== null && "error" in raw) {
        return err((raw as { error: LlmError }).error);
      }
      try {
        return ok({
          object: input.parse(raw),
          model: "fake-model",
          usage: { inputTokens: 100, outputTokens: 20, costMicros: 0 },
        });
      } catch (cause) {
        return err({ kind: "invalid_output", detail: String(cause) });
      }
    },
    async embed() {
      throw new Error("embed is not used by agents");
    },
  };
}

interface KbChunk extends KnowledgeHit {
  audience: "public" | "staff";
}

const KB_DIR = new URL("../../../examples/demo-academy/kb/", import.meta.url);

function frontMatter(source: string): { meta: Record<string, string>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source);
  if (match === null) throw new Error("KB file without front matter");
  const meta: Record<string, string> = {};
  for (const line of (match[1] ?? "").split("\n")) {
    const index = line.indexOf(":");
    if (index > 0) meta[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return { meta, body: match[2] ?? "" };
}

/** Published Demo Academy KB chunks, one per `##` section. Drafts are skipped like ingestion does. */
export function loadKbChunks(): KbChunk[] {
  const chunks: KbChunk[] = [];
  for (const file of readdirSync(KB_DIR)
    .filter((name) => name.endsWith(".md"))
    .sort()) {
    const { meta, body } = frontMatter(readFileSync(new URL(file, KB_DIR), "utf8"));
    if (meta.status !== "published") continue;
    const documentId = meta.id ?? file;
    const sections = body.split(/^## /m).slice(1);
    sections.forEach((section, index) => {
      const [heading = "", ...rest] = section.split("\n");
      chunks.push({
        documentId,
        chunkId: `${documentId}#${index}`,
        title: meta.title ?? documentId,
        section: heading.trim(),
        excerpt: rest.join("\n").trim(),
        score: 0,
        audience: meta.audience === "staff" ? "staff" : "public",
      });
    });
  }
  return chunks;
}

const tokens = (text: string) =>
  new Set(
    (
      text
        .normalize("NFKD")
        .replace(/\p{M}+/gu, "")
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? []
    ).filter((token) => token.length > 2),
  );

/** A KnowledgePort over the real KB files with naive token-overlap scoring. */
export function createKbKnowledge(
  options: { unavailable?: boolean; override?: KnowledgeHit[] } = {},
): KnowledgePort & { searches: { query: string; audience: string; limit?: number }[] } {
  const chunks = loadKbChunks();
  const searches: { query: string; audience: string; limit?: number }[] = [];
  return {
    searches,
    async search(input): Promise<Result<KnowledgeHit[], KnowledgeError>> {
      searches.push(input);
      if (options.unavailable) return err({ kind: "unavailable", detail: "fake outage" });
      if (options.override !== undefined) return ok(options.override);
      const query = tokens(input.query);
      const hits = chunks
        .filter((chunk) => input.audience === "staff" || chunk.audience === "public")
        .map(({ audience: _audience, ...chunk }) => {
          const text = tokens(`${chunk.title} ${chunk.section} ${chunk.excerpt}`);
          let overlap = 0;
          for (const token of query) if (text.has(token)) overlap++;
          return { ...chunk, score: overlap / Math.max(query.size, 1) };
        })
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
        .slice(0, input.limit ?? 5);
      return ok(hits);
    },
    async getSection(input) {
      const audience = input.audience ?? "public";
      const chunk = chunks.find(
        (candidate) =>
          candidate.documentId === input.documentId &&
          candidate.section === input.section &&
          (audience === "staff" || candidate.audience === "public"),
      );
      return chunk === undefined
        ? err({ kind: "not_found" })
        : ok({ title: chunk.title, text: chunk.excerpt });
    },
  };
}

export function findChunk(documentId: string, section: string): KnowledgeHit {
  const chunk = loadKbChunks().find(
    (candidate) => candidate.documentId === documentId && candidate.section === section,
  );
  if (chunk === undefined) throw new Error(`no KB chunk ${documentId} / ${section}`);
  const { audience: _audience, ...hit } = chunk;
  return { ...hit, score: 0.03 };
}

export function createFakeStudents(
  data: {
    schedules?: Record<string, ScheduledSession[]>;
    records?: Record<string, RetentionRecord>;
    unavailable?: boolean;
  } = {},
): StudentDirectory & { lookups: StudentId[] } {
  const lookups: StudentId[] = [];
  const missing = (): Result<never, StudentLookupError> =>
    data.unavailable
      ? err({ kind: "unavailable", detail: "fake outage" })
      : err({ kind: "not_found" });
  return {
    lookups,
    async listUpcomingSessions(input) {
      lookups.push(input.studentId);
      const sessions = data.schedules?.[input.studentId];
      if (sessions === undefined) return missing();
      return ok(
        sessions
          .filter((session) => session.startsAt.getTime() >= input.from.getTime())
          .slice(0, input.limit),
      );
    },
    async getRetentionRecord(input) {
      lookups.push(input.studentId);
      const record = data.records?.[input.studentId];
      return record === undefined ? missing() : ok(record);
    },
  };
}

/** All text the model saw in one call, for "never in the prompt" assertions. */
export function promptText(call: LlmCall | undefined): string {
  return (call?.messages ?? []).map((message) => message.content).join("\n");
}
