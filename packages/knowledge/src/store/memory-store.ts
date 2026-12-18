import { SECTION_SEPARATOR } from "../chunking.js";
import { bm25Rank, reciprocalRankFusion, tokenize, vectorRank } from "../ranking.js";
import type {
  KbChunk,
  KbDocument,
  KnowledgeStore,
  StoredDocumentState,
  StoreSearchHit,
  StoreSearchInput,
  StoreSection,
  StoreSectionInput,
} from "../types.js";
import { isVisible, sectionText } from "./visibility.js";

/** Plain-data copy of a memory store, for dumps, restores and tests. */
export interface KnowledgeSnapshot {
  documents: Array<KbDocument & { revision: number }>;
  chunks: KbChunk[];
}

export interface MemoryKnowledgeStore extends KnowledgeStore {
  snapshot(): KnowledgeSnapshot;
}

interface IndexedChunk {
  chunk: KbChunk;
  vector: Float32Array;
  tokens: string[];
}

interface Entry {
  document: KbDocument;
  revision: number;
  chunks: IndexedChunk[];
}

/**
 * Keeps documents and chunks in memory: exact cosine over `Float32Array` vectors plus BM25 for the
 * lexical set, fused with reciprocal rank fusion. A few thousand chunks take a few MB and a few
 * milliseconds per query. Used in tests and on hosts without pgvector.
 */
export function createMemoryKnowledgeStore(
  options: { snapshot?: KnowledgeSnapshot } = {},
): MemoryKnowledgeStore {
  const entries = new Map<string, Entry>();

  const index = (chunk: KbChunk): IndexedChunk => ({
    chunk: { ...chunk, embedding: [...chunk.embedding] },
    vector: Float32Array.from(chunk.embedding),
    tokens: tokenize(`${chunk.section}${SECTION_SEPARATOR}${chunk.text}`),
  });

  const put = (document: KbDocument, revision: number, chunks: readonly KbChunk[]): void => {
    const ordered = [...chunks].sort((a, b) => a.ordinal - b.ordinal);
    entries.set(document.id, { document: { ...document }, revision, chunks: ordered.map(index) });
  };

  for (const document of options.snapshot?.documents ?? []) {
    const { revision, ...rest } = document;
    put(
      rest,
      revision,
      (options.snapshot?.chunks ?? []).filter((chunk) => chunk.documentId === document.id),
    );
  }

  return {
    async getDocumentState(documentId: string): Promise<StoredDocumentState | null> {
      const entry = entries.get(documentId);
      if (!entry) return null;
      return {
        contentHash: entry.document.contentHash,
        revision: entry.revision,
        chunks: entry.chunks.map(({ chunk }) => ({
          contentHash: chunk.contentHash,
          embeddingModel: chunk.embeddingModel,
          embedding: [...chunk.embedding],
        })),
      };
    },

    async listDocumentIds(): Promise<string[]> {
      return [...entries.keys()].sort();
    },

    async publishDocument({ document, chunks }): Promise<{ revision: number }> {
      for (const chunk of chunks) {
        if (chunk.documentId !== document.id) {
          throw new Error(`chunk ${chunk.id} does not belong to document ${document.id}`);
        }
      }
      const revision = (entries.get(document.id)?.revision ?? 0) + 1;
      // Built fully before the swap, so readers see the old revision or the new one, never a mix.
      put(document, revision, chunks);
      return { revision };
    },

    async deleteDocuments(documentIds: readonly string[]): Promise<number> {
      let removed = 0;
      for (const id of documentIds) if (entries.delete(id)) removed++;
      return removed;
    },

    async search(input: StoreSearchInput): Promise<StoreSearchHit[]> {
      const visible: Array<{ entry: Entry; indexed: IndexedChunk }> = [];
      for (const entry of entries.values()) {
        if (!isVisible(entry.document, input.audiences, input.asOf)) continue;
        for (const indexed of entry.chunks) visible.push({ entry, indexed });
      }
      const byId = new Map(visible.map((item) => [item.indexed.chunk.id, item]));

      const vectorList =
        input.embedding === null
          ? []
          : vectorRank(
              Float32Array.from(input.embedding),
              visible
                .filter((item) => item.indexed.chunk.embeddingModel === input.embeddingModel)
                .map((item) => ({ id: item.indexed.chunk.id, embedding: item.indexed.vector })),
              input.candidateLimit,
            );
      const lexicalList = bm25Rank(
        input.text,
        visible.map((item) => ({ id: item.indexed.chunk.id, tokens: item.indexed.tokens })),
        input.candidateLimit,
      );

      return reciprocalRankFusion([vectorList, lexicalList], input.rrfK)
        .slice(0, input.limit)
        .flatMap(({ id, score }) => {
          const item = byId.get(id);
          if (!item) return [];
          const { chunk } = item.indexed;
          return [
            {
              documentId: chunk.documentId,
              chunkId: chunk.id,
              title: item.entry.document.title,
              section: chunk.section,
              text: chunk.text,
              score,
            },
          ];
        });
    },

    async getSection(input: StoreSectionInput): Promise<StoreSection | null> {
      const entry = entries.get(input.documentId);
      if (!entry || !isVisible(entry.document, input.audiences, input.asOf)) return null;
      const chunks = entry.chunks.flatMap(({ chunk }) => {
        const text = sectionText(entry.document.title, chunk.section, chunk.text, input.section);
        return text === null ? [] : [{ ordinal: chunk.ordinal, section: chunk.section, text }];
      });
      return chunks.length === 0 ? null : { title: entry.document.title, chunks };
    },

    snapshot(): KnowledgeSnapshot {
      const documents = [...entries.values()].map((entry) => ({
        ...entry.document,
        revision: entry.revision,
      }));
      const chunks = [...entries.values()].flatMap((entry) =>
        entry.chunks.map(({ chunk }) => ({ ...chunk, embedding: [...chunk.embedding] })),
      );
      return { documents, chunks };
    },
  };
}
