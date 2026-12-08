import { invoke, isTauri } from "@tauri-apps/api/core";

import type {
  ChatMarks,
  ContextFile,
  FileMention,
  ForkOutcome,
  ForkRequest,
  SessionSearchPage,
} from "@/lib/types";

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) throw new Error("This action is available in the desktop app");
  return invoke<T>(command, args);
}

/** Typed wrappers for the quality-of-life Tauri commands (src-tauri/src/qol_commands.rs). */
export const qolDesktop = {
  forkSession: (projectId: string, request: ForkRequest) =>
    call<ForkOutcome>("fork_session", { projectId, request }),
  renameSessionAt: (projectId: string, sessionPath: string, name: string) =>
    call<void>("rename_session_at", { projectId, sessionPath, name }),
  setChatMark: (
    projectId: string,
    sessionPath: string,
    mark: "pinned" | "archived",
    enabled: boolean,
  ) => call<ChatMarks>("set_chat_mark", { projectId, sessionPath, mark, enabled }),
  searchSessions: (projectId: string, query: string, cursor = 0, limit = 20) =>
    call<SessionSearchPage>("search_sessions", { projectId, query, cursor, limit }),
  exportSessionMarkdown: (projectId: string, sessionPath?: string | null) =>
    call<string | null>("export_session_markdown", {
      projectId,
      sessionPath: sessionPath ?? null,
    }),
  searchProjectFiles: (projectId: string, query: string, limit = 12) =>
    call<FileMention[]>("search_project_files", { projectId, query, limit }),
  listContextFiles: (projectId: string) => call<ContextFile[]>("list_context_files", { projectId }),
  readContextFile: (projectId: string, path: string) =>
    call<string>("read_context_file", { projectId, path }),
  writeContextFile: (projectId: string, path: string, content: string) =>
    call<ContextFile[]>("write_context_file", { projectId, path, content }),
  /** Sends clipboard image bytes as a raw IPC body; returns the temp file path. */
  savePastedImage: async (bytes: Uint8Array) => {
    if (!isTauri()) throw new Error("This action is available in the desktop app");
    return invoke<string>("save_pasted_image", bytes);
  },
  quickEntrySubmit: (text: string, newChat: boolean) =>
    call<void>("quick_entry_submit", { text, newChat }),
  quickEntryDismiss: () => call<void>("quick_entry_dismiss"),
};
