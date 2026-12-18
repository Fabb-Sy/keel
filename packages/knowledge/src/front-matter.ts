import { err, ok, type Result } from "@keel/core";
import { z } from "zod";

const isoDate = z.iso.date();

/** Front matter every KB document must carry. Unknown keys are ignored. */
export const frontMatterSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,127}$/, "id must be lowercase letters, digits, '-' or '_'"),
  title: z.string().min(1).max(300),
  owner: z.string().min(1).max(100),
  audience: z.enum(["public", "staff"]),
  status: z.enum(["published", "draft"]),
  effective_date: isoDate,
  review_date: isoDate,
  /** Optional: the first day on which the document is no longer published. */
  expiry_date: isoDate.optional(),
  lang: z.string().min(2).max(10),
});

export type FrontMatter = z.infer<typeof frontMatterSchema>;

export interface ParsedMarkdown {
  frontMatter: FrontMatter;
  body: string;
}

/**
 * Splits a Markdown file into validated front matter and body. KB front matter is a flat map of
 * scalars, so this reads `key: value` lines (optionally quoted) instead of pulling in a full YAML
 * parser; nested YAML is rejected by validation rather than misread.
 */
export function parseMarkdownDocument(source: string): Result<ParsedMarkdown, string> {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!text.startsWith("---\n")) return err("missing front matter block");
  const endMatch = /\n---(?:\n|$)/.exec(text.slice(3));
  if (!endMatch) return err("unterminated front matter block");
  const end = 3 + endMatch.index;
  const afterFence = text.indexOf("\n", end + 4);
  const rawFrontMatter = text.slice(4, end);
  const body = afterFence === -1 ? "" : text.slice(afterFence + 1);

  const fields: Record<string, string> = {};
  for (const [index, line] of rawFrontMatter.split("\n").entries()) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (!match?.[1]) return err(`front matter line ${index + 1} is not a flat 'key: value' pair`);
    if (Object.hasOwn(fields, match[1])) return err(`duplicate front matter key: ${match[1]}`);
    fields[match[1]] = unquote(stripComment(match[2] ?? ""));
  }

  const parsed = frontMatterSchema.safeParse(fields);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "front matter"}: ${issue.message}`)
      .join("; ");
    return err(detail);
  }
  return ok({ frontMatter: parsed.data, body });
}

function stripComment(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) return trimmed;
  const hash = trimmed.search(/\s#/);
  return hash === -1 ? trimmed : trimmed.slice(0, hash).trim();
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if (first === '"' && last === '"') {
      return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    if (first === "'" && last === "'") return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}
