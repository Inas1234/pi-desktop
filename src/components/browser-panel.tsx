import { isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ArrowLeft, ArrowRight, ExternalLink, Plus, RotateCw, Square, X } from "lucide-react";
import { type FormEvent, useEffect, useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { useAppStore } from "@/stores/app-store";
import { browserStore, useBrowserStore } from "@/stores/browser-store";

const WIDTH_STEP = 24;

/** Native child webviews draw above HTML, so the pane hides its webview while
 * any dialog or menu is open. Radix portals mount as direct children of
 * <body>, so observing only that level keeps this cheap during streaming. */
function useOverlayOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const selector = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';
    const check = () =>
      setOpen(
        Array.from(document.body.children).some(
          (element) =>
            element.id !== "root" &&
            (element.matches(selector) || element.querySelector(selector) !== null),
        ),
      );
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true });
    return () => observer.disconnect();
  }, []);
  return open;
}

function displayUrl(url: string | undefined): string {
  return !url || url === "about:blank" ? "" : url;
}

function tabLabel(title: string, url: string): string {
  if (title.trim()) return title.trim();
  try {
    return new URL(url).host || "New tab";
  } catch {
    return "New tab";
  }
}

export function BrowserPanel() {
  const browser = useBrowserStore((value) => value);
  const projects = useAppStore((value) => value.projects);
  const active = browser.tabs.find((tab) => tab.id === browser.activeTabId) ?? null;
  const overlayOpen = useOverlayOpen();
  const [resizing, setResizing] = useState(false);
  const [address, setAddress] = useState(displayUrl(active?.url));
  const [editing, setEditing] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const hasTabs = browser.tabs.length > 0;
  const visible = !overlayOpen && !resizing;

  useEffect(() => {
    if (!editing) setAddress(displayUrl(active?.url));
  }, [active?.url, editing]);

  useEffect(() => {
    if (!hasTabs) addressInput.current?.focus();
  }, [hasTabs]);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const report = () => {
      const rect = element.getBoundingClientRect();
      void browserStore.setBounds(
        { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        visible && rect.width > 0 && rect.height > 0,
      );
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(element);
    window.addEventListener("resize", report);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", report);
    };
  }, [visible]);

  function submit(event: FormEvent) {
    event.preventDefault();
    setEditing(false);
    addressInput.current?.blur();
    void browserStore.navigate(address);
  }

  function resizeTo(clientX: number) {
    browserStore.setWidth(window.innerWidth - clientX, window.innerWidth);
  }

  const agentProject = browser.agent?.client
    ? projects.find((project) => project.id === browser.agent?.client)?.name
    : null;
  const externalUrl = active && /^https?:\/\//i.test(active.url) ? active.url : null;

  return (
    <aside
      className="browser-panel"
      style={{ width: browser.width }}
      aria-label="Browser"
      data-agent={browser.agent ? "active" : undefined}
    >
      {/* biome-ignore lint/a11y/useSemanticElements: an <hr> cannot be dragged or focused */}
      <div
        className="browser-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize browser"
        aria-valuenow={browser.width}
        data-resizing={resizing || undefined}
        tabIndex={0}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          setResizing(true);
        }}
        onPointerMove={(event) => {
          if (resizing) resizeTo(event.clientX);
        }}
        onPointerUp={(event) => {
          event.currentTarget.releasePointerCapture(event.pointerId);
          setResizing(false);
        }}
        onPointerCancel={() => setResizing(false)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const delta = event.key === "ArrowLeft" ? WIDTH_STEP : -WIDTH_STEP;
          browserStore.setWidth(browser.width + delta, window.innerWidth);
        }}
      />
      <div className="browser-tabstrip">
        <div className="browser-tabs" role="tablist" aria-label="Browser tabs">
          {browser.tabs.map((tab) => {
            const label = tabLabel(tab.title, tab.url);
            const selected = tab.id === browser.activeTabId;
            return (
              <div
                key={tab.id}
                className="browser-tab"
                role="presentation"
                data-active={selected}
                data-loading={tab.loading || undefined}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-busy={tab.loading || undefined}
                  title={tab.url}
                  onClick={() => void browserStore.selectTab(tab.id)}
                >
                  <span className="browser-tab-state" aria-hidden="true">
                    {tab.loading ? "~" : "·"}
                  </span>
                  <span className="browser-tab-title">{label}</span>
                </button>
                <button
                  type="button"
                  className="browser-tab-close"
                  aria-label={`Close ${label}`}
                  title={`Close ${label}`}
                  onClick={() => void browserStore.closeTab(tab.id)}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
        <Button
          className="browser-new-tab"
          variant="ghost"
          size="compact"
          aria-label="New tab"
          title="New tab"
          onClick={() => void browserStore.newTab()}
        >
          <Plus size={13} aria-hidden="true" />
        </Button>
        <Button
          className="browser-close"
          variant="ghost"
          size="compact"
          aria-label="Close browser"
          title="Close browser (Ctrl+Shift+B)"
          onClick={() => void browserStore.closePane()}
        >
          <X size={13} aria-hidden="true" />
        </Button>
      </div>
      <form className="browser-toolbar" onSubmit={submit}>
        <Button
          variant="ghost"
          size="compact"
          aria-label="Back"
          title="Back"
          disabled={!active}
          onClick={() => void browserStore.back()}
        >
          <ArrowLeft size={13} aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="compact"
          aria-label="Forward"
          title="Forward"
          disabled={!active}
          onClick={() => void browserStore.forward()}
        >
          <ArrowRight size={13} aria-hidden="true" />
        </Button>
        {active?.loading ? (
          <Button
            variant="ghost"
            size="compact"
            aria-label="Stop loading"
            title="Stop loading"
            onClick={() => void browserStore.stop()}
          >
            <Square size={11} aria-hidden="true" />
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="compact"
            aria-label="Reload"
            title="Reload"
            disabled={!active}
            onClick={() => void browserStore.reload()}
          >
            <RotateCw size={12} aria-hidden="true" />
          </Button>
        )}
        <input
          ref={addressInput}
          className="browser-address"
          aria-label="Address"
          placeholder="Search or enter an address"
          spellCheck={false}
          autoComplete="off"
          value={address}
          onChange={(event) => {
            setEditing(true);
            setAddress(event.target.value);
          }}
          onFocus={(event) => event.currentTarget.select()}
          onBlur={() => setEditing(false)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setEditing(false);
              setAddress(displayUrl(active?.url));
              event.currentTarget.blur();
            }
          }}
        />
        <Button
          variant="ghost"
          size="compact"
          aria-label="Open in your browser"
          title="Open in your browser"
          disabled={!externalUrl || !isTauri()}
          onClick={() => {
            if (externalUrl) void openUrl(externalUrl);
          }}
        >
          <ExternalLink size={12} aria-hidden="true" />
        </Button>
      </form>
      {browser.agent && (
        <div className="browser-agent" role="status">
          <span className="browser-agent-mark" aria-hidden="true">
            [pi]
          </span>
          <span className="browser-agent-action">
            {agentProject ? `${agentProject}: ` : "Pi: "}
            {browser.agent.action}
          </span>
          {browser.agent.detail && <code title={browser.agent.detail}>{browser.agent.detail}</code>}
        </div>
      )}
      {(browser.error || browser.notice) && (
        <button
          type="button"
          className="browser-notice"
          data-tone={browser.error ? "error" : "info"}
          onClick={() => browserStore.dismissNotice()}
        >
          <span className="browser-notice-mark" aria-hidden="true">
            {browser.error ? "[x]" : "[i]"}
          </span>
          <span className="browser-notice-text">{browser.error ?? browser.notice}</span>
          <small>Dismiss</small>
        </button>
      )}
      <div ref={viewport} className="browser-viewport">
        {!hasTabs && (
          <div className="browser-empty">
            <span className="browser-empty-mark" aria-hidden="true">
              [web]
            </span>
            <p className="browser-empty-lead">Type an address or search above.</p>
            <ul>
              <li>Links you click in chat open here.</li>
              <li>
                Local dev servers such as <code>localhost:5173</code> work too.
              </li>
              <li>Pi can also browse here with its browser tools.</li>
            </ul>
          </div>
        )}
      </div>
    </aside>
  );
}
