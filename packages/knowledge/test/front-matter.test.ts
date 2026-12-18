import { describe, expect, it } from "vitest";
import { parseMarkdownDocument } from "../src/front-matter.js";

const valid = `---
id: refund-policy
title: "Refund: the rules"
owner: finance-team   # comment
audience: public
status: published
effective_date: 2026-11-01
review_date: 2027-05-01
lang: id
extra_key: ignored
---

# Body
`;

describe("parseMarkdownDocument", () => {
  it("parses flat front matter and returns the body", () => {
    const result = parseMarkdownDocument(valid);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.frontMatter).toMatchObject({
      id: "refund-policy",
      title: "Refund: the rules",
      owner: "finance-team",
      audience: "public",
      effective_date: "2026-11-01",
    });
    expect(result.value.body.trim()).toBe("# Body");
  });

  it("rejects duplicate front matter that could change the intended audience", () => {
    const result = parseMarkdownDocument(
      valid.replace("audience: public", "audience: staff\naudience: public"),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("duplicate front matter key: audience");
  });

  it("rejects an unknown audience", () => {
    const result = parseMarkdownDocument(valid.replace("audience: public", "audience: everyone"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("audience");
  });

  it("rejects a bad date and a missing block", () => {
    expect(parseMarkdownDocument(valid.replace("2026-11-01", "1 Nov 2026")).ok).toBe(false);
    expect(parseMarkdownDocument("# No front matter").ok).toBe(false);
  });

  it("rejects nested YAML instead of misreading it", () => {
    expect(parseMarkdownDocument(valid.replace("lang: id", "lang: id\n  nested: x")).ok).toBe(
      false,
    );
  });

  it("strips a leading UTF-8 BOM and handles CRLF line endings", () => {
    const withBom = `\uFEFF${valid.replace(/\n/g, "\r\n")}`;
    const result = parseMarkdownDocument(withBom);
    expect(result.ok).toBe(true);
  });
});
