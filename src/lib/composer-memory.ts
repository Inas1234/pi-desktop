/**
 * Composer drafts per chat and sent-prompt history per project.
 *
 * Both are small, bounded, WebView-local UI conveniences (like scroll
 * position), not durable app configuration, so they live in localStorage
 * instead of crossing IPC on every keystroke. Each draft is stored under its
 * own key so typing rewrites one short string, never the whole map.
 */

const DRAFT_PREFIX = "pi-desktop:draft:";
const DRAFT_INDEX = "pi-desktop:draft-index";
const HISTORY_PREFIX = "pi-desktop:history:";
export const MAX_DRAFTS = 64;
export const MAX_DRAFT_CHARS = 32_000;
export const MAX_HISTORY = 50;
const MAX_HISTORY_ENTRY_CHARS = 8_000;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = storage()?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: string | null) {
  try {
    const store = storage();
    if (!store) return;
    if (value === null) store.removeItem(key);
    else store.setItem(key, value);
  } catch {
    // Quota or privacy errors only cost the convenience, never the message.
  }
}

/** Stable key for a chat: its session file, or the project's unsaved new chat. */
export function draftKey(projectId: string, sessionFile: string | null | undefined): string {
  return sessionFile ? `session:${sessionFile.toLowerCase()}` : `new:${projectId}`;
}

export function loadDraft(key: string): string {
  try {
    return storage()?.getItem(DRAFT_PREFIX + key) ?? "";
  } catch {
    return "";
  }
}

export function saveDraft(key: string, text: string) {
  const index = readJson<string[]>(DRAFT_INDEX, []).filter((entry) => entry !== key);
  if (!text.trim()) {
    write(DRAFT_PREFIX + key, null);
    write(DRAFT_INDEX, JSON.stringify(index));
    return;
  }
  index.push(key);
  while (index.length > MAX_DRAFTS) {
    const evicted = index.shift();
    if (evicted) write(DRAFT_PREFIX + evicted, null);
  }
  write(DRAFT_PREFIX + key, text.slice(0, MAX_DRAFT_CHARS));
  write(DRAFT_INDEX, JSON.stringify(index));
}

export function loadHistory(projectId: string): string[] {
  const value = readJson<unknown>(HISTORY_PREFIX + projectId, []);
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

export function rememberPrompt(projectId: string, text: string): string[] {
  const entry = text.trim().slice(0, MAX_HISTORY_ENTRY_CHARS);
  const history = loadHistory(projectId);
  if (!entry) return history;
  const next = [...history.filter((item) => item !== entry), entry].slice(-MAX_HISTORY);
  write(HISTORY_PREFIX + projectId, JSON.stringify(next));
  return next;
}

/**
 * Steps through history like a shell. `position` is null while editing the
 * live draft; Up moves to older entries, Down back toward the draft.
 */
export function stepHistory(
  history: readonly string[],
  position: number | null,
  direction: "older" | "newer",
): number | null {
  if (!history.length) return null;
  if (direction === "older") {
    if (position === null) return history.length - 1;
    return Math.max(0, position - 1);
  }
  if (position === null) return null;
  return position + 1 >= history.length ? null : position + 1;
}
