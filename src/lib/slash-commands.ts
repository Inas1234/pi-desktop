import type { PiCommand } from "@/lib/types";

export const DESKTOP_SLASH_COMMANDS: readonly PiCommand[] = [
  {
    name: "new",
    description: "Start a clean Pi session",
    source: "desktop",
  },
  {
    name: "model",
    description: "Choose the active model",
    source: "desktop",
  },
  {
    name: "settings",
    description: "Open app and project settings",
    source: "desktop",
  },
  {
    name: "login",
    description: "Configure provider credentials",
    source: "desktop",
  },
  {
    name: "packages",
    description: "Install and manage Pi packages",
    source: "desktop",
  },
  {
    name: "export",
    description: "Export this chat to Markdown",
    source: "desktop",
  },
  {
    name: "instructions",
    description: "View and edit AGENTS.md and other Pi context files",
    source: "desktop",
  },
  {
    name: "shortcuts",
    description: "Show keyboard shortcuts",
    source: "desktop",
  },
  {
    name: "browser",
    description: "Open or close the built-in browser",
    source: "desktop",
  },
];

export function matchingSlashCommands(
  text: string,
  piCommands: readonly PiCommand[],
  limit = 40,
): PiCommand[] {
  const match = /^\/([^\s]*)$/.exec(text);
  if (!match) return [];

  const query = match[1].toLowerCase();
  const commands = new Map<string, PiCommand>();
  for (const command of [...piCommands, ...DESKTOP_SLASH_COMMANDS]) {
    const name = typeof command.name === "string" ? command.name.trim() : "";
    if (!name) continue;
    const key = name.toLowerCase();
    const existing = commands.get(key);
    if (existing) {
      if (command.source === "desktop") {
        commands.set(
          key,
          existing.source === "builtin" ? { ...existing, source: "desktop" } : { ...command, name },
        );
      }
      continue;
    }
    commands.set(key, { ...command, name });
  }

  return [...commands.values()]
    .filter((command) =>
      `${command.name} ${command.argumentHint ?? ""} ${command.description ?? ""}`
        .toLowerCase()
        .includes(query),
    )
    .slice(0, limit);
}

export function desktopSlashCommand(text: string): string | null {
  const match = /^\/([^\s]+)\s*$/.exec(text);
  if (!match) return null;
  const name = match[1].toLowerCase();
  return DESKTOP_SLASH_COMMANDS.some((command) => command.name === name) ? name : null;
}

export function interactiveSlashCommand(
  text: string,
  piCommands: readonly PiCommand[],
): PiCommand | null {
  const match = /^\/([^\s]+)(?:\s.*)?$/.exec(text.trim());
  if (!match) return null;
  const name = match[1].toLowerCase();
  return (
    piCommands.find(
      (command) =>
        typeof command.name === "string" &&
        command.name.toLowerCase() === name &&
        command.source === "builtin" &&
        command.invocation === "interactive",
    ) ?? null
  );
}
