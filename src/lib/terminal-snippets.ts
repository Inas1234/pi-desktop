import type { TerminalShell } from "@/lib/types";

/** What a fenced chat code block can be sent to a terminal as. */
export type SnippetKind = "posix" | "powershell" | "cmd" | "python" | "node";

const LANGUAGES: Record<string, SnippetKind> = {
  bash: "posix",
  sh: "posix",
  shell: "posix",
  zsh: "posix",
  console: "posix",
  shellsession: "posix",
  "shell-session": "posix",
  powershell: "powershell",
  pwsh: "powershell",
  ps1: "powershell",
  ps: "powershell",
  cmd: "cmd",
  bat: "cmd",
  batch: "cmd",
  python: "python",
  python3: "python",
  py: "python",
  javascript: "node",
  js: "node",
  mjs: "node",
  cjs: "node",
  node: "node",
};

export function snippetKind(language: string | null | undefined): SnippetKind | null {
  if (!language) return null;
  return LANGUAGES[language.toLowerCase()] ?? null;
}

/** Pick the shell for a new tab opened to run a snippet. */
export function preferredShell(
  kind: SnippetKind,
  available: ReadonlySet<TerminalShell>,
  fallback: TerminalShell,
): TerminalShell {
  if (kind === "posix" && available.has("gitBash")) return "gitBash";
  if (kind === "cmd" && available.has("cmd")) return "cmd";
  if (kind === "powershell" && fallback !== "powershell" && fallback !== "pwsh") {
    return available.has("pwsh") ? "pwsh" : "powershell";
  }
  return fallback;
}

/** Normalize line endings, drop trailing blank lines, and strip `$ ` prompts. */
function normalize(kind: SnippetKind, code: string) {
  let lines = code.replace(/\r\n?/g, "\n").replace(/\s+$/, "").split("\n");
  if (kind === "posix" && lines.some((line) => line.startsWith("$ "))) {
    lines = lines.filter((line) => line.startsWith("$ ")).map((line) => line.slice(2));
  }
  return lines.join("\n");
}

export type TerminalInput = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Build the text to place at a shell prompt. The result never ends in a
 * newline: the user reviews it and presses Enter themselves. Interpreter code
 * is wrapped so the shell feeds it to python/node on stdin.
 */
export function buildTerminalInput(
  kind: SnippetKind,
  code: string,
  shell: TerminalShell,
): TerminalInput {
  const body = normalize(kind, code);
  if (!body.trim()) return { ok: false, reason: "The code block is empty" };
  if (kind === "posix" || kind === "powershell" || kind === "cmd") return { ok: true, text: body };

  const interpreter = kind === "python" ? "python" : "node";
  const lines = body.split("\n");
  if (shell === "powershell" || shell === "pwsh") {
    if (lines.some((line) => line.startsWith("'@"))) {
      return { ok: false, reason: "This code can't be wrapped in a PowerShell here-string" };
    }
    return { ok: true, text: `@'\n${body}\n'@ | ${interpreter} -` };
  }
  if (shell === "gitBash") {
    if (lines.some((line) => line === "PI_EOF")) {
      return { ok: false, reason: "This code can't be wrapped in a heredoc" };
    }
    return { ok: true, text: `${interpreter} - <<'PI_EOF'\n${body}\nPI_EOF` };
  }
  if (lines.length === 1 && !body.includes('"')) {
    return { ok: true, text: `${interpreter} ${kind === "python" ? "-c" : "-e"} "${body}"` };
  }
  return {
    ok: false,
    reason: "Command Prompt can't pass this code to an interpreter. Use a PowerShell tab.",
  };
}
