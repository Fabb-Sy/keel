import {
  type Clock,
  err,
  isRetryableError,
  type KnowledgeError,
  type KnowledgeHit,
  type KnowledgePort,
  ok,
  type Result,
  systemClock,
} from "@keel/core";
import { calendarDate, DEFAULT_TIME_ZONE } from "./dates.js";
import { CANDIDATE_LIMIT, l2Normalize, RRF_K, tokenize } from "./ranking.js";
import { audiencesFor, type Embedder, type KnowledgeStore } from "./types.js";

/** At most five cited excerpts per search (RND 3.10). */
export const MAX_HITS = 5;
export const MAX_QUERY_CHARS = 500;
export const EXCERPT_CHARS = 700;

export type KnowledgeService = KnowledgePort;

export interface KnowledgeServiceOptions {
  store: KnowledgeStore;
  embedder: Embedder;
  clock?: Clock;
  timeZone?: string;
  /** Called when the query embedding fails and search falls back to lexical-only. */
  onEmbeddingFailure?: (error: unknown) => void;
}

/**
 * Hybrid search over a `KnowledgeStore`. If the query cannot be embedded (quota, outage), search
 * degrades to the lexical candidate set instead of failing the conversation. Store failures that
 * are transient (`RetryableError`) are rethrown for the step retry; others become `unavailable`.
 */
export function createKnowledgeService(options: KnowledgeServiceOptions): KnowledgeService {
  const { store, embedder } = options;
  const clock = options.clock ?? systemClock;
  const timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;

  const embedQuery = async (text: string): Promise<number[] | null> => {
    try {
      const [vector] = await (embedder.embedQuery ?? embedder.embed).call(embedder, [text]);
      if (!vector || vector.length !== embedder.dimensions) {
        throw new Error(`query embedding has ${vector?.length ?? 0} dimensions`);
      }
      return l2Normalize(vector);
    } catch (error) {
      options.onEmbeddingFailure?.(error);
      return null;
    }
  };

  return {
    async search(input): Promise<Result<KnowledgeHit[], KnowledgeError>> {
      const query = input.query.trim().slice(0, MAX_QUERY_CHARS);
      if (query === "") return ok([]);
      const limit = Math.max(1, Math.min(MAX_HITS, Math.floor(input.limit ?? MAX_HITS)));

      try {
        const hits = await store.search({
          text: query,
          embedding: await embedQuery(query),
          embeddingModel: embedder.model,
          audiences: audiencesFor(input.audience),
          asOf: calendarDate(clock.now(), timeZone),
          candidateLimit: CANDIDATE_LIMIT,
          rrfK: RRF_K,
          limit,
        });
        return ok(
          hits.map((hit) => ({
            documentId: hit.documentId,
            chunkId: hit.chunkId,
            title: hit.title,
            section: hit.section,
            excerpt: searchExcerpt(hit.text, query),
            score: hit.score,
          })),
        );
      } catch (error) {
        return unavailable(error);
      }
    },

    async getSection(input): Promise<Result<{ title: string; text: string }, KnowledgeError>> {
      try {
        const section = await store.getSection({
          documentId: input.documentId,
          section: input.section,
          audiences: audiencesFor(input.audience ?? "public"),
          asOf: calendarDate(clock.now(), timeZone),
        });
        // A staff document asked for by a public caller looks exactly like a missing one.
        if (!section) return err({ kind: "not_found" });
        return ok({
          title: section.title,
          text: section.chunks.map((chunk) => chunk.text).join("\n\n"),
        });
      } catch (error) {
        return unavailable(error);
      }
    },
  };
}

/** A relevant heading or term can be well past the first 700 characters after merging. */
function searchExcerpt(text: string, query: string): string {
  if (text.length <= EXCERPT_CHARS) return text.trim();
  const lower = text.toLowerCase();
  const terms = tokenize(query).sort((a, b) => b.length - a.length);
  for (const term of terms) {
    const index = lower.indexOf(term);
    if (index < 0) continue;
    if (index + term.length < EXCERPT_CHARS * 0.9) break;
    const offset = Math.max(0, index - 140);
    const start = text.lastIndexOf(" ", offset);
    return `…${excerpt(text.slice(start >= offset - 40 ? start : offset), EXCERPT_CHARS - 2)}`;
  }
  return excerpt(text);
}

/** Trims chunk text to an excerpt, cutting at a word boundary. */
export function excerpt(text: string, maxChars: number = EXCERPT_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const cut = trimmed.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function unavailable(error: unknown): Result<never, KnowledgeError> {
  if (isRetryableError(error)) throw error;
  return err({
    kind: "unavailable",
    detail: error instanceof Error ? error.message : "knowledge store failed",
  });
}
