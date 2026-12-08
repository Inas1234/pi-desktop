import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { desktop } from "@/lib/bridge";
import type { BrowserSnapshot } from "@/lib/types";
import {
  BROWSER_MIN_WIDTH,
  browserStore,
  clampBrowserWidth,
  initialBrowserState,
  reduceBrowserEvent,
  resetBrowserStoreForTests,
} from "@/stores/browser-store";

const snapshot: BrowserSnapshot = {
  tabs: [
    { id: "tab-1", url: "https://example.com/", title: "Example", loading: false },
    { id: "tab-2", url: "http://localhost:5173/", title: "", loading: true },
  ],
  activeTabId: "tab-2",
};

describe("browser event reducer", () => {
  it("mirrors Rust tab snapshots without touching pane visibility", () => {
    const next = reduceBrowserEvent(initialBrowserState, { type: "state", snapshot });
    expect(next.tabs).toHaveLength(2);
    expect(next.activeTabId).toBe("tab-2");
    expect(next.open).toBe(false);
    expect(initialBrowserState.tabs).toHaveLength(0);
  });

  it("falls back to the first tab when the active id is unknown", () => {
    const next = reduceBrowserEvent(initialBrowserState, {
      type: "state",
      snapshot: { tabs: snapshot.tabs, activeTabId: "gone" },
    });
    expect(next.activeTabId).toBe("tab-1");
  });

  it("reveals the pane while the agent drives it and clears the indicator after", () => {
    const active = reduceBrowserEvent(initialBrowserState, {
      type: "agent",
      active: true,
      action: "navigate",
      detail: "https://example.com",
      client: "project-1",
    });
    expect(active.open).toBe(true);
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
    expect(done.open).toBe(true);
  });

  it("records notices", () => {
    const next = reduceBrowserEvent(initialBrowserState, {
      type: "notice",
      message: "Downloads are disabled",
    });
    expect(next.notice).toBe("Downloads are disabled");
  });
});

describe("browser pane width", () => {
  it("keeps room for the conversation", () => {
    expect(clampBrowserWidth(100, 1200)).toBe(BROWSER_MIN_WIDTH);
    expect(clampBrowserWidth(2000, 1200)).toBe(820);
    expect(clampBrowserWidth(Number.NaN, 1200)).toBe(520);
    expect(clampBrowserWidth(600, 500)).toBe(BROWSER_MIN_WIDTH);
  });
});

describe("browser store actions", () => {
  beforeEach(() => resetBrowserStoreForTests());
  afterEach(() => vi.restoreAllMocks());

  it("opens links in the active tab and applies the returned snapshot", async () => {
    const command = vi.spyOn(desktop, "browserCommand").mockResolvedValue(snapshot);
    await browserStore.openUrl("https://example.com");
    expect(command).toHaveBeenCalledWith({
      type: "navigate",
      url: "https://example.com",
      tabId: null,
    });
    expect(browserStore.getState().open).toBe(true);
    expect(browserStore.getState().tabs).toHaveLength(2);
  });

  it("destroys every webview when the pane closes", async () => {
    const command = vi
      .spyOn(desktop, "browserCommand")
      .mockResolvedValue({ tabs: [], activeTabId: null });
    browserStore.openPane();
    await browserStore.closePane();
    expect(command).toHaveBeenCalledWith({ type: "close_all" });
    expect(browserStore.getState().open).toBe(false);
    expect(browserStore.getState().tabs).toHaveLength(0);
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
