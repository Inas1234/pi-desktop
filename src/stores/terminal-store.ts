import { useSyncExternalStore } from "react";

import { desktop } from "@/lib/bridge";
import { buildTerminalInput, preferredShell, snippetKind } from "@/lib/terminal-snippets";
import type { TerminalEvent, TerminalShell, TerminalShellOption } from "@/lib/types";
import { appStore } from "@/stores/app-store";

export interface TerminalTab {
  id: string;
  projectId: string;
  shell: TerminalShell;
  title: string;
  cwd: string;
  status: "running" | "exited";
  exitCode: number | null;
}

/** A multi-line snippet waiting for the user to review it before it runs. */
export interface PendingSnippet {
  terminalId: string;
  text: string;
}

export interface TerminalState {
  /** Panel visible. */
  open: boolean;
  /** Panel component loaded; false again once every tab is closed. */
  mounted: boolean;
  height: number;
  tabs: TerminalTab[];
  activeTabId: string | null;
  starting: boolean;
  pending: PendingSnippet | null;
  notice: string | null;
  shells: TerminalShellOption[] | null;
}

/** How a mounted xterm instance receives output. Lives outside React state. */
export interface TerminalAttachment {
  write(data: string): void;
  /** Bracketed paste. Returns false if the shell has not enabled it. */
  paste(text: string): boolean;
  focus(): void;
}

export const MIN_TERMINAL_HEIGHT = 120;
export const DEFAULT_TERMINAL_HEIGHT = 260;
/** Output kept for a tab whose view has not mounted yet. */
export const MAX_BACKLOG_CHARS = 256 * 1024;
const OPEN_SIZE = { cols: 100, rows: 24 };

const initialState: TerminalState = {
  open: false,
  mounted: false,
  height: DEFAULT_TERMINAL_HEIGHT,
  tabs: [],
  activeTabId: null,
  starting: false,
  pending: null,
  notice: null,
  shells: null,
};

let state = initialState;
const listeners = new Set<() => void>();
const attachments = new Map<string, TerminalAttachment>();
const backlogs = new Map<string, string[]>();
const backlogSizes = new Map<string, number>();

