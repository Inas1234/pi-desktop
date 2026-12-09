import { toolLineChanges } from "@/lib/tool-line-changes";
import type { ToolItem, TranscriptItem } from "@/lib/types";

/** Matches the Rust per-file bound so chat-derived diffs obey the same limit. */
export const MAX_CHAT_PATCH_CHARS = 512 * 1024;
/** Defensive row cap when rendering any patch. */
export const MAX_DIFF_ROWS = 25_000;

export type DiffRowKind = "hunk" | "context" | "add" | "del" | "note";

export interface DiffRow {
  kind: DiffRowKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface SplitRow {
  kind: "hunk" | "note" | "pair";
  left: DiffRow | null;
  right: DiffRow | null;
  text: string;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Parses unified hunks (from git or Pi's edit tool) into display rows. File headers are skipped. */
export function parsePatch(patch: string, maxRows = MAX_DIFF_ROWS): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldLine: number | null = null;
  let newLine: number | null = null;
  let inHunk = false;
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();

  for (const raw of lines) {
    if (rows.length >= maxRows) break;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("@@")) {
      const match = HUNK_HEADER.exec(line);
      oldLine = match ? Number(match[1]) : null;
      newLine = match ? Number(match[2]) : null;
      inHunk = true;
      rows.push({ kind: "hunk", oldLine: null, newLine: null, text: line });
      continue;
    }
    if (!inHunk) continue;
    const marker = line[0];
    const text = line.slice(1);
    if (marker === "+") {
      rows.push({ kind: "add", oldLine: null, newLine, text });
      if (newLine !== null) newLine += 1;
    } else if (marker === "-") {
      rows.push({ kind: "del", oldLine, newLine: null, text });
      if (oldLine !== null) oldLine += 1;
    } else if (marker === "\\") {
      rows.push({ kind: "note", oldLine: null, newLine: null, text: line.slice(2) });
    } else if (marker === " " || line === "") {
      rows.push({ kind: "context", oldLine, newLine, text });
      if (oldLine !== null) oldLine += 1;
      if (newLine !== null) newLine += 1;
    } else {
      // A new file header or unknown record ends the current hunk.
      inHunk = false;
    }
  }
  return rows;
}

/** Pairs removed and added runs side by side; context appears on both sides. */
export function toSplitRows(rows: DiffRow[]): SplitRow[] {
  const result: SplitRow[] = [];
  let removed: DiffRow[] = [];
  let added: DiffRow[] = [];

  const flush = () => {
    const length = Math.max(removed.length, added.length);
    for (let index = 0; index < length; index += 1) {
      result.push({
        kind: "pair",
        left: removed[index] ?? null,
        right: added[index] ?? null,
        text: "",
      });
    }
    removed = [];
    added = [];
  };

  for (const row of rows) {
    if (row.kind === "del") {
      if (added.length) flush();
      removed.push(row);
    } else if (row.kind === "add") {
      added.push(row);
    } else {
      flush();
      if (row.kind === "context") result.push({ kind: "pair", left: row, right: row, text: "" });
      else result.push({ kind: row.kind, left: null, right: null, text: row.text });
    }
  }
  flush();
  return result;
}

// --- Chat attribution -----------------------------------------------------------------------

export interface ChatFileChange {
  /** Project-relative `/` path, or a normalized absolute path when outside the project. */
  path: string;
  external: boolean;
  toolIds: string[];
  added: number;
  removed: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isMutationTool(item: TranscriptItem): item is ToolItem {
  if (item.type !== "tool" || item.status !== "success") return false;
  const name = item.name.toLowerCase();
  return name === "edit" || name === "write";
}

function toolPath(tool: ToolItem): string | null {
  const args = record(tool.args);
  const value = args?.path ?? args?.file_path;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function slashes(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\/\/\?\//, "");
}

function isAbsolute(value: string): boolean {
  return /^[a-zA-Z]:\//.test(value) || value.startsWith("/");
}

/** Resolves a tool's path argument against the project the way Pi does, for display and matching. */
export function relativeToProject(
  raw: string,
  projectPath: string,
): { path: string; external: boolean } {
  let value = slashes(raw.startsWith("@") ? raw.slice(1) : raw);
  while (value.startsWith("./")) value = value.slice(2);
  if (!isAbsolute(value)) return { path: value.replace(/\/{2,}/g, "/"), external: false };

  const root = slashes(projectPath).replace(/\/+$/, "");
  const prefix = `${root}/`;
  if (value.toLowerCase().startsWith(prefix.toLowerCase())) {
    return { path: value.slice(prefix.length), external: false };
  }
  return { path: value, external: true };
}

/** Case-insensitive key used to match chat paths against git paths on Windows. */
export function pathKey(path: string): string {
  return path.toLowerCase();
}

/** Files edited or written by successful Pi tool calls in the loaded transcript. */
export function chatFileChanges(messages: TranscriptItem[], projectPath: string): ChatFileChange[] {
  const files = new Map<string, ChatFileChange>();
  for (const item of messages) {
    if (!isMutationTool(item)) continue;
    const raw = toolPath(item);
    if (!raw) continue;
    const { path, external } = relativeToProject(raw, projectPath);
    const key = pathKey(path);
    const entry = files.get(key) ?? { path, external, toolIds: [], added: 0, removed: 0 };
    const counts = toolLineChanges(item);
    entry.toolIds.push(item.id);
    entry.added += counts?.added ?? 0;
    entry.removed += counts?.removed ?? 0;
    files.set(key, entry);
  }
  return [...files.values()].sort((left, right) => left.path.localeCompare(right.path));
}

function hunksFrom(patch: string): string {
  const start = patch.startsWith("@@") ? 0 : patch.indexOf("\n@@");
  return start < 0 ? "" : patch.slice(start === 0 ? 0 : start + 1);
}

function prefixed(text: string, marker: "+" | "-"): string {
  if (!text) return "";
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => `${marker}${line}`).join("\n");
}

/** Builds the before/after patch Pi reported for one tool call, without reading the disk. */
export function toolPatch(tool: ToolItem): string {
  const details = record(tool.details);
  if (typeof details?.patch === "string") {
    const hunks = hunksFrom(details.patch);
    if (hunks) return hunks;
  }
  const args = record(tool.args) ?? {};
  if (tool.name.toLowerCase() === "write") {
    const content = typeof args.content === "string" ? args.content : "";
    const body = prefixed(content, "+");
    const count = body ? body.split("\n").length : 0;
    return count ? `@@ -0,0 +1,${count} @@ write\n${body}\n` : "";
  }
  const edits = Array.isArray(args.edits) ? args.edits : [args];
  let patch = "";
  edits.forEach((edit, index) => {
    const values = record(edit);
    if (!values) return;
    const before = values.oldText ?? values.old_text;
    const after = values.newText ?? values.new_text;
    if (typeof before !== "string" && typeof after !== "string") return;
    patch += `@@ edit ${index + 1} @@\n`;
    const removed = prefixed(typeof before === "string" ? before : "", "-");
    const added = prefixed(typeof after === "string" ? after : "", "+");
    if (removed) patch += `${removed}\n`;
    if (added) patch += `${added}\n`;
  });
  return patch;
}

/** Concatenates every reported patch for one chat file, bounded like git diffs. */
export function chatFilePatch(
  messages: TranscriptItem[],
  change: ChatFileChange,
): { patch: string | null; tooLarge: boolean } {
  const ids = new Set(change.toolIds);
  let patch = "";
  for (const item of messages) {
    if (item.type !== "tool" || !ids.has(item.id)) continue;
    patch += toolPatch(item);
    if (patch.length > MAX_CHAT_PATCH_CHARS) return { patch: null, tooLarge: true };
  }
  return { patch: patch || null, tooLarge: false };
}

const READ_ONLY_TOOLS = new Set(["read", "ls", "grep", "find"]);

/**
 * Cheap signature that changes when a tool that may have touched files finishes. Pi's built-in
 * read-only tools are skipped; bash, edit, write, and extension tools all count.
 */
export function completedToolSignature(messages: TranscriptItem[]): string {
  let count = 0;
  let last = "";
  for (const item of messages) {
    if (
      item.type === "tool" &&
      item.status !== "running" &&
      !READ_ONLY_TOOLS.has(item.name.toLowerCase())
    ) {
      count += 1;
      last = item.id;
    }
  }
  return `${count}:${last}`;
}

// --- Syntax-light highlighting ------------------------------------------------------------------

export type Language = "c" | "hash" | "markup" | "plain";

export interface Token {
  text: string;
  kind: "keyword" | "string" | "comment" | "number" | null;
}

const C_LIKE = new Set([
  "c",
  "cc",
  "cpp",
  "cs",
  "css",
  "go",
  "h",
  "hpp",
  "java",
  "js",
  "json",
  "jsonc",
  "jsx",
  "kt",
  "less",
  "mjs",
  "cjs",
  "php",
  "rs",
  "scss",
  "swift",
  "ts",
  "tsx",
  "mts",
  "cts",
  "zig",
]);
const HASH = new Set([
  "bash",
  "cfg",
  "conf",
  "ini",
  "ps1",
  "py",
  "r",
  "rb",
  "sh",
  "toml",
  "yaml",
  "yml",
  "zsh",
]);
const MARKUP = new Set(["html", "htm", "svg", "vue", "xml", "svelte"]);

const KEYWORDS = new Set(
  (
    "abstract as async await break case catch class const continue def default defer del do elif " +
    "else enum export extends false final finally fn for from func function if impl import in " +
    "interface is let loop match mod mut new nil none null package pass private protected pub " +
    "public raise readonly return self static struct super switch this throw true try type " +
    "typeof undefined use var void where while with yield"
  ).split(" "),
);

export function languageFor(path: string): Language {
  const name = path.split("/").at(-1)?.toLowerCase() ?? "";
  if (name === "dockerfile" || name === "makefile" || name.startsWith(".env")) return "hash";
  const extension = name.includes(".") ? (name.split(".").at(-1) ?? "") : "";
  if (C_LIKE.has(extension)) return "c";
  if (HASH.has(extension)) return "hash";
  if (MARKUP.has(extension)) return "markup";
  return "plain";
}

const TOKEN_PATTERNS: Record<Exclude<Language, "plain">, RegExp> = {
  c: /(\/\/.*$|\/\*.*?(?:\*\/|$))|("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|`(?:[^`\\]|\\.)*`?)|(\b\d[\d_.xXa-fA-F]*\b)|([A-Za-z_$][\w$]*)/g,
  hash: /(#.*$)|("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?)|(\b\d[\d_.]*\b)|([A-Za-z_][\w]*)/g,
  markup: /(<!--.*?(?:-->|$))|("[^"]*"?|'[^']*'?)|(\b\d+\b)|(<\/?[A-Za-z][\w:-]*)/g,
};

/** Tokenizes one line for light, monochrome emphasis. Lines are already bounded by the caller. */
export function highlightLine(text: string, language: Language): Token[] {
  if (language === "plain" || !text || text.length > 2_000) return [{ text, kind: null }];
  const pattern = TOKEN_PATTERNS[language];
  pattern.lastIndex = 0;
  const tokens: Token[] = [];
  let cursor = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (match[0] === "") {
      pattern.lastIndex += 1;
      continue;
    }
    let kind: Token["kind"] = null;
    if (match[1]) kind = "comment";
    else if (match[2]) kind = "string";
    else if (match[3]) kind = "number";
    else if (match[4]) {
      kind = language === "markup" || KEYWORDS.has(match[4]) ? "keyword" : null;
    }
    if (!kind) continue;
    if (match.index > cursor) tokens.push({ text: text.slice(cursor, match.index), kind: null });
    tokens.push({ text: match[0], kind });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) tokens.push({ text: text.slice(cursor), kind: null });
  return tokens;
}
