import type { MessageItem, ToolItem, TranscriptItem } from "@/lib/types";

/**
 * Artifact and plan detection.
 *
 * Detection runs only on completed assistant messages and finished tool calls, never on streaming
 * text. Results are cached per immutable transcript item, so repeated renders do not re-parse.
 * Everything retained here is bounded: artifacts, versions per artifact, inline content and plan
 * items all have explicit caps.
 */

export type ArtifactKind = "html" | "svg" | "mermaid" | "markdown";

export const MAX_ARTIFACTS = 32;
export const MAX_VERSIONS = 12;
export const MAX_BLOCKS_PER_MESSAGE = 8;
export const MAX_INLINE_CONTENT = 1_000_000;
export const MAX_PLAN_ITEMS = 100;
const MAX_PLAN_TEXT = 500;
const MAX_TITLE = 80;

export interface ArtifactVersion {
  /** Unique per transcript source and block. */
  id: string;
  /** Versions sharing a key are the same artifact over time. */
  key: string;
  kind: ArtifactKind;
  title: string;
  sourceId: string;
  sourceType: "message" | "tool";
  /** Inline content, or null when it must be read from `path` on disk. */
  content: string | null;
  path: string | null;
}

export interface Artifact {
  key: string;
  kind: ArtifactKind;
  title: string;
  versions: ArtifactVersion[];
}

export interface ArtifactFile {
  path: string;
  content: string;
  bytes: number;
}

export type PlanStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface PlanItem {
  text: string;
  status: PlanStatus;
}

export interface Plan {
  toolId: string;
  toolName: string;
  items: PlanItem[];
  updating: boolean;
}

export const KIND_LABEL: Record<ArtifactKind, string> = {
  html: "HTML",
  svg: "SVG",
  mermaid: "Mermaid",
  markdown: "Markdown",
};

export const KIND_EXTENSION: Record<ArtifactKind, string> = {
  html: "html",
  svg: "svg",
  mermaid: "mmd",
  markdown: "md",
};

const EXTENSION_KIND: Record<string, ArtifactKind> = {
  html: "html",
  htm: "html",
  svg: "svg",
  md: "markdown",
  markdown: "markdown",
  mmd: "mermaid",
  mermaid: "mermaid",
};

const FILE_TOOLS = new Set([
  "write",
  "edit",
  "create",
  "write_file",
  "edit_file",
  "create_file",
  "multi_edit",
  "multiedit",
  "str_replace_editor",
  "str_replace_based_edit_tool",
]);
const INLINE_CONTENT_TOOLS = new Set(["write", "create", "write_file", "create_file"]);

const PLAN_TOOLS = new Set([
  "todo_write",
  "todowrite",
  "write_todos",
  "update_todos",
  "todo",
  "todos",
  "update_plan",
  "plan",
]);

export interface Fence {
  info: string;
  body: string;
}

/** CommonMark-style fenced block scanner (backtick and tilde fences, matching lengths). */
export function parseFences(text: string): Fence[] {
  const fences: Fence[] = [];
  const lines = text.split("\n");
  let open: { marker: string; length: number; info: string; start: number } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/\r$/, "");
    if (!open) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (!match) continue;
      const fence = match[1];
      const info = match[2].trim();
      if (fence[0] === "`" && info.includes("`")) continue;
      open = { marker: fence[0], length: fence.length, info, start: index + 1 };
      continue;
    }
    const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
    if (close && close[1][0] === open.marker && close[1].length >= open.length) {
      fences.push({ info: open.info, body: lines.slice(open.start, index).join("\n") });
      open = null;
    }
  }
  return fences;
}

function looksLikeSvg(body: string) {
  return /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(body);
}

export function classifyFence(info: string, body: string): ArtifactKind | null {
  const language = info.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!body.trim()) return null;
  if (language === "mermaid" || language === "mmd") return "mermaid";
  if (language === "svg") return looksLikeSvg(body) ? "svg" : null;
  if (language === "markdown" || language === "md") return "markdown";
  if (language === "html" || language === "htm" || language === "xhtml") {
    if (looksLikeSvg(body)) return "svg";
    return /<[a-z!][\s\S]*>/i.test(body) && body.trim().length >= 20 ? "html" : null;
  }
  if (language === "xml") return looksLikeSvg(body) ? "svg" : null;
  return null;
}

