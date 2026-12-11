import { useSyncExternalStore } from "react";

import { desktop } from "@/lib/bridge";
import type { ProjectFile } from "@/lib/types";
import { appStore } from "@/stores/app-store";
import { dockStore } from "@/stores/dock-store";

/**
 * Files open in the dock's Files tab. Rust reads and writes them (validated, bounded); this
 * store only remembers which are open, the active file's text, and unsaved drafts. A clean
 * file that is not showing keeps its metadata only and is read again when shown, so the
 * WebView holds at most one clean file's text plus the drafts (capped at 4 MB).
 */

export const MAX_OPEN_FILES = 8;
export const MAX_DRAFT_BYTES = 4 * 1024 * 1024;
const CHANGED_ON_DISK = "FILE_CHANGED_ON_DISK:";

export interface OpenFile {
  path: string;
  file: ProjectFile | null;
  /** Unsaved text; null while the file matches the disk. */
  draft: string | null;
  dirty: boolean;
  /** Pi (or anything else) changed the file on disk while it had unsaved edits. */
  conflict: boolean;
  /** Line to reveal, 1-based. */
  line: number | null;
  /** Bumped on every open request so revealing the same line again still scrolls. */
  reveal: number;
}

export interface FilesState {
  projectId: string | null;
  files: OpenFile[];
  active: string | null;
  editing: boolean;
  quickOpen: boolean;
}

function initialState(): FilesState {
  return { projectId: null, files: [], active: null, editing: false, quickOpen: false };
}

let state = initialState();
let revealCounter = 0;
const listeners = new Set<() => void>();

let reportedUnsaved = false;
/** Per-file count of saves started and finished; a refresh read that overlaps one is stale. */
const writes = new Map<string, number>();

/** Rust asks before the window closes while any file has unsaved edits. */
function reportUnsaved() {
  const unsaved = state.files.some((file) => file.dirty);
  if (unsaved === reportedUnsaved) return;
  reportedUnsaved = unsaved;
  desktop.setUnsavedEdits(unsaved).catch(() => undefined);
}

function publish(next: FilesState) {
  state = next;
  reportUnsaved();
  for (const listener of listeners) listener();
}

function patch(partial: Partial<FilesState>) {
  publish({ ...state, ...partial });
}

const key = (path: string) => path.toLowerCase();

function errorText(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  return typeof cause === "string" ? cause : "Something went wrong";
}

function updateFile(path: string, update: (file: OpenFile) => OpenFile) {
  publish({
    ...state,
    files: state.files.map((file) => (file.path === path ? update(file) : file)),
  });
}

/** Text of an open file that is not showing is dropped unless it has unsaved edits. */
function shelve(file: OpenFile): OpenFile {
  if (file.dirty || !file.file || file.file.content === null) return file;
  return { ...file, file: { ...file.file, content: null } };
}

function draftBytes(files: OpenFile[], except?: string): number {
  return files.reduce(
    (total, file) => (file.path === except || !file.draft ? total : total + file.draft.length),
    0,
  );
}

function activeFile(): OpenFile | undefined {
  return state.files.find((file) => file.path === state.active);
}

async function read(projectId: string, path: string): Promise<ProjectFile | null> {
  try {
    return await desktop.readProjectFile(projectId, path);
  } catch (cause) {
    appStore.showError(errorText(cause));
    return null;
  }
}

