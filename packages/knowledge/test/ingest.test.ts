import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ingestMarkdownDir } from "../src/ingest.js";
import { createMemoryKnowledgeStore } from "../src/store/memory-store.js";
import { createFakeEmbedder, FIXTURE_KB, fixedClock } from "./helpers.js";

describe("ingestMarkdownDir", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "keel-kb-"));
    await cp(FIXTURE_KB, dir, { recursive: true });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("publishes live documents and skips drafts and expired ones", async () => {
    const store = createMemoryKnowledgeStore();
    const result = await ingestMarkdownDir({
      dir,
      store,
      embedder: createFakeEmbedder(),
      clock: fixedClock,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.published.map((p) => p.documentId).sort()).toEqual([
      "class-schedule",
      "community-faq",
      "holiday-calendar-2027",
      "refund-policy",
      "staff-handoff-sop",
    ]);
    expect(result.value.skipped).toEqual(
      expect.arrayContaining([
        { path: "draft-promo.md", documentId: "draft-annual-promo", reason: "draft" },
        { path: "expired-pricing.md", documentId: "pricing-2025", reason: "expired" },
      ]),
    );
    expect(result.value.reviewOverdue).toEqual(["community-faq"]);
    expect(await store.getDocumentState("draft-annual-promo")).toBeNull();

    const refund = store.snapshot().chunks.filter((chunk) => chunk.documentId === "refund-policy");
    expect(refund.map((chunk) => chunk.section)).toEqual([
      "Eligibility + Refund amounts + How to request",
    ]);
    expect(refund.every((chunk) => chunk.embeddingModel === "fake-embedding-v1")).toBe(true);
    const norm = Math.hypot(...(refund[0]?.embedding ?? []));
    expect(norm).toBeCloseTo(1);
  });

  it("writes nothing when re-ingesting an unchanged directory and re-embeds only changed chunks", async () => {
    // Add a multi-chunk document (>500 tokens) so one section can be edited while the other is reused.
    const longDoc = [
      "---",
      "id: long-guide",
      "title: Long Guide",
      "owner: academic-team",
      "audience: public",
      "status: published",
      "effective_date: 2026-11-01",
      "review_date: 2027-05-01",
      "lang: en",
      "---",
      "",
      "# Long Guide",
      "",
      "## First half",
      "",
      "First section detail about schedules and live sessions. ".repeat(26),
      "",
      "## Second half",
      "",
      "Second section detail about projects and grading criteria. ".repeat(26),
    ].join("\n");
    await writeFile(join(dir, "long-guide.md"), longDoc);

    const inner = createMemoryKnowledgeStore();
    let publishCalls = 0;
    let deleteCalls = 0;
    const store: typeof inner = {
      ...inner,
      async publishDocument(input) {
        publishCalls++;
        return inner.publishDocument(input);
      },
      async deleteDocuments(ids) {
        deleteCalls++;
        return inner.deleteDocuments(ids);
      },
    };

    const first = createFakeEmbedder();
    await ingestMarkdownDir({ dir, store, embedder: first, clock: fixedClock });
    const firstCount = first.embeddedTexts().length;
    expect(firstCount).toBeGreaterThan(5);
    publishCalls = 0;
    deleteCalls = 0;

    const unchanged = createFakeEmbedder();
    const again = await ingestMarkdownDir({ dir, store, embedder: unchanged, clock: fixedClock });
    expect(unchanged.calls).toHaveLength(0);
    expect(publishCalls).toBe(0);
    expect(deleteCalls).toBe(0);
    expect(again.ok && again.value.published).toEqual([]);
    expect(again.ok && again.value.deleted).toEqual([]);

    const path = join(dir, "long-guide.md");
    const source = await readFile(path, "utf8");
    await writeFile(path, source.replace("grading criteria.", "rubric guidelines."));

    const edited = createFakeEmbedder();
    const third = await ingestMarkdownDir({ dir, store, embedder: edited, clock: fixedClock });
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    expect(edited.embeddedTexts()).toHaveLength(1);
    expect(edited.embeddedTexts()[0]).toContain("rubric guidelines.");
    expect(third.value.published).toEqual([{ documentId: "long-guide", revision: 2 }]);
    expect(third.value.chunksReused).toBe(1);
    expect(third.value.unchanged).toHaveLength(5);
  });

  it("leaves the existing revision intact if embedding fails during an update", async () => {
    const store = createMemoryKnowledgeStore();
    await ingestMarkdownDir({ dir, store, embedder: createFakeEmbedder(), clock: fixedClock });
    const before = await store.getDocumentState("refund-policy");

    const path = join(dir, "policies/refund-policy.md");
    await writeFile(
      path,
      (await readFile(path, "utf8")).replace("within 14 days", "within 30 days"),
    );
    const failing = createFakeEmbedder();
    failing.fail = true;

    await expect(
      ingestMarkdownDir({ dir, store, embedder: failing, clock: fixedClock }),
    ).rejects.toThrow("embedding quota exhausted");
    expect(await store.getDocumentState("refund-policy")).toEqual(before);
  });

  it("rejects nonpositive embedding batches before touching the store", async () => {
    const store = createMemoryKnowledgeStore();
    await expect(
      ingestMarkdownDir({
        dir,
        store,
        embedder: createFakeEmbedder(),
        batchSize: 0,
        clock: fixedClock,
      }),
    ).rejects.toThrow("invalid batchSize");
    expect(store.snapshot().documents).toEqual([]);
  });

  it("refreshes incompatible vectors when the dimensions change under the same model", async () => {
    const store = createMemoryKnowledgeStore();
    await ingestMarkdownDir({ dir, store, embedder: createFakeEmbedder(), clock: fixedClock });
    const embedder = createFakeEmbedder({ dimensions: 768 });
    const result = await ingestMarkdownDir({ dir, store, embedder, clock: fixedClock });
    expect(result.ok && result.value.chunksEmbedded).toBe(store.snapshot().chunks.length);
    expect(store.snapshot().chunks.every((chunk) => chunk.embedding.length === 768)).toBe(true);
  });

  it("re-embeds everything when the embedding model changes", async () => {
    const store = createMemoryKnowledgeStore();
    await ingestMarkdownDir({ dir, store, embedder: createFakeEmbedder(), clock: fixedClock });
    const next = createFakeEmbedder({ model: "fake-embedding-v2" });
    const result = await ingestMarkdownDir({ dir, store, embedder: next, clock: fixedClock });
    expect(result.ok && result.value.chunksReused).toBe(0);
    expect(
      store.snapshot().chunks.every((chunk) => chunk.embeddingModel === "fake-embedding-v2"),
    ).toBe(true);
  });

  it("deletes documents whose file was removed or that became a draft", async () => {
    const store = createMemoryKnowledgeStore();
    await ingestMarkdownDir({ dir, store, embedder: createFakeEmbedder(), clock: fixedClock });

    await rm(join(dir, "schedule.md"));
    const faq = join(dir, "injected-faq.md");
    await writeFile(
      faq,
      (await readFile(faq, "utf8")).replace("status: published", "status: draft"),
    );

    const result = await ingestMarkdownDir({
      dir,
      store,
      embedder: createFakeEmbedder(),
      clock: fixedClock,
    });
    expect(result.ok && result.value.deleted.sort()).toEqual(["class-schedule", "community-faq"]);
    expect(await store.listDocumentIds()).toEqual([
      "holiday-calendar-2027",
      "refund-policy",
      "staff-handoff-sop",
    ]);
  });

  it("writes nothing when any document has invalid front matter", async () => {
    const store = createMemoryKnowledgeStore();
    await writeFile(join(dir, "broken.md"), "---\nid: broken\ntitle: Broken\n---\n\nText.");
    await writeFile(
      join(dir, "dupe.md"),
      (await readFile(join(dir, "schedule.md"), "utf8")).replace("# Class Schedule", "# Copy"),
    );
    const result = await ingestMarkdownDir({
      dir,
      store,
      embedder: createFakeEmbedder(),
      clock: fixedClock,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.issues.map((issue) => issue.path).sort()).toEqual([
      "broken.md",
      "schedule.md",
    ]);
    expect(await store.listDocumentIds()).toEqual([]);
  });
});
