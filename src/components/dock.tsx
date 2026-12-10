import { X } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";

import { ArtifactsTab } from "@/components/artifacts-host";
import { Button } from "@/components/ui/button";
import type { ProjectRecord, ProjectRuntime } from "@/lib/types";
import { useBrowserStore } from "@/stores/browser-store";
import {
  DOCK_MIN_WIDTH,
  DOCK_TABS,
  type DockTab,
  dockStore,
  useDockStore,
} from "@/stores/dock-store";

/**
 * The right-side dock. One tab's content is mounted at a time: switching tabs unmounts the
 * previous panel, so a hidden tab runs no effects, observers or requests. Browser pages
 * survive a tab switch because Rust owns them; browser-store hides the native webview.
 */

const ChangesPanel = lazy(() =>
  import("@/components/changes-panel").then((module) => ({ default: module.ChangesPanel })),
);
const FilesPanel = lazy(() =>
  import("@/components/files-panel").then((module) => ({ default: module.FilesPanel })),
);
const BrowserPanel = lazy(() =>
  import("@/components/browser-panel").then((module) => ({ default: module.BrowserPanel })),
);

const TAB_LABEL: Record<DockTab, string> = {
  changes: "Changes",
  files: "Files",
  browser: "Browser",
  artifacts: "Artifacts",
};

const TAB_SHORTCUT: Record<DockTab, string> = {
  changes: "Ctrl+Shift+G",
  files: "Ctrl+Shift+E",
  browser: "Ctrl+Shift+B",
  artifacts: "Ctrl+Shift+A",
};

const NEEDS_PROJECT: Record<Exclude<DockTab, "browser">, string> = {
  changes: "Open a project to see the files Pi changes in it.",
  files: "Open a project to view and edit its files.",
  artifacts: "Open a project to see the previews and plans Pi produces in it.",
};

const WIDTH_STEP = 24;

interface DockProps {
  /** Absent until a project is open and Pi is usable; the Browser tab works without one. */
  project?: ProjectRecord;
  runtime?: ProjectRuntime;
}

export function Dock({ project, runtime }: DockProps) {
  const dock = useDockStore((value) => value);
  const agentBrowsing = useBrowserStore((value) => value.agent !== null);
  const root = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

  // A shortcut or header button moves focus to the tab strip, so arrow keys and Esc work at
  // once. Opens Pi triggers itself (browsing, a new artifact) leave focus in the composer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-check when the shown tab changes
  useLayoutEffect(() => {
    if (!dockStore.takeFocusRequest()) return;
    const node = root.current;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && !node?.contains(focused)) returnFocus.current = focused;
    node?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  }, [dock.tab]);

  // Closing hands focus back before the dock unmounts, however it was closed.
  useEffect(() => {
    const node = root.current;
    return dockStore.subscribe(() => {
      if (dockStore.getState().open || !node?.contains(document.activeElement)) return;
      if (returnFocus.current?.isConnected) returnFocus.current.focus();
      else window.dispatchEvent(new Event("pi:focus-composer"));
    });
  }, []);

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    // React bubbles events out of portalled dialogs; those handle their own Escape.
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    event.preventDefault();
    dockStore.close();
  }

  // Arrow keys move focus along the strip; Enter or Space (the button's own click) shows the
  // tab. Passing over Browser on the way to Artifacts must not flash a native webview.
  function onTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'));
    const index = tabs.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    tabs[next].focus();
  }

  function endResize() {
    if (!dockStore.getState().resizing) return;
    dockStore.setResizing(false);
    dockStore.persistWidth();
  }

  let panel: ReactNode;
  if (dock.tab === "browser") {
    panel = <BrowserPanel />;
  } else if (!project || !runtime) {
    panel = <p className="dock-state">{NEEDS_PROJECT[dock.tab]}</p>;
  } else if (dock.tab === "changes") {
    panel = <ChangesPanel key={project.id} project={project} runtime={runtime} />;
  } else if (dock.tab === "files") {
    panel = <FilesPanel key={project.id} project={project} runtime={runtime} />;
  } else {
    panel = <ArtifactsTab project={project} runtime={runtime} />;
  }

  return (
    <aside
      ref={root}
      className="dock"
      style={{ "--dock-width": `${dock.width}px` } as CSSProperties}
      aria-label="Side panel"
      data-tab={dock.tab}
      data-agent={dock.tab === "browser" && agentBrowsing ? "active" : undefined}
      // Nothing animates while tokens stream, including a dock Pi opened itself.
      data-quiet={runtime?.isStreaming || undefined}
      onKeyDown={onKeyDown}
    >
      {/* biome-ignore lint/a11y/useSemanticElements: an <hr> cannot be dragged or focused */}
      <div
        className="dock-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize side panel"
        aria-valuenow={dock.width}
        aria-valuemin={DOCK_MIN_WIDTH}
        data-resizing={dock.resizing || undefined}
        tabIndex={0}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          dockStore.setResizing(true);
        }}
        onPointerMove={(event) => {
          if (dock.resizing) dockStore.setWidth(window.innerWidth - event.clientX);
        }}
        onPointerUp={(event) => {
          event.currentTarget.releasePointerCapture(event.pointerId);
          endResize();
        }}
        onPointerCancel={endResize}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          dockStore.setWidth(dock.width + (event.key === "ArrowLeft" ? WIDTH_STEP : -WIDTH_STEP));
          dockStore.persistWidth();
        }}
      />
      <header className="dock-header">
        <div className="dock-tabs" role="tablist" aria-label="Side panel" onKeyDown={onTabKeyDown}>
          {DOCK_TABS.map((tab) => (
            <button
              key={tab}
              type="button"
              role="tab"
              id={`dock-tab-${tab}`}
              aria-selected={dock.tab === tab}
              aria-controls="dock-panel"
              tabIndex={dock.tab === tab ? 0 : -1}
              title={`${TAB_LABEL[tab]} (${TAB_SHORTCUT[tab]})`}
              onClick={() => dockStore.show(tab)}
            >
              {TAB_LABEL[tab]}
            </button>
          ))}
        </div>
        <Button
          variant="ghost"
          size="compact"
          aria-label="Close side panel"
          title="Close (Esc)"
          onClick={() => dockStore.close()}
        >
          <X size={13} aria-hidden="true" />
        </Button>
      </header>
      <div
        className="dock-body"
        role="tabpanel"
        id="dock-panel"
        aria-labelledby={`dock-tab-${dock.tab}`}
      >
        <Suspense
          fallback={
            <p className="dock-state dock-loading" aria-busy="true">
              Loading {TAB_LABEL[dock.tab].toLowerCase()}…
            </p>
          }
        >
          {panel}
        </Suspense>
      </div>
    </aside>
  );
}