function patch(next: Partial<TerminalState>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function updateTab(id: string, next: Partial<TerminalTab>) {
  patch({ tabs: state.tabs.map((tab) => (tab.id === id ? { ...tab, ...next } : tab)) });
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function deliver(id: string, data: string) {
  const attachment = attachments.get(id);
  if (attachment) {
    attachment.write(data);
    return;
  }
  const chunks = backlogs.get(id) ?? [];
  let size = (backlogSizes.get(id) ?? 0) + data.length;
  chunks.push(data);
  while (size > MAX_BACKLOG_CHARS && chunks.length > 1) {
    size -= chunks.shift()?.length ?? 0;
  }
  backlogs.set(id, chunks);
  backlogSizes.set(id, size);
}

function route(id: string, event: TerminalEvent) {
  if (event.type === "output") {
    deliver(id, event.data);
    return;
  }
  if (!state.tabs.some((tab) => tab.id === id)) return;
  updateTab(id, { status: "exited", exitCode: event.code });
  deliver(
    id,
    `\r\n\x1b[2m[process exited${event.code == null ? "" : ` with code ${event.code}`}]\x1b[0m\r\n`,
  );
}

function clampHeight(height: number) {
  const max = Math.max(MIN_TERMINAL_HEIGHT, Math.floor(window.innerHeight * 0.7));
  return Math.round(Math.min(max, Math.max(MIN_TERMINAL_HEIGHT, height)));
}

function defaultShell(): TerminalShell {
  return appStore.getSnapshot().settings.terminalShell ?? "powershell";
}

function forget(id: string) {
  attachments.delete(id);
  backlogs.delete(id);
  backlogSizes.delete(id);
}

export const terminalStore = {
  getSnapshot: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  show() {
    patch({ open: true, mounted: true });
  },
  hide() {
    patch({ open: false });
  },
  /** Ctrl+`: hide a visible panel, otherwise show it (with a tab). */
  toggle(projectId: string | null) {
    if (state.open) {
      terminalStore.hide();
      return;
    }
    if (!state.tabs.length && projectId) {
      void terminalStore.newTab(projectId);
      return;
    }
    if (state.tabs.length) terminalStore.show();
  },
  setActive(id: string) {
    if (state.tabs.some((tab) => tab.id === id)) patch({ activeTabId: id });
  },
  setHeight(height: number) {
    patch({ height: clampHeight(height) });
  },
  clearNotice() {
    patch({ notice: null });
  },
  dismissPending() {
    patch({ pending: null });
  },

  async loadShells(force = false) {
    if (state.shells && !force) return state.shells;
    try {
      const shells = await desktop.listTerminalShells();
      patch({ shells });
      return shells;
    } catch (error) {
      patch({ notice: errorMessage(error) });
      return [];
    }
  },
  async setDefaultShell(shell: TerminalShell) {
    await appStore.updateSettings({ terminalShell: shell });
  },

  /** Start a shell in the project directory. Returns the new tab id. */
  async newTab(projectId: string, shell: TerminalShell | null = null) {
    patch({ open: true, mounted: true, starting: true, notice: null });
    let id: string | null = null;
    const early: TerminalEvent[] = [];
    try {
      const info = await desktop.openTerminal(projectId, shell, OPEN_SIZE, (event) => {
        if (id) route(id, event);
        else if (early.length < 512) early.push(event);
      });
      id = info.id;
      const tab: TerminalTab = {
        id: info.id,
        projectId: info.projectId,
        shell: info.shell,
        title: info.title,
        cwd: info.cwd,
        status: "running",
        exitCode: null,
      };
      patch({ tabs: [...state.tabs, tab], activeTabId: tab.id, starting: false });
      for (const event of early) route(tab.id, event);
      return tab.id;
    } catch (error) {
      patch({
        starting: false,
        notice: errorMessage(error),
        open: state.tabs.length > 0 || state.open,
      });
      return null;
    }
  },

  /** Kill the tab's process tree. Closing the last tab unloads the panel. */
  async closeTab(id: string) {
    const index = state.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    const tabs = state.tabs.filter((tab) => tab.id !== id);
    const activeTabId =
      state.activeTabId === id
        ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null)
        : state.activeTabId;
    forget(id);
    patch({
      tabs,
      activeTabId,
      pending: state.pending?.terminalId === id ? null : state.pending,
      ...(tabs.length ? {} : { open: false, mounted: false, notice: null }),
    });
    try {
      await desktop.closeTerminal(id);
    } catch {
      // Already gone in Rust.
    }
  },

  attach(id: string, attachment: TerminalAttachment) {
    attachments.set(id, attachment);
    for (const chunk of backlogs.get(id) ?? []) attachment.write(chunk);
    backlogs.delete(id);
    backlogSizes.delete(id);
    return () => {
      if (attachments.get(id) === attachment) attachments.delete(id);
    };
  },
  write(id: string, data: string) {
    const tab = state.tabs.find((item) => item.id === id);
    if (tab?.status !== "running") return;
    desktop.writeTerminal(id, data).catch(() => undefined);
  },
  resize(id: string, cols: number, rows: number) {
    const tab = state.tabs.find((item) => item.id === id);
    if (tab?.status !== "running") return;
    desktop.resizeTerminal(id, cols, rows).catch(() => undefined);
  },

  /**
   * Put a chat code block at a terminal prompt. Nothing is executed: single
   * lines are typed without Enter, multi-line code is bracket-pasted when the
   * shell supports it and otherwise held for review in the panel.
   */
  async runSnippet(projectId: string, language: string | null | undefined, code: string) {
    const kind = snippetKind(language);
    if (!kind) return;
    patch({ open: true, mounted: true, notice: null });
    const running = state.tabs.filter(
      (tab) => tab.projectId === projectId && tab.status === "running",
    );
    let tab = running.find((item) => item.id === state.activeTabId) ?? running.at(-1);
    if (!tab) {
      const shells = await terminalStore.loadShells();
      const available = new Set(shells.filter((item) => item.available).map((item) => item.id));
      const id = await terminalStore.newTab(
        projectId,
        preferredShell(kind, available, defaultShell()),
      );
      tab = state.tabs.find((item) => item.id === id);
      if (!tab) return;
    }
    const input = buildTerminalInput(kind, code, tab.shell);
    if (!input.ok) {
      patch({ notice: input.reason, activeTabId: tab.id });
      return;
    }
    patch({ activeTabId: tab.id, pending: null });
    const attachment = attachments.get(tab.id);
    if (!input.text.includes("\n")) {
      terminalStore.write(tab.id, input.text);
      attachment?.focus();
      return;
    }
    if (attachment?.paste(input.text)) {
      attachment.focus();
      return;
    }
    patch({ pending: { terminalId: tab.id, text: input.text } });
  },

  /** The user reviewed a held snippet and chose to run it. */
  runPending() {
    const pending = state.pending;
    if (!pending) return;
    patch({ pending: null });
    terminalStore.write(pending.terminalId, `${pending.text.replace(/\n/g, "\r")}\r`);
    attachments.get(pending.terminalId)?.focus();
  },
};

export function useTerminalStore<T>(selector: (snapshot: TerminalState) => T): T {
  return useSyncExternalStore(
    terminalStore.subscribe,
    () => selector(terminalStore.getSnapshot()),
    () => selector(terminalStore.getSnapshot()),
  );
}
