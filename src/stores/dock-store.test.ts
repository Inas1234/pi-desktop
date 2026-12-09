import { beforeEach, describe, expect, it } from "vitest";

import {
  clampDockWidth,
  DOCK_MIN_WIDTH,
  dockStore,
  handleDockShortcut,
  resetDockStoreForTests,
} from "@/stores/dock-store";

function press(key: string, init: KeyboardEventInit = { ctrlKey: true, shiftKey: true }) {
  const event = new KeyboardEvent("keydown", { key, cancelable: true, ...init });
  return { handled: handleDockShortcut(event), event };
}

describe("dock store", () => {
  beforeEach(() => {
    localStorage.clear();
    resetDockStoreForTests();
  });

  it("opens on a tab, switches tabs, and closes from the tab that is showing", () => {
    dockStore.toggle("changes");
    expect(dockStore.getState()).toMatchObject({ open: true, tab: "changes" });

    dockStore.toggle("artifacts");
    expect(dockStore.getState()).toMatchObject({ open: true, tab: "artifacts" });

    dockStore.toggle("artifacts");
    expect(dockStore.getState().open).toBe(false);
  });

  it("asks for focus only when the user opened it", () => {
    dockStore.show("browser");
    expect(dockStore.takeFocusRequest()).toBe(false);

    dockStore.toggle("changes");
    expect(dockStore.takeFocusRequest()).toBe(true);
    expect(dockStore.takeFocusRequest()).toBe(false);
  });

  it("maps Ctrl+Shift+G, B and A to their tabs and ignores other keys", () => {
    const opened = press("G");
    expect(opened.handled).toBe(true);
    expect(opened.event.defaultPrevented).toBe(true);
    expect(dockStore.getState()).toMatchObject({ open: true, tab: "changes" });

    press("B");
    expect(dockStore.getState()).toMatchObject({ open: true, tab: "browser" });
    press("A");
    expect(dockStore.getState()).toMatchObject({ open: true, tab: "artifacts" });
    press("A");
    expect(dockStore.getState().open).toBe(false);

    expect(press("b", { ctrlKey: true }).handled).toBe(false);
    expect(press("F").handled).toBe(false);
    expect(dockStore.getState().open).toBe(false);
  });

  it("keeps room for the conversation when resized", () => {
    expect(clampDockWidth(100, 1200)).toBe(DOCK_MIN_WIDTH);
    expect(clampDockWidth(2000, 1200)).toBe(820);
    expect(clampDockWidth(Number.NaN, 1200)).toBe(504);
    expect(clampDockWidth(600, 500)).toBe(DOCK_MIN_WIDTH);
  });

  it("shares one width across tabs and restores it on the next launch", () => {
    dockStore.setWidth(640, 1600);
    dockStore.show("browser");
    dockStore.show("changes");
    expect(dockStore.getState().width).toBe(640);

    dockStore.persistWidth();
    resetDockStoreForTests();
    expect(dockStore.getState().width).toBe(clampDockWidth(640, window.innerWidth));
  });
});
