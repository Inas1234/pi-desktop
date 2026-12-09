import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { desktop } from "@/lib/bridge";
import type { BrowserEvent, BrowserSnapshot } from "@/lib/types";
import {
  browserStore,
  initialBrowserState,
  reduceBrowserEvent,
  resetBrowserStoreForTests,
} from "@/stores/browser-store";
import { dockStore, resetDockStoreForTests } from "@/stores/dock-store";

const snapshot: BrowserSnapshot = {
  tabs: [
    { id: "tab-1", url: "https://example.com/", title: "Example", loading: false },
    { id: "tab-2", url: "http://localhost:5173/", title: "", loading: true },
  ],
  activeTabId: "tab-2",
};

describe("browser event reducer", () => {
  it("mirrors Rust tab snapshots", () => {
    const next = reduceBrowserEvent(initialBrowserState, { type: "state", snapshot });
    expect(next.tabs).toHaveLength(2);
    expect(next.activeTabId).toBe("tab-2");
    expect(initialBrowserState.tabs).toHaveLength(0);
  });

  it("falls back to the first tab when the active id is unknown", () => {
    const next = reduceBrowserEvent(initialBrowserState, {
      type: "state",
      snapshot: { tabs: snapshot.tabs, activeTabId: "gone" },
    });
    expect(next.activeTabId).toBe("tab-1");
  });

  it("records what the agent is doing and clears the indicator after", () => {
    const active = reduceBrowserEvent(initialBrowserState, {
      type: "agent",
      active: true,
      action: "navigate",
      detail: "https://example.com",
      client: "project-1",
    });
    expect(active.agent).toEqual({
      action: "navigate",
      detail: "https://example.com",
      client: "project-1",
    });

    const done = reduceBrowserEvent(active, {
      type: "agent",
      active: false,
      action: "navigate",
      detail: null,
      client: "project-1",
    });
    expect(done.agent).toBeNull();
  });

  it("records notices", () => {
    const next = reduceBrowserEvent(initialBrowserState, {
      type: "notice",
      message: "Downloads are disabled",
    });
    expect(next.notice).toBe("Downloads are disabled");
  });
});

describe("browser store actions", () => {
  beforeEach(() => {
    resetDockStoreForTests();
    resetBrowserStoreForTests();
  });
  afterEach(() => vi.restoreAllMocks());

  it("opens links in the active tab and applies the returned snapshot", async () => {
    const command = vi.spyOn(desktop, "browserCommand").mockResolvedValue(snapshot);
    await browserStore.openUrl("https://example.com");
    expect(command).toHaveBeenCalledWith({
      type: "navigate",
      url: "https://example.com",
      tabId: null,
    });
    expect(dockStore.getState()).toMatchObject({ open: true, tab: "browser" });
    expect(browserStore.getState().tabs).toHaveLength(2);
  });

  it("destroys every webview when the dock closes, whichever tab was showing", async () => {
    const command = vi
      .spyOn(desktop, "browserCommand")
      .mockResolvedValue({ tabs: [], activeTabId: null });
    dockStore.show("browser");
    dockStore.show("changes");
    await browserStore.closePane();
    expect(command).toHaveBeenCalledWith({ type: "close_all" });
    expect(dockStore.getState().open).toBe(false);
    expect(browserStore.getState().tabs).toHaveLength(0);
  });

  it("hides the webview when another dock tab takes over and leaves the tabs alive", async () => {
    const command = vi.spyOn(desktop, "browserCommand").mockResolvedValue(snapshot);
    dockStore.show("browser");
    const bounds = { x: 600, y: 72, width: 520, height: 700 };
    await browserStore.setBounds(bounds, true);

    dockStore.show("artifacts");
    expect(command).toHaveBeenLastCalledWith({ type: "set_bounds", bounds, visible: false });
    expect(command).not.toHaveBeenCalledWith({ type: "close_all" });

    // Already hidden: switching between the other two tabs sends nothing more.
    dockStore.show("changes");
    expect(command).toHaveBeenCalledTimes(2);
  });

  it("brings the browser tab to the front when the agent acts", async () => {
    vi.spyOn(desktop, "browserCommand").mockResolvedValue({ tabs: [], activeTabId: null });
    let emit: ((event: BrowserEvent) => void) | undefined;
    vi.spyOn(desktop, "browserSubscribe").mockImplementation(async (handler) => {
      emit = handler;
      return { tabs: [], activeTabId: null };
    });
    await browserStore.connect();
    dockStore.show("changes");

    emit?.({ type: "agent", active: true, action: "click", detail: null, client: null });
    expect(dockStore.getState()).toMatchObject({ open: true, tab: "browser" });

    dockStore.show("changes");
    emit?.({ type: "agent", active: false, action: "click", detail: null, client: null });
    expect(dockStore.getState().tab).toBe("changes");
  });

  it("skips unchanged bounds updates", async () => {
    const command = vi
      .spyOn(desktop, "browserCommand")
      .mockResolvedValue({ tabs: [], activeTabId: null });
    const bounds = { x: 600.2, y: 72, width: 520, height: 700 };
    await browserStore.setBounds(bounds, true);
    await browserStore.setBounds({ ...bounds, x: 600.4 }, true);
    await browserStore.setBounds(bounds, false);
    expect(command).toHaveBeenCalledTimes(2);
    expect(command).toHaveBeenLastCalledWith({
      type: "set_bounds",
      bounds: { x: 600, y: 72, width: 520, height: 700 },
      visible: false,
    });
  });

  it("surfaces command errors without dropping tabs", async () => {
    vi.spyOn(desktop, "browserCommand").mockRejectedValue(
      new Error("Only http and https pages can be opened"),
    );
    await browserStore.navigate("file:///C:/secret.txt");
    expect(browserStore.getState().error).toBe("Only http and https pages can be opened");
    browserStore.dismissNotice();
    expect(browserStore.getState().error).toBeNull();
  });

  it("ignores empty addresses", async () => {
    const command = vi.spyOn(desktop, "browserCommand");
    await browserStore.navigate("   ");
    expect(command).not.toHaveBeenCalled();
  });
});
