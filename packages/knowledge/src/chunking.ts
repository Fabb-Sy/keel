/** A chunk before hashing and embedding. */
export interface ChunkDraft {
  ordinal: number;
  /** Heading path joined with `SECTION_SEPARATOR`. */
  section: string;
  text: string;
  tokenCount: number;
}

export interface ChunkOptions {
  /** Document title: a top-level heading equal to it is left out of section paths. */
  title: string;
  /** Target minimum tokens before adjacent sibling sections under the same parent are merged. */
  minTokens?: number;
  /** Upper bound per chunk. A single table or code block larger than this stays whole. */
  maxTokens?: number;
}

export const SECTION_SEPARATOR = " > ";
export const MERGED_SECTION_SEPARATOR = " + ";
export const DEFAULT_MIN_TOKENS = 300;
export const DEFAULT_MAX_TOKENS = 500;

type BlockKind = "text" | "table" | "code";
interface Block {
  kind: BlockKind;
  lines: string[];
}
interface SectionNode {
  level: number;
  heading: string;
  path: string[];
  blocks: Block[];
  children: SectionNode[];
}

interface Passage {
  section: string;
  text: string;
}

const HEADING = /^(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/;
const TABLE_LINE = /^[ \t]*\|/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;

/**
 * Rough token count for budgeting chunks: about four characters per token, which is close enough
 * for Indonesian and English prose without shipping a tokenizer.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Splits a Markdown body into chunks by heading, merging adjacent small sibling sections under the
 * same parent heading up to `minTokens`–`maxTokens`. Sections longer than `maxTokens` are split
 * on block boundaries; a Markdown table or fenced code block is never split.
 */
export function chunkMarkdown(body: string, options: ChunkOptions): ChunkDraft[] {
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
    throw new Error(`invalid maxTokens: ${maxTokens}`);
  }
  const minTokens = options.minTokens ?? Math.min(DEFAULT_MIN_TOKENS, Math.floor(maxTokens * 0.6));
  if (!Number.isSafeInteger(minTokens) || minTokens < 0 || minTokens > maxTokens) {
    throw new Error(`invalid minTokens: ${minTokens}`);
  }

  const root = parseSectionTree(body.replace(/\r\n?/g, "\n"));
  return collapseNode(root, options.title, minTokens, maxTokens).map((passage, ordinal) => ({
    ...passage,
    ordinal,
    tokenCount: estimateTokens(passage.text),
  }));
}

