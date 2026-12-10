/** An `@` token being typed at the caret, e.g. `@src/app` → query `src/app`. */
export interface ActiveMention {
  start: number;
  end: number;
  query: string;
}

const MAX_MENTION_QUERY = 200;

/**
 * Finds the `@` mention that contains the caret. A mention starts at a line
 * start or after whitespace and runs until whitespace; quoted mentions
 * (`@"path with spaces"`) are left alone once closed.
 */
export function activeMention(text: string, caret: number): ActiveMention | null {
  if (caret < 1 || caret > text.length) return null;
  let start = caret - 1;
  while (start >= 0 && !/\s/.test(text[start])) {
    if (text[start] === "@") break;
    start -= 1;
  }
  if (start < 0 || text[start] !== "@") return null;
  if (start > 0 && !/\s/.test(text[start - 1])) return null;
  let end = caret;
  while (end < text.length && !/\s/.test(text[end])) end += 1;
  const query = text.slice(start + 1, caret);
  if (query.startsWith('"') || query.length > MAX_MENTION_QUERY) return null;
  return { start, end, query };
}

export function formatMention(path: string): string {
  return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}

/** Replaces the active mention with the chosen path and returns the new caret. */
export function applyMention(
  text: string,
  mention: ActiveMention,
  path: string,
): { text: string; caret: number } {
  const inserted = `${formatMention(path)} `;
  const after = text.slice(mention.end).replace(/^ /, "");
  const next = `${text.slice(0, mention.start)}${inserted}${after}`;
  return { text: next, caret: mention.start + inserted.length };
}

/** Appends `@path` mentions for dropped non-image files. */
export function appendMentions(text: string, paths: readonly string[]): string {
  if (!paths.length) return text;
  const mentions = paths.map(formatMention).join(" ");
  if (!text) return `${mentions} `;
  return `${text}${/\s$/.test(text) ? "" : " "}${mentions} `;
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

export function isImagePath(path: string): boolean {
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.has(extension);
}

const TEXT_EXTENSIONS = new Set(
  (
    "txt md mdx markdown csv tsv json jsonc yaml yml toml ini cfg conf log xml html htm css scss " +
    "ts tsx js jsx mjs cjs rs py rb go java kt swift c h cc cpp hpp cs php sh ps1 sql vue svelte"
  ).split(" "),
);

/** Chip icon for a composer attachment. Rust decides what is really sent by reading the file. */
export function attachmentKind(path: string): "image" | "text" | "file" {
  if (isImagePath(path)) return "image";
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  return TEXT_EXTENSIONS.has(extension) ? "text" : "file";
}