export const filesStore = {
  getState: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  hasDirty: () => state.files.some((file) => file.dirty),

  /** Opens (or re-reveals) a project file in the Files tab. Paths may be absolute or carry a
   * `:line`; Rust normalises them and refuses anything outside the project. */
  async openFile(projectId: string, path: string, line?: number | null) {
    if (state.projectId && state.projectId !== projectId) {
      if (this.hasDirty()) {
        appStore.showError("Save or discard the unsaved edits in the other project's files first.");
        return;
      }
      publish({ ...initialState(), quickOpen: state.quickOpen });
    }
    const file = await read(projectId, path);
    if (!file) return;
    revealCounter += 1;
    const existing = state.files.find((entry) => key(entry.path) === key(file.path));
    let files = state.files.map((entry) => (entry.path === state.active ? shelve(entry) : entry));
    if (existing) {
      files = files.map((entry) =>
        entry === existing || key(entry.path) === key(file.path)
          ? {
              ...entry,
              // Unsaved edits keep their baseline, so a change on disk still shows as a conflict.
              file: entry.dirty ? entry.file : file,
              line: line ?? null,
              reveal: revealCounter,
            }
          : entry,
      );
    } else {
      if (files.length >= MAX_OPEN_FILES) {
        const evict = files.find((entry) => !entry.dirty);
        if (!evict) {
          appStore.showError("Close a file with unsaved edits before opening another.");
          return;
        }
        files = files.filter((entry) => entry !== evict);
      }
      files = [
        ...files,
        {
          path: file.path,
          file,
          draft: null,
          dirty: false,
          conflict: false,
          line: line ?? null,
          reveal: revealCounter,
        },
      ];
    }
    const activePath = existing?.path ?? file.path;
    publish({
      ...state,
      projectId,
      files,
      active: activePath,
      editing: activePath === state.active ? state.editing : false,
      quickOpen: false,
    });
    dockStore.show("files");
  },

  /** Shows another open file, reading its text again when it was shelved. */
  async setActive(path: string) {
    const target = state.files.find((file) => file.path === path);
    if (!target || !state.projectId || path === state.active) return;
    publish({
      ...state,
      files: state.files.map((file) => (file.path === state.active ? shelve(file) : file)),
      active: path,
      editing: false,
    });
    if (target.file?.content === null && !target.dirty && target.file.kind === "text") {
      const fresh = await read(state.projectId, path);
      if (fresh) updateFile(path, (file) => ({ ...file, file: fresh }));
    }
  },

  setDraft(text: string) {
    const current = activeFile();
    if (!current?.file) return;
    const original = current.file.content ?? "";
    const dirty = text !== original;
    if (dirty && draftBytes(state.files, current.path) + text.length > MAX_DRAFT_BYTES) {
      appStore.showError("Save or discard edits in other files first; unsaved edits are capped.");
      return;
    }
    updateFile(current.path, (file) => ({ ...file, draft: dirty ? text : null, dirty }));
  },

  async save(force = false) {
    const current = activeFile();
    const projectId = state.projectId;
    if (!current?.file || !projectId || current.draft === null) return;
    const content = current.draft;
    const writeKey = key(current.path);
    writes.set(writeKey, (writes.get(writeKey) ?? 0) + 1);
    try {
      const saved = await desktop.writeProjectFile(
        projectId,
        current.path,
        content,
        current.file.modifiedMs,
      );
      updateFile(current.path, (file) => ({
        ...file,
        file: file.file
          ? { ...file.file, content, modifiedMs: saved.modifiedMs, bytes: saved.bytes }
          : file.file,
        // Typing during the save keeps the newer text as the draft.
        draft: file.draft === content ? null : file.draft,
        dirty: file.draft !== content && file.draft !== null,
        conflict: false,
      }));
    } catch (cause) {
      const message = errorText(cause);
      if (message.startsWith(CHANGED_ON_DISK) && !force) {
        updateFile(current.path, (file) => ({ ...file, conflict: true }));
      } else {
        appStore.showError(message.replace(CHANGED_ON_DISK, "").trim());
      }
    } finally {
      writes.set(writeKey, (writes.get(writeKey) ?? 0) + 1);
    }
  },

  /** Discards unsaved edits and shows the file as it is on disk. */
  async reload() {
    const current = activeFile();
    if (!current || !state.projectId) return;
    const fresh = await read(state.projectId, current.path);
    if (!fresh) return;
    updateFile(current.path, (file) => ({
      ...file,
      file: fresh,
      draft: null,
      dirty: false,
      conflict: false,
    }));
  },

  /** Saves the draft over whatever is on disk now. */
  async overwrite() {
    const current = activeFile();
    if (!current || !state.projectId) return;
    const fresh = await read(state.projectId, current.path);
    if (!fresh) return;
    updateFile(current.path, (file) => ({
      ...file,
      file: file.file ? { ...file.file, modifiedMs: fresh.modifiedMs } : fresh,
    }));
    await this.save(true);
  },

  close(path: string) {
    const index = state.files.findIndex((file) => file.path === path);
    if (index < 0) return;
    const files = state.files.filter((file) => file.path !== path);
    let active = state.active;
    if (active === path) active = (files[index] ?? files[index - 1])?.path ?? null;
    publish({ ...state, files, active, editing: active === state.active && state.editing });
    if (active && active !== path) {
      const shown = files.find((file) => file.path === active);
      if (shown?.file?.content === null && !shown.dirty && state.projectId) {
        const projectId = state.projectId;
        void read(projectId, active).then((fresh) => {
          if (fresh) updateFile(shown.path, (file) => ({ ...file, file: fresh }));
        });
      }
    }
  },

  setEditing(editing: boolean) {
    if (state.editing !== editing) patch({ editing });
  },

  requestQuickOpen() {
    patch({ quickOpen: true });
    dockStore.show("files");
  },

  closeQuickOpen() {
    if (state.quickOpen) patch({ quickOpen: false });
  },

  /** Re-reads the showing file when a Pi tool touched it (or on settle, with no paths given).
   * A clean file is replaced; a file with unsaved edits is flagged as conflicting. */
  async refreshIfTouched(projectId: string, touched: string[] | null) {
    const current = activeFile();
    if (!current?.file || projectId !== state.projectId) return;
    if (touched && !touched.some((path) => key(path) === key(current.path))) return;
    const writesBefore = writes.get(key(current.path)) ?? 0;
    let fresh: ProjectFile;
    try {
      fresh = await desktop.readProjectFile(projectId, current.path);
    } catch {
      return;
    }
    // A save started or finished meanwhile: the read may predate it.
    if ((writes.get(key(current.path)) ?? 0) !== writesBefore) return;
    const latest = state.files.find((file) => file.path === current.path);
    if (!latest?.file || fresh.modifiedMs === latest.file.modifiedMs) return;
    updateFile(current.path, (file) =>
      file.dirty ? { ...file, conflict: true } : { ...file, file: fresh, conflict: false },
    );
  },
};

export function useFilesStore<T>(selector: (value: FilesState) => T): T {
  return useSyncExternalStore(
    filesStore.subscribe,
    () => selector(state),
    () => selector(state),
  );
}

/** Test helper: resets module state between tests. */
export function resetFilesStoreForTests() {
  state = initialState();
  revealCounter = 0;
  reportedUnsaved = false;
  writes.clear();
}
