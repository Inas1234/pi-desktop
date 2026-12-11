import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FilesPanel } from "@/components/files-panel";
import { desktop } from "@/lib/bridge";
import { qolDesktop } from "@/lib/qol-bridge";
import type { ProjectFile, ProjectRecord } from "@/lib/types";
import { createRuntime } from "@/stores/app-store";
import { resetDockStoreForTests } from "@/stores/dock-store";
import { filesStore, resetFilesStoreForTests } from "@/stores/files-store";

const project: ProjectRecord = {
  id: "project",
  name: "Example",
  path: "C:\\repo",
  trusted: true,
  activeSession: null,
  createdAt: "2026-01-01T00:00:00Z",
  lastOpenedAt: "2026-01-01T00:00:00Z",
};

const runtime = createRuntime();

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function file(content: string, modifiedMs = 1): ProjectFile {
  return {
    path: "src/a.ts",
    kind: "text",
    content,
    lineEnding: "lf",
    bom: false,
    bytes: content.length,
    modifiedMs,
    tooLarge: false,
  };
}

let onDisk = file("const a = 1;\nconst b = 2;\nconst c = 3;\n");

beforeEach(async () => {
  resetFilesStoreForTests();
  resetDockStoreForTests();
  vi.stubGlobal("ResizeObserver", StubResizeObserver);
  onDisk = file("const a = 1;\nconst b = 2;\nconst c = 3;\n");
  vi.spyOn(desktop, "readProjectFile").mockImplementation(async () => ({ ...onDisk }));
  vi.spyOn(desktop, "writeProjectFile").mockResolvedValue({ modifiedMs: 2, bytes: 10 });
  vi.spyOn(qolDesktop, "searchProjectFiles").mockResolvedValue([
    { path: "src/a.ts", isDir: false },
  ]);
  await filesStore.openFile("project", "src/a.ts", 2);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("FilesPanel", () => {
  it("shows the open file with its name in the strip", async () => {
    render(<FilesPanel project={project} runtime={runtime} />);
    expect(screen.getByRole("tab", { name: "a.ts" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("region", { name: "File contents" })).toBeInTheDocument();
  });

  it("edits, saves with Ctrl+S, and leaves edit mode on Escape without bubbling", async () => {
    const user = userEvent.setup();
    const outer = vi.fn();
    render(
      // biome-ignore lint/a11y/noStaticElementInteractions: test listener for bubbling Escape
      <div onKeyDown={(event) => event.key === "Escape" && !event.defaultPrevented && outer()}>
        <FilesPanel project={project} runtime={runtime} />
      </div>,
    );
    await user.click(screen.getByRole("button", { name: /Edit/ }));
    const editor = screen.getByRole("textbox", { name: "Edit file" });
    expect(editor).toHaveFocus();
    await user.type(editor, "x");
    expect(filesStore.getState().files[0].dirty).toBe(true);
    expect(screen.getByRole("img", { name: "unsaved edits" })).toBeInTheDocument();

    await user.keyboard("{Control>}s{/Control}");
    expect(desktop.writeProjectFile).toHaveBeenCalledWith(
      "project",
      "src/a.ts",
      `${onDisk.content}x`,
      1,
    );

    await user.keyboard("{Escape}");
    expect(filesStore.getState().editing).toBe(false);
    expect(outer).not.toHaveBeenCalled();
    // Focus lands back on the file so a second Esc reaches the dock.
    expect(screen.getByRole("region", { name: "File contents" })).toHaveFocus();
  });

  it("shows a file with mixed line endings without offering to edit it", async () => {
    const user = userEvent.setup();
    onDisk = { ...file("a\nb\n"), path: "src/m.txt", lineEnding: "mixed" };
    await filesStore.openFile("project", "src/m.txt");
    render(<FilesPanel project={project} runtime={runtime} />);
    expect(screen.queryByRole("button", { name: /Edit/ })).not.toBeInTheDocument();
    expect(screen.getByText(/mixed line endings/)).toBeInTheDocument();
    await user.dblClick(screen.getByRole("region", { name: "File contents" }));
    expect(filesStore.getState().editing).toBe(false);
  });

  it("offers Reload and Overwrite when Pi changed a file with unsaved edits", async () => {
    const user = userEvent.setup();
    render(<FilesPanel project={project} runtime={runtime} />);
    act(() => filesStore.setDraft("mine"));
    onDisk = file("theirs", 5);
    await act(() => filesStore.refreshIfTouched("project", ["src/a.ts"]));
    expect(screen.getByRole("alert")).toHaveTextContent("Pi changed this file on disk.");

    await user.click(screen.getByRole("button", { name: "Reload" }));
    expect(filesStore.getState().files[0]).toMatchObject({ dirty: false, conflict: false });
  });

  it("asks before closing a file with unsaved edits", async () => {
    const user = userEvent.setup();
    render(<FilesPanel project={project} runtime={runtime} />);
    act(() => filesStore.setDraft("mine"));
    await user.click(screen.getByRole("button", { name: "Close a.ts" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Save changes to a.ts?");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(filesStore.getState().files).toHaveLength(0);
  });

  it("opens a file from quick open with the keyboard", async () => {
    const user = userEvent.setup();
    filesStore.close("src/a.ts");
    render(<FilesPanel project={project} runtime={runtime} />);
    const input = screen.getByRole("combobox", { name: "Find a file by name" });
    expect(input).toHaveFocus();
    await user.type(input, "a.ts");
    await screen.findByRole("option", { name: /a\.ts/ });
    await user.keyboard("{Enter}");
    await vi.waitFor(() => expect(filesStore.getState().active).toBe("src/a.ts"));
  });

  it("scrolls the active file's tab into view in a crowded strip", async () => {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
      scrolled.push(this);
    };
    render(<FilesPanel project={project} runtime={runtime} />);
    onDisk = { ...file("x"), path: "src/b.ts" };
    await act(() => filesStore.openFile("project", "src/b.ts"));
    expect(scrolled.at(-1)).toBe(screen.getByRole("tab", { name: "b.ts" }));
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  });
});
