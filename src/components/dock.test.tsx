import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Dock } from "@/components/dock";
import { desktop } from "@/lib/bridge";
import { qolDesktop } from "@/lib/qol-bridge";
import type { ChangesReport, ProjectRecord } from "@/lib/types";
import { createRuntime } from "@/stores/app-store";
import { artifactPanel } from "@/stores/artifact-panel";
import { resetBrowserStoreForTests } from "@/stores/browser-store";
import {
  dockStore,
  handleDockShortcut,
  resetDockStoreForTests,
  useDockStore,
} from "@/stores/dock-store";

const project: ProjectRecord = {
  id: "project",
  name: "Example",
  path: "C:\\repo",
  trusted: true,
  activeSession: null,
  createdAt: "2026-01-01T00:00:00Z",
  lastOpenedAt: "2026-01-01T00:00:00Z",
};

const cleanTree: ChangesReport = {
  source: "git",
  repoRoot: "C:/repo",
  truncated: false,
  message: null,
  files: [],
};

class StubResizeObserver {
  observe() {}
  disconnect() {}
}

const runtime = createRuntime();

/** The dock as the app mounts it: only while open, next to something that holds focus. */
function Shell({ withProject = true }: { withProject?: boolean }) {
  const open = useDockStore((value) => value.open);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => void handleDockShortcut(event);
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  return (
    <>
      <textarea aria-label="Message" />
      {open && (
        <Dock
          project={withProject ? project : undefined}
          runtime={withProject ? runtime : undefined}
        />
      )}
    </>
  );
}

