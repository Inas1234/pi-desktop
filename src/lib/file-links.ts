import { desktop } from "@/lib/bridge";
import { appStore } from "@/stores/app-store";
import { filesStore } from "@/stores/files-store";

/**
 * File paths in chat: Markdown link targets, inline code and tool-card paths. Detection is
 * text-only (no disk check while rendering); a click asks Rust, which validates the path and
 * refuses anything outside the project.
 */

export interface FileTarget {
  path: string;
  line: number | null;
}

const MAX_PATH_LENGTH = 260;
const EXTENSIONLESS = /^(dockerfile|makefile|license|readme|\.env(\..+)?|\.gitignore|\.npmrc)$/i;
/** Bare names (no folder) count as files only with an extension commonly seen in a repo, so
 * `obj.prop` or `a.b.c` in inline code stay plain code. */
const BARE_EXTENSIONS = new Set(
  (
    "ts tsx js jsx mjs cjs mts cts json jsonc md mdx txt rs toml yaml yml lock css scss less " +
    "html htm svg xml py rb go java kt swift c h cc cpp hpp cs php sh ps1 psm1 bat cmd sql " +
    "vue svelte astro ini cfg conf env log csv tsv png jpg jpeg gif webp ico pdf docx xlsx zig " +
    "lua dart ex exs erl hs ml scala gradle proto graphql gql prisma mmd tf"
  ).split(" "),
);

function stripLocation(value: string): FileTarget {
  const anchor = /#L(\d+)(?:-L?\d+)?$/.exec(value);
  if (anchor) return { path: value.slice(0, anchor.index), line: Number(anchor[1]) };
  const colon = /:(\d+)(?::\d+)?$/.exec(value);
  // `C:` alone is a drive; a line needs something before it besides the drive letter.
  if (colon && colon.index > 1)
    return { path: value.slice(0, colon.index), line: Number(colon[1]) };
  return { path: value, line: null };
}

function baseName(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? path;
}

function extensionOf(name: string): string | null {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(name);
  if (!match || !/[A-Za-z]/.test(match[1]) || match.index === 0) return null;
  return match[1].toLowerCase();
}

/** Parses a link target or code span as a file path, with an optional line. */
export function parseFileTarget(raw: string): FileTarget | null {
  let value = raw.trim();
  if (!value || value.length > MAX_PATH_LENGTH || /\s/.test(value)) return null;
  if (/^file:\/\//i.test(value)) {
    try {
      value = decodeURIComponent(value.slice(7)).replace(/^\/(?=[A-Za-z]:)/, "");
    } catch {
      return null; // a malformed escape such as `100%.txt`
    }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) {
    return null; // a URL scheme such as https: or mailto:
  }
  const target = stripLocation(value);
  const name = baseName(target.path);
  if (!name || (!extensionOf(name) && !EXTENSIONLESS.test(name))) return null;
  return target;
}

/** Whether inline code reads as a file path rather than code that merely contains dots. */
export function looksLikeFilePath(text: string): boolean {
  const target = parseFileTarget(text);
  if (!target) return false;
  if (/[\\/]/.test(target.path)) return /^[\w@.~:\\/-]+$/.test(target.path);
  const name = target.path;
  if (!/^[\w.-]+$/.test(name) || EXTENSIONLESS.test(name)) return EXTENSIONLESS.test(name);
  const extension = extensionOf(name);
  // `a.b.c` and `obj.prop` are code; a single dot before a known extension is a file.
  const parts = name.split(".").length;
  if (extension === null || !BARE_EXTENSIONS.has(extension) || parts > 3) return false;
  // `app.test.ts` is a file; `a.b.c` is a property chain.
  return parts === 2 || extension.length >= 2;
}

interface ClickModifiers {
  ctrlKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}

/** Opens a chat path in the Files tab, or externally with Ctrl/Shift-click, in the project
 * that is showing. Errors (not found, outside the project) become a notice. */
export function openFileTarget(raw: string, modifiers: ClickModifiers = {}) {
  const target = parseFileTarget(raw);
  const projectId = appStore.getSnapshot().activeProjectId;
  if (!target || !projectId) return;
  if (modifiers.ctrlKey || modifiers.shiftKey || modifiers.metaKey) {
    void desktop
      .readProjectFile(projectId, target.path)
      .then((file) => desktop.openChangedFile(projectId, file.path))
      .catch((cause) => appStore.showError(cause instanceof Error ? cause.message : String(cause)));
    return;
  }
  void filesStore.openFile(projectId, target.path, target.line);
}
