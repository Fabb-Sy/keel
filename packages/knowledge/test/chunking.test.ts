import { describe, expect, it } from "vitest";
import { chunkMarkdown, estimateTokens } from "../src/chunking.js";

const body = `# Refund Policy

Intro paragraph.

## Refund amounts

Before the table.

| Situation | Refund |
| --- | --- |
| Before the first session | 100% |
| After two sessions | 50% |

After the table.

## How to request

### By chat

Send REFUND in the chat.

\`\`\`text
# not a heading
\`\`\`
`;

describe("chunkMarkdown", () => {
  it("preserves single-section paths without the title heading when merging is disabled", () => {
    const chunks = chunkMarkdown(body, { title: "Refund Policy", minTokens: 0 });
    expect(chunks.map((chunk) => chunk.section)).toEqual([
      "Refund Policy",
      "Refund amounts",
      "How to request > By chat",
    ]);
    expect(chunks.map((chunk) => chunk.ordinal)).toEqual([0, 1, 2]);
  });

  it("merges adjacent small sections under the same parent up to 300-500 tokens", () => {
    const chunks = chunkMarkdown(body, { title: "Refund Policy" });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.section).toBe("Refund amounts + How to request");
    expect(chunks[0]?.text).toContain("Intro paragraph.");
    expect(chunks[0]?.text).toContain("## Refund amounts");
    expect(chunks[0]?.text).toContain("### By chat");
    expect(chunks[0]?.text).toContain("# not a heading");
  });

  it("merges adjacent small subsections under their parent heading and stops around 300-500 tokens", () => {
    const p1 = "Alpha details about course schedules and requirements. ".repeat(14); // ~190 tokens
    const p2 = "Beta details about attendance and certificates. ".repeat(14); // ~170 tokens
    const p3 = "Gamma details about payment verification and receipts. ".repeat(14); // ~190 tokens
    const doc = [
      "# Guide",
      "## Policies",
      "### Alpha",
      p1,
      "### Beta",
      p2,
      "### Gamma",
      p3,
      "## Support",
      "Contact staff during office hours.",
    ].join("\n\n");

    const chunks = chunkMarkdown(doc, { title: "Guide" });
    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => c.section)).toEqual([
      "Policies > Alpha + Beta",
      "Policies > Gamma",
      "Support",
    ]);
    expect(chunks[0]?.tokenCount).toBeGreaterThanOrEqual(300);
    expect(chunks[0]?.tokenCount).toBeLessThanOrEqual(500);
    // Gamma (under Policies) must NOT merge with Support (under Guide) because Policies split.
    expect(chunks[1]?.text).not.toContain("Contact staff");
  });

  it("uses the parent section label when all subsections under a heading merge into one chunk", () => {
    const doc = [
      "# Guide",
      "## How to request",
      "### By chat",
      "Send REFUND in chat.",
      "### By email",
      "Email the billing desk.",
      "## Large next section",
      "Detailed terms and conditions apply to all enrolled learners. ".repeat(26),
    ].join("\n\n");

    const chunks = chunkMarkdown(doc, { title: "Guide" });
    expect(chunks.map((c) => c.section)).toEqual(["How to request", "Large next section"]);
  });

  it("keeps the title heading in the path when it differs from the document title", () => {
    const chunks = chunkMarkdown("# Overview\n\n## Part\n\nText.", { title: "Other" });
    expect(chunks[0]?.section).toBe("Overview > Part");
  });

  it("does not treat a hash or nested backtick info-string inside a code fence as a heading or close", () => {
    const fenced = [
      "# Doc",
      "## Code",
      "````markdown",
      "# not a heading",
      "```ts",
      "# still inside outer fence",
      "```",
      "````",
    ].join("\n");
    const chunks = chunkMarkdown(fenced, { title: "Doc" });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.section).toBe("Code");
    expect(chunks[0]?.text).toContain("# still inside outer fence");
  });

  it("never splits a table, even when the section must be split", () => {
    const rows = Array.from(
      { length: 30 },
      (_, i) => `| Row ${i} | value ${i} with some padding text |`,
    );
    const table = ["| Name | Value |", "| --- | --- |", ...rows].join("\n");
    const prose = "Sentence about refunds. ".repeat(60);
    const chunks = chunkMarkdown(`## Big\n\n${prose}\n\n${table}\n\n${prose}`, {
      title: "Doc",
      maxTokens: 200,
    });
    expect(chunks.length).toBeGreaterThan(2);
    const withTable = chunks.filter((chunk) => chunk.text.includes("| Name | Value |"));
    expect(withTable).toHaveLength(1);
    expect(withTable[0]?.text).toContain(table);
    expect(chunks.every((chunk) => chunk.section === "Big")).toBe(true);
    for (const chunk of chunks) {
      if (!chunk.text.includes("|")) expect(chunk.tokenCount).toBeLessThanOrEqual(200);
    }
  });

  it("packs a short section into one chunk within the token budget", () => {
    const chunks = chunkMarkdown("## A\n\nOne.\n\nTwo.\n\n- three\n- four", { title: "Doc" });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.text).toBe("One.\n\nTwo.\n\n- three\n- four");
    expect(chunks[0]?.tokenCount).toBe(estimateTokens(chunks[0]?.text ?? ""));
  });

  it("skips headings with no content", () => {
    const chunks = chunkMarkdown("# Doc\n\n## Empty\n\n## Full\n\nText.", { title: "Doc" });
    expect(chunks.map((chunk) => chunk.section)).toEqual(["Full"]);
  });

  it("keeps short branches with different parents separate and preserves their heading levels", () => {
    const chunks = chunkMarkdown(
      "# Guide\n## Prices\n### Basic\nFirst.\n### Advanced\nSecond.\n## Timing\n### Weekdays\nThird.\n### Weekends\nFourth.",
      { title: "Guide" },
    );
    expect(chunks.map((chunk) => chunk.section)).toEqual(["Prices", "Timing"]);
    expect(chunks[0]?.text).toBe("### Basic\n\nFirst.\n\n### Advanced\n\nSecond.");
    expect(chunks[1]?.text).toContain("### Weekends");
  });

  it("keeps pipe-optional tables and oversized fenced blocks whole", () => {
    const table = ["Course | Price", ":--- | ---:", ...Array(20).fill("Demo | 100")].join("\n");
    const code = ["~~~md", "## Example", "", "| not a table |".repeat(20), "~~~"].join("\n");
    const chunks = chunkMarkdown(["## Guide", table, code].join("\n\n"), {
      title: "Doc",
      maxTokens: 20,
    });
    expect(chunks.map((chunk) => chunk.text)).toEqual([table, code]);
    expect(chunks.every((chunk) => chunk.section === "Guide")).toBe(true);
  });

  it("bounds long unbroken prose without losing punctuation or splitting surrogate pairs", () => {
    const text = `!${"🔎".repeat(90)}`;
    const chunks = chunkMarkdown(text, { title: "Doc", maxTokens: 10 });
    expect(chunks.every((chunk) => chunk.tokenCount <= 10 && chunk.text.isWellFormed())).toBe(true);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(text);
  });

  it("rejects invalid token bounds", () => {
    expect(() => chunkMarkdown("Text.", { title: "Doc", maxTokens: 0 })).toThrow();
    expect(() => chunkMarkdown("Text.", { title: "Doc", minTokens: -1 })).toThrow();
  });
});
