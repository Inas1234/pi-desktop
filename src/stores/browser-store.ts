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
import { dockStore } from "@/stores/dock-store";

/** State for the built-in browser. Rust owns the webviews and tabs; this store
 * mirrors the latest snapshot. Whether the browser is on screen is the dock's
 * decision (dock-store.ts), and this store keeps the native webviews in step
 * with it: hidden while another dock tab shows, destroyed when the dock closes. */
export interface BrowserAgentActivity {
  action: string;
  detail: string | null;
  client: string | null;
}

export interface BrowserStoreState {
  tabs: BrowserTab[];
  activeTabId: string | null;
  agent: BrowserAgentActivity | null;
  notice: string | null;
  error: string | null;
}

export const initialBrowserState: BrowserStoreState = {
  tabs: [],
  activeTabId: null,
  agent: null,
  notice: null,
  error: null,
};

function applySnapshot(source: BrowserStoreState, snapshot: BrowserSnapshot): BrowserStoreState {
  const tabs = Array.isArray(snapshot.tabs) ? snapshot.tabs : [];
  const activeTabId =
    snapshot.activeTabId && tabs.some((tab) => tab.id === snapshot.activeTabId)
      ? snapshot.activeTabId
      : (tabs[0]?.id ?? null);
  return { ...source, tabs, activeTabId };
}

/** Pure reducer for events pushed by Rust. */
export function reduceBrowserEvent(
  source: BrowserStoreState,
  event: BrowserEvent,
): BrowserStoreState {
  switch (event.type) {
    case "state":
      return applySnapshot(source, event.snapshot);
    case "agent":
      return event.active
        ? { ...source, agent: { action: event.action, detail: event.detail, client: event.client } }
        : { ...source, agent: null };
    case "notice":
      return { ...source, notice: event.message };
    default:
      return source;
  }
}

let state = initialBrowserState;
const listeners = new Set<() => void>();
let connection: Promise<void> | null = null;
let lastBounds = "";
let lastRect: BrowserBounds | null = null;
let lastVisible = false;
let dockWasOpen = dockStore.getState().open;
let wasShowing = dockStore.isShowing("browser");
let closing: Promise<void> | null = null;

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

function onEvent(event: BrowserEvent) {
  publish(reduceBrowserEvent(state, event));
  // Agent activity brings the browser to the front so the user always sees what Pi
  // is doing there, and so screenshots have a visible page to capture.
  if (event.type === "agent" && event.active) dockStore.show("browser");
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
      .browserSubscribe(onEvent)
      .then((snapshot) => {
        if (!snapshot) return;
        publish(applySnapshot(state, snapshot));
        // After a renderer reload Rust may still own tabs; show them in the dock so
        // the native webviews are not left floating over the conversation.
        if (snapshot.tabs.length > 0) dockStore.show("browser");
      })
      .catch((error: unknown) => patch({ error: errorMessage(error) }));
    return connection;
  },
  /** Opens a URL in the browser tab of the dock, reusing the active browser tab. */
  openUrl(url: string) {
    dockStore.show("browser");
    patch({ error: null });
    return run({ type: "navigate", url, tabId: state.activeTabId });
  },
  /** Closes the dock, which destroys every child webview. */
  closePane() {
    dockStore.close();
    return closing ?? Promise.resolve();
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
  /** Sends the page rectangle to Rust, skipping unchanged values. */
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
    lastRect = rounded;
    lastVisible = visible;
    return run({ type: "set_bounds", bounds: rounded, visible });
  },
  /** Hides the native webview where it is. A no-op when it is already hidden or was never placed. */
  hide() {
    if (!lastRect || !lastVisible) return Promise.resolve();
    return this.setBounds(lastRect, false);
  },
  dismissNotice() {
    patch({ notice: null, error: null });
  },
};

/** The native webview draws above HTML, so it must leave the screen in the same turn the
 * dock stops showing the browser tab, whether or not the panel component is still mounted. */
function syncWithDock() {
  const dock = dockStore.getState();
  const showing = dock.open && dock.tab === "browser";
  if (dockWasOpen && !dock.open) {
    // A closed dock holds no browser memory.
    lastBounds = "";
    lastRect = null;
    lastVisible = false;
    patch({ agent: null, notice: null, error: null });
    closing = run({ type: "close_all" });
  } else if (wasShowing && !showing) {
    void browserStore.hide();
  }
  dockWasOpen = dock.open;
  wasShowing = showing;
}
dockStore.subscribe(syncWithDock);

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
  lastRect = null;
  lastVisible = false;
  closing = null;
  dockWasOpen = dockStore.getState().open;
  wasShowing = dockStore.isShowing("browser");
}
