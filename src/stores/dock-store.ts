import { useSyncExternalStore } from "react";

/**
 * The right-side dock: one surface, one width, one visible tab. The tabs' own data lives in
 * their stores (Rust-owned changes, browser tabs, transcript-derived artifacts); this store
 * only decides which of them is on screen. It imports nothing so every other store can use it.
 */

export type DockTab = "changes" | "files" | "browser" | "artifacts";

export const DOCK_TABS: readonly DockTab[] = ["changes", "files", "browser", "artifacts"];

export interface DockState {
  open: boolean;
  tab: DockTab;
  width: number;
  /** True while the edge is being dragged; the browser hides its native webview meanwhile. */
  resizing: boolean;
}

export const DOCK_MIN_WIDTH = 320;
const DOCK_DEFAULT_MAX_WIDTH = 760;
/** Space the conversation keeps next to the dock. */
const WORKSPACE_MIN_WIDTH = 380;
/** WebView-local view state, like composer drafts; not durable app configuration. */
const WIDTH_KEY = "pi-desktop:dock-width";

function viewportWidth(): number {
  return typeof window === "undefined" ? 1280 : window.innerWidth;
}

function defaultWidth(viewport: number): number {
  return Math.min(Math.max(viewport * 0.42, DOCK_MIN_WIDTH), DOCK_DEFAULT_MAX_WIDTH);
}

export function clampDockWidth(width: number, viewport: number): number {
  const max = Math.max(DOCK_MIN_WIDTH, viewport - WORKSPACE_MIN_WIDTH);
  const wanted = Number.isFinite(width) ? width : defaultWidth(viewport);
  return Math.round(Math.min(Math.max(wanted, DOCK_MIN_WIDTH), max));
}

function storedWidth(): number {
  try {
    return Number.parseInt(localStorage.getItem(WIDTH_KEY) ?? "", 10);
  } catch {
    return Number.NaN;
  }
}

function initialState(): DockState {
  return {
    open: false,
    tab: "changes",
    width: clampDockWidth(storedWidth(), viewportWidth()),
    resizing: false,
  };
}

let state = initialState();
/** Set by user-initiated opens; the dock moves focus to its tab strip once and clears it. */
let focusRequested = false;
const listeners = new Set<() => void>();

function patch(partial: Partial<DockState>) {
  const next = { ...state, ...partial };
  if (
    next.open === state.open &&
    next.tab === state.tab &&
    next.width === state.width &&
    next.resizing === state.resizing
  ) {
    return;
  }
  state = next;
  for (const listener of listeners) listener();
}

export const dockStore = {
  getState: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  /** Shows a tab without taking focus: agent activity, new artifacts, links opened from chat. */
  show(tab: DockTab) {
    patch({ open: true, tab });
  },
  /** Shortcut and header-button behaviour: open on the tab, or close if it is already showing. */
  toggle(tab: DockTab) {
    if (state.open && state.tab === tab) {
      this.close();
      return;
    }
    focusRequested = true;
    patch({ open: true, tab });
  },
  close() {
    focusRequested = false;
    patch({ open: false, resizing: false });
  },
  isShowing: (tab: DockTab) => state.open && state.tab === tab,
  takeFocusRequest() {
    const requested = focusRequested;
    focusRequested = false;
    return requested;
  },
  setWidth(width: number, viewport: number = viewportWidth()) {
    patch({ width: clampDockWidth(width, viewport) });
  },
  setResizing(resizing: boolean) {
    patch({ resizing });
  },
  /** Called when a resize ends, so dragging never writes storage per pointer move. */
  persistWidth() {
    try {
      localStorage.setItem(WIDTH_KEY, String(state.width));
    } catch {
      // Storage can be unavailable; the width then lasts for this launch only.
    }
  },
};

const SHORTCUT_TABS: Record<string, DockTab | undefined> = {
  g: "changes",
  e: "files",
  b: "browser",
  a: "artifacts",
};

/** Ctrl+Shift+G, E, B and A open the dock on their tab, or close it from that tab. Returns
 * true when the event was one of them and has been handled. */
export function handleDockShortcut(event: KeyboardEvent): boolean {
  if (!event.ctrlKey || !event.shiftKey || event.altKey) return false;
  const tab = SHORTCUT_TABS[event.key.toLowerCase()];
  if (!tab) return false;
  event.preventDefault();
  dockStore.toggle(tab);
  return true;
}

export function useDockStore<T>(selector: (value: DockState) => T): T {
  return useSyncExternalStore(
    dockStore.subscribe,
    () => selector(state),
    () => selector(state),
  );
}

/** Test helper: resets module state between tests. */
export function resetDockStoreForTests() {
  focusRequested = false;
  state = initialState();
}