describe("Dock", () => {
  let command: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    localStorage.clear();
    resetDockStoreForTests();
    resetBrowserStoreForTests();
    artifactPanel.reset();
    vi.stubGlobal("ResizeObserver", StubResizeObserver);
    vi.spyOn(desktop, "listChanges").mockResolvedValue(cleanTree);
    command = vi
      .spyOn(desktop, "browserCommand")
      .mockResolvedValue({ tabs: [], activeTabId: null });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("shows one tab's content at a time", async () => {
    const user = userEvent.setup();
    dockStore.show("changes");
    render(<Shell />);

    expect(await screen.findByText("Working tree clean.")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Changes" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("textbox", { name: "Address" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Browser" }));
    expect(await screen.findByRole("textbox", { name: "Address" })).toBeInTheDocument();
    expect(screen.queryByText("Working tree clean.")).not.toBeInTheDocument();
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", "dock-tab-browser");

    await user.click(screen.getByRole("tab", { name: "Artifacts" }));
    expect(await screen.findByText("No previews yet.")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Address" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("complementary")).toHaveLength(1);
  });

  it("moves along the tab strip with arrow keys and shows a tab on Enter", async () => {
    const user = userEvent.setup();
    dockStore.toggle("changes");
    render(<Shell />);
    await screen.findByText("Working tree clean.");
    expect(screen.getByRole("tab", { name: "Changes" })).toHaveFocus();

    await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Artifacts" })).toHaveFocus();
    // Passing over Files and Browser did not mount them.
    expect(dockStore.getState().tab).toBe("changes");
    expect(command).not.toHaveBeenCalled();

    await user.keyboard("{Enter}");
    expect(dockStore.getState().tab).toBe("artifacts");
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Changes" })).toHaveFocus();
  });

  it("toggles from a shortcut, and Escape closes it and returns focus", async () => {
    const user = userEvent.setup();
    render(<Shell />);
    const composer = screen.getByRole("textbox", { name: "Message" });
    composer.focus();

    await user.keyboard("{Control>}{Shift>}G{/Shift}{/Control}");
    expect(await screen.findByText("Working tree clean.")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Changes" })).toHaveFocus();

    // Another tab's shortcut switches; the showing tab's shortcut closes.
    await user.keyboard("{Control>}{Shift>}A{/Shift}{/Control}");
    expect(screen.getByRole("tab", { name: "Artifacts" })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Control>}{Shift>}A{/Shift}{/Control}");
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
    expect(composer).toHaveFocus();

    await user.keyboard("{Control>}{Shift>}G{/Shift}{/Control}");
    await screen.findByText("Working tree clean.");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
    expect(composer).toHaveFocus();
  });

  it("leaves focus in the composer when Pi opens the dock", async () => {
    render(<Shell />);
    const composer = screen.getByRole("textbox", { name: "Message" });
    composer.focus();

    act(() => artifactPanel.show());
    expect(await screen.findByText("No previews yet.")).toBeInTheDocument();
    expect(composer).toHaveFocus();
  });

  it("tells the browser to hide its webview when another tab is showing", async () => {
    const user = userEvent.setup();
    dockStore.show("browser");
    const { container } = render(<Shell />);
    await screen.findByRole("textbox", { name: "Address" });
    // jsdom has no layout; give the page area a rectangle so the webview counts as shown.
    const viewport = container.querySelector(".browser-viewport") as HTMLElement;
    viewport.getBoundingClientRect = () => new DOMRect(700, 102, 500, 600);
    act(() => void window.dispatchEvent(new Event("resize")));
    const bounds = { x: 700, y: 102, width: 500, height: 600 };
    expect(command).toHaveBeenLastCalledWith({ type: "set_bounds", bounds, visible: true });

    await user.click(screen.getByRole("tab", { name: "Changes" }));
    expect(command).toHaveBeenLastCalledWith({ type: "set_bounds", bounds, visible: false });
    expect(command).not.toHaveBeenCalledWith({ type: "close_all" });

    await user.click(screen.getByRole("button", { name: "Close side panel" }));
    expect(command).toHaveBeenLastCalledWith({ type: "close_all" });
  });

  it("hides the webview while the dock edge is dragged", async () => {
    dockStore.show("browser");
    const { container } = render(<Shell />);
    await screen.findByRole("textbox", { name: "Address" });
    const viewport = container.querySelector(".browser-viewport") as HTMLElement;
    viewport.getBoundingClientRect = () => new DOMRect(700, 102, 500, 600);
    act(() => void window.dispatchEvent(new Event("resize")));

    act(() => dockStore.setResizing(true));
    expect(command).toHaveBeenLastCalledWith(expect.objectContaining({ visible: false }));
    act(() => dockStore.setResizing(false));
    expect(command).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true }));
  });

  it("resizes from the keyboard and remembers the width", async () => {
    const user = userEvent.setup();
    dockStore.show("artifacts");
    render(<Shell />);
    const handle = screen.getByRole("separator", { name: "Resize side panel" });
    const before = dockStore.getState().width;

    handle.focus();
    await user.keyboard("{ArrowLeft}");
    expect(dockStore.getState().width).toBe(before + 24);
    expect(handle).toHaveAttribute("aria-valuenow", String(before + 24));
    expect(localStorage.getItem("pi-desktop:dock-width")).toBe(String(before + 24));
  });

  it("toggles the Files tab with Ctrl+Shift+E", async () => {
    vi.spyOn(qolDesktop, "searchProjectFiles").mockResolvedValue([]);
    render(<Shell />);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "E", ctrlKey: true, shiftKey: true, cancelable: true }),
      );
    });
    expect(dockStore.getState()).toMatchObject({ open: true, tab: "files" });
    expect(
      await screen.findByRole("combobox", { name: "Find a file by name" }),
    ).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "E", ctrlKey: true, shiftKey: true, cancelable: true }),
      );
    });
    expect(dockStore.getState().open).toBe(false);
  });

  it("keeps the browser usable and explains the other tabs when no project is open", async () => {
    const user = userEvent.setup();
    dockStore.show("changes");
    render(<Shell withProject={false} />);

    expect(screen.getByText(/Open a project to see the files Pi changes/)).toBeInTheDocument();
    expect(desktop.listChanges).not.toHaveBeenCalled();

    await user.click(screen.getByRole("tab", { name: "Browser" }));
    expect(await screen.findByRole("textbox", { name: "Address" })).toBeInTheDocument();
  });
});
