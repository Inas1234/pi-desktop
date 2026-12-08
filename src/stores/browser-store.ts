import { useSyncExternalStore } from "react";

import { desktop } from "@/lib/bridge";
import type {
  BrowserBounds,
  BrowserEvent,
  BrowserSnapshot,
  BrowserTab,
  BrowserUiCommand,
} from "@/lib/types";
import { errorMessage } from "@/lib/utils";

/** Pane state for the built-in browser. Rust owns the webviews and tabs; this
 * store mirrors the latest snapshot plus purely visual pane state. */
export interface BrowserAgentActivity {
  action: string;
  detail: string | null;
  client: string | null;
}

export interface BrowserStoreState {
  open: boolean;
  tabs: BrowserTab[];
  activeTabId: string | null;
  agent: BrowserAgentActivity | null;
  notice: string | null;
  error: string | null;
  width: number;
}

export const BROWSER_MIN_WIDTH = 320;
export const BROWSER_DEFAULT_WIDTH = 520;
/** Space the conversation keeps next to the pane. */
const WORKSPACE_MIN_WIDTH = 380;

export const initialBrowserState: BrowserStoreState = {
  open: false,
  tabs: [],
  activeTabId: null,
  agent: null,
  notice: null,
  error: null,
  width: BROWSER_DEFAULT_WIDTH,
};

function applySnapshot(source: BrowserStoreState, snapshot: BrowserSnapshot): BrowserStoreState {
  const tabs = Array.isArray(snapshot.tabs) ? snapshot.tabs : [];
  const activeTabId =
    snapshot.activeTabId && tabs.some((tab) => tab.id === snapshot.activeTabId)
      ? snapshot.activeTabId
      : (tabs[0]?.id ?? null);
  return { ...source, tabs, activeTabId };
}

/** Pure reducer for events pushed by Rust. Agent activity reveals the pane so
 * the user always sees what Pi is doing in the browser. */
export function reduceBrowserEvent(
  source: BrowserStoreState,
  event: BrowserEvent,
): BrowserStoreState {
  switch (event.type) {
    case "state":
      return applySnapshot(source, event.snapshot);
    case "agent":
      return event.active
        ? {
            ...source,
            open: true,
            agent: { action: event.action, detail: event.detail, client: event.client },
          }
        : { ...source, agent: null };
    case "notice":
      return { ...source, notice: event.message };
    default:
      return source;
  }
}

export function clampBrowserWidth(width: number, viewport: number): number {
  const max = Math.max(BROWSER_MIN_WIDTH, viewport - WORKSPACE_MIN_WIDTH);
  if (!Number.isFinite(width)) return Math.min(BROWSER_DEFAULT_WIDTH, max);
  return Math.round(Math.min(Math.max(width, BROWSER_MIN_WIDTH), max));
}

let state = initialBrowserState;
const listeners = new Set<() => void>();
let connection: Promise<void> | null = null;
let lastBounds = "";

function publish(next: BrowserStoreState) {
  if (next === state) return;
  state = next;
  for (const listener of listeners) listener();
}

function patch(partial: Partial<BrowserStoreState>) {
  publish({ ...state, ...partial });
}

async function run(command: BrowserUiCommand) {
  try {
    const snapshot = await desktop.browserCommand(command);
    publish({ ...applySnapshot(state, snapshot), error: null });
  } catch (error) {
    patch({ error: errorMessage(error) });
  }
}

export const browserStore = {
  getState: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  /** Subscribes to Rust browser events once per app launch. */
  connect(): Promise<void> {
    connection ??= desktop
      .browserSubscribe((event) => publish(reduceBrowserEvent(state, event)))
      .then((snapshot) => {
        // After a renderer reload Rust may still own tabs; show the pane so the
        // native webviews are not left floating over the conversation.
        if (snapshot)
          publish({
            ...applySnapshot(state, snapshot),
            open: state.open || snapshot.tabs.length > 0,
          });
      })
      .catch((error: unknown) => patch({ error: errorMessage(error) }));
    return connection;
  },
  openPane() {
    patch({ open: true });
  },
  /** Opens a URL in the pane, reusing the active tab. */
  openUrl(url: string) {
    patch({ open: true, error: null });
    return run({ type: "navigate", url, tabId: state.activeTabId });
  },
  /** Closing the pane destroys every child webview. */
  closePane() {
    lastBounds = "";
    patch({ open: false, agent: null, notice: null, error: null });
    return run({ type: "close_all" });
  },
  togglePane() {
    return state.open ? this.closePane() : this.openPane();
  },
  navigate(input: string) {
    const url = input.trim();
    if (!url) return Promise.resolve();
    return run({ type: "navigate", url, tabId: state.activeTabId });
  },
  newTab: (url?: string) => run({ type: "new_tab", url: url ?? null }),
  selectTab: (tabId: string) => run({ type: "select_tab", tabId }),
  closeTab: (tabId: string) => run({ type: "close_tab", tabId }),
  back: () => run({ type: "back" }),
  forward: () => run({ type: "forward" }),
  reload: () => run({ type: "reload" }),
  stop: () => run({ type: "stop" }),
  /** Sends the pane rectangle to Rust, skipping unchanged values. */
  setBounds(bounds: BrowserBounds, visible: boolean) {
    const rounded = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    };
    const key = JSON.stringify([rounded, visible]);
    if (key === lastBounds) return Promise.resolve();
    lastBounds = key;
    return run({ type: "set_bounds", bounds: rounded, visible });
  },
  setWidth(width: number, viewport: number) {
    patch({ width: clampBrowserWidth(width, viewport) });
  },
  dismissNotice() {
    patch({ notice: null, error: null });
  },
};

export function useBrowserStore<T>(selector: (value: BrowserStoreState) => T): T {
  return useSyncExternalStore(
    browserStore.subscribe,
    () => selector(state),
    () => selector(state),
  );
}

/** Test helper: resets module state between tests. */
export function resetBrowserStoreForTests() {
  state = initialBrowserState;
  connection = null;
  lastBounds = "";
}
