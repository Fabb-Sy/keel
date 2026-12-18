import { MERGED_SECTION_SEPARATOR, nestedSectionText, SECTION_SEPARATOR } from "../chunking.js";
import type { Audience, KbDocument } from "../types.js";

/** The audience and effective-date filter shared by every backend and both candidate sets. */
export function isVisible(
  doc: Pick<KbDocument, "audience" | "effectiveDate" | "expiryDate" | "status">,
  audiences: readonly Audience[],
  asOf: string,
): boolean {
  return (
    (doc.status === undefined || doc.status === "published") &&
    audiences.includes(doc.audience) &&
    doc.effectiveDate <= asOf &&
    (doc.expiryDate === null || doc.expiryDate > asOf)
  );
}

/** Resolve both a search citation and a narrower original path within a merged passage. */
export function sectionText(
  title: string,
  section: string,
  text: string,
  requested: string,
): string | null {
  // The root title is omitted from citation paths. Its introduction can be merged into child chunks.
  if (requested === title) return text;
  if (section === requested || section.startsWith(`${requested}${SECTION_SEPARATOR}`)) return text;

  const path = section.split(SECTION_SEPARATOR);
  const leaf = path.pop() ?? "";
  const leaves = leaf.split(MERGED_SECTION_SEPARATOR);
  if (leaves.length > 1) {
    const prefix = path.length ? path.join(SECTION_SEPARATOR) + SECTION_SEPARATOR : "";
    if (!requested.startsWith(prefix)) return null;
    const relative = requested.slice(prefix.length);
    // Old snapshots may have a combined label without embedded headings.
    return nestedSectionText(text, relative) ?? (leaves.includes(relative) ? text : null);
  }
  const prefix = section + SECTION_SEPARATOR;
  return requested.startsWith(prefix)
    ? nestedSectionText(text, requested.slice(prefix.length))
    : null;
}
