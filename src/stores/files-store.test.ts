import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectFile } from "@/lib/types";

const mocks = vi.hoisted(() => ({
  readProjectFile: vi.fn(),
  writeProjectFile: vi.fn(),
  setUnsavedEdits: vi.fn(),
  showError: vi.fn(),
}));

vi.mock("@/lib/bridge", () => ({
  desktop: {
    readProjectFile: mocks.readProjectFile,
    writeProjectFile: mocks.writeProjectFile,
    setUnsavedEdits: mocks.setUnsavedEdits,
  },
}));
vi.mock("@/stores/app-store", () => ({ appStore: { showError: mocks.showError } }));

import { dockStore, resetDockStoreForTests } from "@/stores/dock-store";
import { filesStore, MAX_OPEN_FILES, resetFilesStoreForTests } from "@/stores/files-store";

let disk: Record<string, ProjectFile> = {};

function text(path: string, content: string, modifiedMs = 1): ProjectFile {
  return {
    path,
    kind: "text",
    content,
    lineEnding: "lf",
    bom: false,
    bytes: content.length,
    modifiedMs,
    tooLarge: false,
  };
}

function active() {
  const state = filesStore.getState();
  return state.files.find((file) => file.path === state.active);
}

beforeEach(() => {
  resetFilesStoreForTests();
  resetDockStoreForTests();
  mocks.readProjectFile.mockReset();
  mocks.writeProjectFile.mockReset();
  mocks.showError.mockReset();
  mocks.setUnsavedEdits.mockReset();
  mocks.setUnsavedEdits.mockResolvedValue(undefined);
  disk = {};
  // Rust normalises the path; the fake lower-cases nothing but strips a leading "./".
  mocks.readProjectFile.mockImplementation(async (_project: string, path: string) => {
    const key = path.replace(/^\.\//, "").toLowerCase();
    const file = Object.values(disk).find((entry) => entry.path.toLowerCase() === key);
    if (!file) throw new Error(`${path} was not found in this project`);
    return { ...file };
  });
});

describe("files store", () => {
  it("opens a file and makes it active", async () => {
    disk.a = text("src/a.ts", "one\ntwo\n");
    await filesStore.openFile("p1", "./src/a.ts", 2);
    expect(active()).toMatchObject({ path: "src/a.ts", line: 2, dirty: false });
    expect(active()?.file?.content).toBe("one\ntwo\n");
    expect(dockStore.getState()).toMatchObject({ open: true, tab: "files" });
  });

  it("dedupes paths case-insensitively", async () => {
    disk.a = text("src/A.ts", "x");
    await filesStore.openFile("p1", "src/A.ts");
    await filesStore.openFile("p1", "SRC/a.ts", 5);
    expect(filesStore.getState().files).toHaveLength(1);
    expect(active()?.line).toBe(5);
  });

  it("reports a missing file without opening a tab", async () => {
    await filesStore.openFile("p1", "nope.ts");
    expect(filesStore.getState().files).toHaveLength(0);
    expect(mocks.showError).toHaveBeenCalledWith(expect.stringContaining("nope.ts"));
  });

  it("evicts the oldest clean file past the limit", async () => {
    for (let index = 0; index <= MAX_OPEN_FILES; index += 1) {
      disk[`f${index}`] = text(`f${index}.ts`, String(index));
      await filesStore.openFile("p1", `f${index}.ts`);
    }
    const paths = filesStore.getState().files.map((file) => file.path);
    expect(paths).toHaveLength(MAX_OPEN_FILES);
    expect(paths).not.toContain("f0.ts");
    expect(filesStore.getState().active).toBe(`f${MAX_OPEN_FILES}.ts`);
  });

  it("refuses another file when every open file is dirty", async () => {
    for (let index = 0; index < MAX_OPEN_FILES; index += 1) {
      disk[`f${index}`] = text(`f${index}.ts`, String(index));
      await filesStore.openFile("p1", `f${index}.ts`);
      filesStore.setDraft(`edited ${index}`);
    }
    disk.extra = text("extra.ts", "x");
    await filesStore.openFile("p1", "extra.ts");
    expect(filesStore.getState().files).toHaveLength(MAX_OPEN_FILES);
    expect(mocks.showError).toHaveBeenCalledWith(expect.stringContaining("unsaved"));
  });

  it("drops the content of clean inactive files and rereads them when shown", async () => {
    disk.a = text("a.ts", "aaa");
    disk.b = text("b.ts", "bbb");
    await filesStore.openFile("p1", "a.ts");
    await filesStore.openFile("p1", "b.ts");
    const inactive = filesStore.getState().files.find((file) => file.path === "a.ts");
    expect(inactive?.file?.content).toBeNull();
    await filesStore.setActive("a.ts");
    expect(active()?.file?.content).toBe("aaa");
  });

  it("keeps the draft of a dirty inactive file", async () => {
    disk.a = text("a.ts", "aaa");
    disk.b = text("b.ts", "bbb");
    await filesStore.openFile("p1", "a.ts");
    filesStore.setDraft("changed");
    await filesStore.openFile("p1", "b.ts");
    const inactive = filesStore.getState().files.find((file) => file.path === "a.ts");
    expect(inactive).toMatchObject({ dirty: true, draft: "changed" });
    expect(filesStore.hasDirty()).toBe(true);
  });

  it("marks conflict when Pi changes a dirty file", async () => {
    disk.a = text("a.ts", "old", 1);
    await filesStore.openFile("p1", "a.ts");
    filesStore.setDraft("mine");
    disk.a = text("a.ts", "pi wrote this", 2);
    await filesStore.refreshIfTouched("p1", ["a.ts"]);
    expect(active()).toMatchObject({ conflict: true, dirty: true, draft: "mine" });
  });

  it("reloads a clean file silently when Pi changes it", async () => {
    disk.a = text("a.ts", "old", 1);
    await filesStore.openFile("p1", "a.ts");
    disk.a = text("a.ts", "new", 2);
    await filesStore.refreshIfTouched("p1", ["A.ts"]);
    expect(active()).toMatchObject({ conflict: false, dirty: false });
    expect(active()?.file?.content).toBe("new");
  });

  it("ignores touches to other files and other projects", async () => {
    disk.a = text("a.ts", "old", 1);
    await filesStore.openFile("p1", "a.ts");
    mocks.readProjectFile.mockClear();
    await filesStore.refreshIfTouched("p1", ["b.ts"]);
    await filesStore.refreshIfTouched("p2", ["a.ts"]);
    expect(mocks.readProjectFile).not.toHaveBeenCalled();
  });

  it("save sends expectedModifiedMs and clears dirty", async () => {
    disk.a = text("a.ts", "old", 7);
    await filesStore.openFile("p1", "a.ts");
    filesStore.setDraft("new");
    mocks.writeProjectFile.mockResolvedValue({ modifiedMs: 9, bytes: 3 });
    await filesStore.save();
    expect(mocks.writeProjectFile).toHaveBeenCalledWith("p1", "a.ts", "new", 7);
    expect(active()).toMatchObject({ dirty: false, draft: null });
    expect(active()?.file).toMatchObject({ content: "new", modifiedMs: 9 });
  });

  it("save maps FILE_CHANGED_ON_DISK to conflict", async () => {
    disk.a = text("a.ts", "old", 7);
    await filesStore.openFile("p1", "a.ts");
    filesStore.setDraft("new");
    mocks.writeProjectFile.mockRejectedValue("FILE_CHANGED_ON_DISK: a.ts changed on disk");
    await filesStore.save();
    expect(active()).toMatchObject({ conflict: true, dirty: true, draft: "new" });
    expect(mocks.showError).not.toHaveBeenCalled();
  });

  it("overwrite saves the draft over the newer file", async () => {
    disk.a = text("a.ts", "old", 1);
    await filesStore.openFile("p1", "a.ts");
    filesStore.setDraft("mine");
    disk.a = text("a.ts", "theirs", 5);
    await filesStore.refreshIfTouched("p1", ["a.ts"]);
    mocks.writeProjectFile.mockResolvedValue({ modifiedMs: 6, bytes: 4 });
    await filesStore.overwrite();
    expect(mocks.writeProjectFile).toHaveBeenCalledWith("p1", "a.ts", "mine", 5);
    expect(active()).toMatchObject({ conflict: false, dirty: false });
  });

  it("reload discards the draft", async () => {
    disk.a = text("a.ts", "old", 1);
    await filesStore.openFile("p1", "a.ts");
    filesStore.setDraft("mine");
    disk.a = text("a.ts", "theirs", 5);
    await filesStore.reload();
    expect(active()).toMatchObject({ dirty: false, draft: null, conflict: false });
    expect(active()?.file?.content).toBe("theirs");
  });

  it("closing the active file activates a neighbour", async () => {
    disk.a = text("a.ts", "a");
    disk.b = text("b.ts", "b");
    await filesStore.openFile("p1", "a.ts");
    await filesStore.openFile("p1", "b.ts");
    filesStore.close("b.ts");
    expect(filesStore.getState().active).toBe("a.ts");
  });

  it("keeps another project's unsaved edits instead of switching projects", async () => {
    disk.a = text("a.ts", "a");
    await filesStore.openFile("p1", "a.ts");
    filesStore.setDraft("edit");
    await filesStore.openFile("p2", "a.ts");
    expect(filesStore.getState().projectId).toBe("p1");
    expect(mocks.showError).toHaveBeenCalledWith(expect.stringContaining("unsaved"));
  });

  it("tells Rust when unsaved edits appear and go away, so closing the window can ask", async () => {
    disk.a = text("a.ts", "a");
    await filesStore.openFile("p1", "a.ts");
    expect(mocks.setUnsavedEdits).not.toHaveBeenCalled();
    filesStore.setDraft("edit");
    filesStore.setDraft("edit more");
    expect(mocks.setUnsavedEdits.mock.calls).toEqual([[true]]);
    filesStore.setDraft("a");
    expect(mocks.setUnsavedEdits.mock.calls).toEqual([[true], [false]]);
  });

  it("a settle refresh that overlaps a save does not bring back the old text", async () => {
    disk.a = text("a.ts", "old", 1);
    await filesStore.openFile("p1", "a.ts");
    filesStore.setDraft("new");
    let landWrite: (value: { modifiedMs: number; bytes: number }) => void = () => {};
    mocks.writeProjectFile.mockReturnValue(new Promise((resolve) => (landWrite = resolve)));
    let landRead: (file: ProjectFile) => void = () => {};
    mocks.readProjectFile.mockReturnValueOnce(new Promise((resolve) => (landRead = resolve)));
    const saving = filesStore.save();
    const refreshing = filesStore.refreshIfTouched("p1", null);
    landWrite({ modifiedMs: 2, bytes: 3 });
    await saving;
    landRead(text("a.ts", "old", 1));
    await refreshing;
    expect(active()?.file).toMatchObject({ content: "new", modifiedMs: 2 });
    expect(active()).toMatchObject({ dirty: false, conflict: false });
  });
});