function clip(value: string, limit = MAX_TITLE) {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function decodeEntities(value: string) {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

export function contentTitle(kind: ArtifactKind, body: string): string | null {
  if (kind === "html" || kind === "svg") {
    const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body.slice(0, 20_000));
    const title = match ? clip(decodeEntities(match[1])) : "";
    return title || null;
  }
  if (kind === "markdown") {
    const match = /^#{1,2}\s+(.+)$/m.exec(body.slice(0, 20_000));
    return match ? clip(match[1].replace(/[#*_`]/g, "")) || null : null;
  }
  const frontmatter = /^\s*---\s*\n[\s\S]*?^title:\s*(.+)$/m.exec(body.slice(0, 4_000));
  if (frontmatter) return clip(frontmatter[1].replace(/^["']|["']$/g, "")) || null;
  const accTitle = /^\s*(?:title|accTitle:?)\s+(.+)$/m.exec(body.slice(0, 4_000));
  return accTitle ? clip(accTitle[1]) || null : null;
}

function infoName(info: string): string | null {
  const titled = /\btitle=(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(info);
  if (titled) return clip(titled[1] ?? titled[2] ?? titled[3] ?? "") || null;
  const file = info
    .split(/\s+/)
    .slice(1)
    .find((token) => /^[\w.\-/\\]+\.[a-z0-9]+$/i.test(token));
  return file ?? null;
}

export function normalizePath(path: string) {
  return path.trim().replace(/^@/, "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

export function baseName(path: string) {
  return path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? path;
}

function fallbackTitle(kind: ArtifactKind, body: string) {
  if (kind === "mermaid") {
    const type = body
      .replace(/^\s*---[\s\S]*?---\s*/, "")
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("%%"))
      ?.split(/\s+/)[0];
    return type ? `Mermaid ${clip(type, 32)}` : "Mermaid diagram";
  }
  return kind === "html" ? "HTML page" : kind === "svg" ? "SVG image" : "Markdown document";
}

const messageCache = new WeakMap<MessageItem, ArtifactVersion[]>();
const toolCache = new WeakMap<ToolItem, ArtifactVersion[]>();
const planCache = new WeakMap<ToolItem, Plan | null>();
const collectionCache = new WeakMap<TranscriptItem[], Artifact[]>();
const EMPTY: ArtifactVersion[] = [];

export function detectMessageArtifacts(message: MessageItem): ArtifactVersion[] {
  if (message.role !== "assistant" || !message.complete) return EMPTY;
  const cached = messageCache.get(message);
  if (cached) return cached;
  let result = EMPTY;
  if (message.text.includes("```") || message.text.includes("~~~")) {
    const found: ArtifactVersion[] = [];
    for (const fence of parseFences(message.text)) {
      if (found.length >= MAX_BLOCKS_PER_MESSAGE) break;
      const kind = classifyFence(fence.info, fence.body);
      if (!kind || fence.body.length > MAX_INLINE_CONTENT) continue;
      const named = infoName(fence.info);
      const title = contentTitle(kind, fence.body);
      const index = found.length;
      const key = named
        ? named.includes(".")
          ? `file:${normalizePath(named)}`
          : `${kind}:title:${named.toLowerCase()}`
        : title
          ? `${kind}:title:${title.toLowerCase()}`
          : `${kind}:${message.id}:${index}`;
      found.push({
        id: `${message.id}#${index}`,
        key,
        kind,
        title: named ?? title ?? fallbackTitle(kind, fence.body),
        sourceId: message.id,
        sourceType: "message",
        content: fence.body,
        path: named?.includes(".") ? named : null,
      });
    }
    if (found.length) result = found;
  }
  messageCache.set(message, result);
  return result;
}

function stringArg(args: unknown, ...keys: string[]) {
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  for (const key of keys) {
    if (typeof record[key] === "string") return record[key] as string;
  }
  return "";
}

export function detectToolArtifacts(tool: ToolItem): ArtifactVersion[] {
  if (tool.status !== "success") return EMPTY;
  const cached = toolCache.get(tool);
  if (cached) return cached;
  let result = EMPTY;
  const name = tool.name.toLowerCase();
  const path = FILE_TOOLS.has(name) ? stringArg(tool.args, "path", "file_path", "filePath") : "";
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  const kind = path ? EXTENSION_KIND[extension] : undefined;
  if (kind) {
    const inline = INLINE_CONTENT_TOOLS.has(name) && !tool.argsTruncated;
    const content = inline ? stringArg(tool.args, "content", "text", "file_text") : "";
    const usable = content && content.length <= MAX_INLINE_CONTENT ? content : null;
    result = [
      {
        id: `${tool.id}#0`,
        key: `file:${normalizePath(path)}`,
        kind,
        title: baseName(path),
        sourceId: tool.id,
        sourceType: "tool",
        content: usable,
        path,
      },
    ];
  }
  toolCache.set(tool, result);
  return result;
}

export function detectItemArtifacts(item: TranscriptItem): ArtifactVersion[] {
  if (item.type === "message") return detectMessageArtifacts(item);
  if (item.type === "tool") return detectToolArtifacts(item);
  return EMPTY;
}

/** Groups detected versions into artifacts, newest artifact first, all bounded. */
export function collectArtifacts(items: TranscriptItem[]): Artifact[] {
  const cached = collectionCache.get(items);
  if (cached) return cached;
  const byKey = new Map<string, Artifact>();
  for (const item of items) {
    for (const version of detectItemArtifacts(item)) {
      let artifact = byKey.get(version.key);
      if (artifact) {
        // Re-insert so iteration order reflects the latest update.
        byKey.delete(version.key);
      } else {
        artifact = { key: version.key, kind: version.kind, title: version.title, versions: [] };
      }
      artifact.versions.push(version);
      if (artifact.versions.length > MAX_VERSIONS) artifact.versions.shift();
      artifact.kind = version.kind;
      artifact.title = version.title;
      byKey.set(version.key, artifact);
      if (byKey.size > MAX_ARTIFACTS) {
        const oldest = byKey.keys().next().value;
        if (oldest !== undefined) byKey.delete(oldest);
      }
    }
  }
  const result = [...byKey.values()].reverse();
  collectionCache.set(items, result);
  return result;
}

function planStatus(record: Record<string, unknown>): PlanStatus {
  const raw = String(record.status ?? record.state ?? "")
    .toLowerCase()
    .replace(/[\s-]/g, "_");
  if (["completed", "complete", "done", "finished", "success"].includes(raw)) return "completed";
  if (["in_progress", "active", "doing", "running", "started", "current"].includes(raw))
    return "in_progress";
  if (["cancelled", "canceled", "skipped", "abandoned"].includes(raw)) return "cancelled";
  if (record.done === true || record.completed === true || record.checked === true)
    return "completed";
  return "pending";
}

function planText(value: unknown) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  for (const key of ["content", "text", "step", "title", "task", "description", "activeForm"]) {
    if (typeof record[key] === "string" && record[key]) return record[key] as string;
  }
  return "";
}

function planItems(source: unknown): PlanItem[] | null {
  if (!source || typeof source !== "object") return null;
  const record = source as Record<string, unknown>;
  const list = ["todos", "plan", "items", "tasks", "steps"]
    .map((key) => record[key])
    .find(Array.isArray) as unknown[] | undefined;
  if (!list) return null;
  return list
    .slice(0, MAX_PLAN_ITEMS)
    .map((entry) => ({
      text: clip(planText(entry), MAX_PLAN_TEXT),
      status:
        entry && typeof entry === "object"
          ? planStatus(entry as Record<string, unknown>)
          : ("pending" as PlanStatus),
    }))
    .filter((item) => item.text);
}

export function isPlanTool(tool: ToolItem) {
  return PLAN_TOOLS.has(tool.name.toLowerCase());
}

export function planFromTool(tool: ToolItem): Plan | null {
  if (!isPlanTool(tool) || tool.status === "error") return null;
  if (planCache.has(tool)) return planCache.get(tool) ?? null;
  // Prefer the tool's resulting state; fall back to the requested list.
  const items = planItems(tool.details) ?? planItems(tool.args);
  const plan = items
    ? { toolId: tool.id, toolName: tool.name, items, updating: tool.status === "running" }
    : null;
  planCache.set(tool, plan);
  return plan;
}

/** The most recent plan in the visible transcript. */
export function latestPlan(items: TranscriptItem[]): Plan | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.type !== "tool") continue;
    const plan = planFromTool(item);
    if (plan) return plan;
  }
  return null;
}