function parseSectionTree(body: string): SectionNode {
  const root: SectionNode = { level: 0, heading: "", path: [], blocks: [], children: [] };
  const stack: SectionNode[] = [root];
  let block: Block | null = null;
  let fence: string | null = null;

  const current = (): SectionNode => stack[stack.length - 1] ?? root;
  const flush = (): void => {
    if (block?.lines.some((line) => line.trim() !== "")) current().blocks.push(block);
    block = null;
  };
  const append = (kind: BlockKind, line: string): void => {
    if (!block || block.kind !== kind) {
      flush();
      block = { kind, lines: [] };
    }
    block.lines.push(line);
  };

  const inTable = (): boolean => block?.kind === "table";
  const lines = body.split("\n");
  for (const [index, line] of lines.entries()) {
    if (fence !== null) {
      append("code", line);
      const closeMatch = FENCE_CLOSE.exec(line);
      if (
        closeMatch?.[1] &&
        closeMatch[1][0] === fence[0] &&
        closeMatch[1].length >= fence.length
      ) {
        fence = null;
        flush();
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN.exec(line);
    if (fenceMatch?.[1]) {
      flush();
      fence = fenceMatch[1];
      append("code", line);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading?.[1] && heading[2] !== undefined) {
      flush();
      const level = heading[1].length;
      const text = heading[2].trim();
      while (stack.length > 1 && (stack[stack.length - 1]?.level ?? 0) >= level) stack.pop();
      const parent = stack[stack.length - 1] ?? root;
      const node: SectionNode = {
        level,
        heading: text,
        path: [...parent.path, text],
        blocks: [],
        children: [],
      };
      parent.children.push(node);
      stack.push(node);
      continue;
    }

    if (line.trim() === "") {
      flush();
    } else if (
      TABLE_LINE.test(line) ||
      (line.includes("|") && (inTable() || TABLE_DIVIDER.test(lines[index + 1] ?? "")))
    ) {
      append("table", line);
    } else {
      append("text", line);
    }
  }
  flush();
  return root;
}

/** Keep the original heading levels when a complete subtree joins its siblings. */
function renderNode(node: SectionNode): string {
  return [
    `${"#".repeat(node.level)} ${node.heading}`,
    ...node.blocks.map(renderBlock),
    ...node.children.map(renderNode),
  ].join("\n\n");
}

function collapseNode(
  node: SectionNode,
  title: string,
  minTokens: number,
  maxTokens: number,
): Passage[] {
  const parent = sectionLabel(node.path, title);
  const intro = packBlocks(node.blocks, maxTokens).map((text) => ({ section: parent, text }));
  if (!node.children.length) return intro;

  // Each item covers a complete child or the parent's introduction. Never combine a fragment
  // of a split child with another branch, or absorb a section already at the target size.
  const items = [
    { heading: "", branch: false, passages: intro, text: intro[0]?.text ?? "" },
    ...node.children.map((child) => {
      const passages = collapseNode(child, title, minTokens, maxTokens);
      return {
        heading: child.heading,
        branch: child.children.length > 0,
        passages,
        text: passages.length === 1 ? renderNode(child) : "",
      };
    }),
  ].filter((item) => item.passages.length > 0);
  const result: Passage[] = [];
  let group: typeof items = [];
  let length = 0;
  const flush = (): void => {
    if (group.length === 0) return;
    const only = group[0];
    if (group.length === 1 && only) {
      result.push(...only.passages);
    } else {
      const leaves = group.map((item) => item.heading).filter(Boolean);
      const isRoot =
        node.level === 0 ||
        (node.path.length === 1 && normaliseHeading(node.heading) === normaliseHeading(title));
      const section =
        !isRoot && group.length === items.length
          ? parent
          : sectionLabel([...node.path, leaves.join(MERGED_SECTION_SEPARATOR)], title);
      result.push({ section, text: group.map((item) => item.text).join("\n\n") });
    }
    group = [];
    length = 0;
  };

  for (const [index, item] of items.entries()) {
    if (item.passages.length !== 1 || estimateTokens(item.text) >= minTokens) {
      flush();
      result.push(...item.passages);
      continue;
    }
    // Aim for the lower target but take a short trailing section if it fits.
    const next = items[index + 1];
    const canPair =
      next?.passages.length === 1 &&
      estimateTokens(next.text) < minTokens &&
      item.text.length + 2 + next.text.length <= maxTokens * 4;
    const crossesBranches = item.branch && group.some((member) => member.branch);
    if (
      crossesBranches ||
      length + 2 + item.text.length > maxTokens * 4 ||
      (length >= minTokens * 4 && canPair)
    ) {
      flush();
    }
    length += (group.length ? 2 : 0) + item.text.length;
    group.push(item);
  }
  flush();
  return result;
}

function normaliseHeading(value: string): string {
  return value.trim().toLowerCase();
}

function sectionLabel(path: readonly string[], title: string): string {
  const trimmed =
    path.length > 0 && normaliseHeading(path[0] ?? "") === normaliseHeading(title)
      ? path.slice(1)
      : path;
  return trimmed.length > 0 ? trimmed.join(SECTION_SEPARATOR) : title;
}

function renderBlock(block: Block): string {
  return block.lines.join("\n").trimEnd();
}

/** Resolve an original heading inside a merged chunk, ignoring headings inside fences. */
export function nestedSectionText(text: string, relativePath: string): string | null {
  const root = parseSectionTree(text);
  const matches: string[] = [];
  function visit(node: SectionNode): void {
    if (node.path.join(SECTION_SEPARATOR) === relativePath) {
      matches.push(renderNode(node));
    } else {
      for (const child of node.children) visit(child);
    }
  }
  for (const child of root.children) visit(child);
  return matches.length ? matches.join("\n\n") : null;
}

function packBlocks(blocks: readonly Block[], maxTokens: number): string[] {
  const chunks: string[] = [];
  let parts: string[] = [];

  const emit = (): void => {
    if (parts.length > 0) chunks.push(parts.join("\n\n"));
    parts = [];
  };

  for (const block of blocks) {
    const text = renderBlock(block);
    const pieces =
      block.kind === "text" && estimateTokens(text) > maxTokens
        ? splitLongText(text, maxTokens * 4)
        : [text];
    for (const piece of pieces) {
      const candidate = [...parts, piece].join("\n\n");
      if (parts.length > 0 && estimateTokens(candidate) > maxTokens) {
        emit();
      }
      parts.push(piece);
    }
  }
  emit();
  return chunks;
}

/** Splits prose on sentence boundaries, then on words, so no piece exceeds `maxChars`. */
function splitLongText(text: string, maxChars: number): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    const sentence = Math.max(
      window.lastIndexOf(". "),
      window.lastIndexOf("? "),
      window.lastIndexOf("! "),
      window.lastIndexOf("\n"),
    );
    const space = window.lastIndexOf(" ");
    let cut = sentence >= maxChars / 2 ? sentence + 1 : space > 0 ? space : maxChars;
    // Keep surrogate pairs together even when breaking a very long word.
    if (/[\uD800-\uDBFF]/.test(rest.charAt(cut - 1))) cut--;
    const piece = rest.slice(0, cut).trim();
    if (piece) pieces.push(piece);
    rest = rest.slice(cut).trimStart();
  }
  if (rest.trim()) pieces.push(rest.trim());
  return pieces;
}
