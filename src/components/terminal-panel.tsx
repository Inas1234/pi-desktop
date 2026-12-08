import "@xterm/xterm/css/xterm.css";

import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { FitAddon } from "@xterm/addon-fit";
import { type ITheme, Terminal } from "@xterm/xterm";
import {
  Check,
  ChevronDown,
  Copy,
  PanelBottomClose,
  Play,
  Plus,
  TriangleAlert,
  X,
} from "lucide-react";
import { useEffect, useRef } from "react";

import { Button } from "@/components/ui/button";
import type { TerminalShell } from "@/lib/types";
import { useAppStore } from "@/stores/app-store";
import { type TerminalTab, terminalStore, useTerminalStore } from "@/stores/terminal-store";

/** Lines of scrollback kept per tab. */
export const TERMINAL_SCROLLBACK = 3_000;

function readTheme(): ITheme {
  const root = document.documentElement;
  const css = getComputedStyle(root);
  const value = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  const dark = root.classList.contains("dark");
  const surface = value("--surface", dark ? "#0d0e0e" : "#fdfcfb");
  const fg = value("--fg", dark ? "#e7e7e2" : "#242220");
  const muted = value("--muted", dark ? "#91948f" : "#706d68");
  const red = value("--error", dark ? "#dc746e" : "#b94b45");
  const green = value("--success", dark ? "#63aa7e" : "#2f7d55");
  const yellow = value("--warning", dark ? "#d2a35d" : "#a36c22");
  const blue = value("--info", dark ? "#6f9dc6" : "#3b6fa8");
  // The app has no magenta/cyan tokens; these are tuned to sit beside the
  // semantic four at the same weight (>= 4.5:1 on --surface in each theme).
  const magenta = dark ? "#b58bbd" : "#8a4f8f";
  const cyan = dark ? "#6fb5b8" : "#2a7a80";
  return {
    background: surface,
    foreground: fg,
    cursor: fg,
    cursorAccent: surface,
    selectionBackground: `${blue}55`,
    selectionInactiveBackground: `${muted}40`,
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    // Shells use bright black for dim text (hints, comments, predictions).
    brightBlack: muted,
    brightMagenta: magenta,
    brightCyan: cyan,
    ...(dark
      ? {}
      : {
          // xterm's stock whites and bright hues vanish on a light surface.
          black: fg,
          white: "#4a4743",
          brightWhite: fg,
          brightRed: red,
          brightGreen: green,
          brightYellow: yellow,
          brightBlue: blue,
        }),
  };
}

function copySelection(terminal: Terminal) {
  const selection = terminal.getSelection();
  if (!selection) return false;
  void navigator.clipboard.writeText(selection);
  terminal.clearSelection();
  return true;
}

function TerminalView({ tab, active }: { tab: TerminalTab; active: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const syncRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const terminal = new Terminal({
      fontFamily: getComputedStyle(document.documentElement).fontFamily,
      fontSize: 12,
      lineHeight: 1.15,
      scrollback: TERMINAL_SCROLLBACK,
      cursorBlink: false,
      theme: readTheme(),
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    terminalRef.current = terminal;
    // Fit to the visible area and tell the PTY whenever the grid changes,
    // including the first fit (the PTY starts at a guessed size).
    let sent = "";
    function sync() {
      if (!element || element.clientWidth === 0 || element.clientHeight === 0) return;
      fit.fit();
      const size = `${terminal.cols}x${terminal.rows}`;
      if (size === sent) return;
      sent = size;
      terminalStore.resize(tab.id, terminal.cols, terminal.rows);
    }
    syncRef.current = sync;

    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || !event.ctrlKey) return true;
      // Let the app-level Ctrl+` toggle see the event.
      if (event.code === "Backquote") return false;
      const key = event.key.toLowerCase();
      if (key === "c" && (event.shiftKey || terminal.hasSelection())) {
        copySelection(terminal);
        event.preventDefault();
        return false;
      }
      // Leave Ctrl+V to the browser so xterm receives a native paste event.
      if (key === "v") return false;
      return true;
    });
    const data = terminal.onData((value) => terminalStore.write(tab.id, value));
    const detach = terminalStore.attach(tab.id, {
      write: (value) => terminal.write(value),
      paste: (text) => {
        if (!terminal.modes.bracketedPasteMode) return false;
        terminal.paste(text);
        return true;
      },
      focus: () => terminal.focus(),
    });

    function onContextMenu(event: MouseEvent) {
      event.preventDefault();
      if (copySelection(terminal)) return;
      navigator.clipboard
        .readText()
        .then((text) => text && terminal.paste(text))
        .catch(() => undefined);
    }
    element.addEventListener("contextmenu", onContextMenu);

    const themeObserver = new MutationObserver(() => {
      terminal.options.theme = readTheme();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });

    let frame = 0;
    const resizeObserver = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(sync);
    });
    resizeObserver.observe(element);

    return () => {
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      themeObserver.disconnect();
      element.removeEventListener("contextmenu", onContextMenu);
      detach();
      data.dispose();
      terminal.dispose();
      terminalRef.current = null;
      syncRef.current = () => undefined;
    };
  }, [tab.id]);

  useEffect(() => {
    if (!active) return;
    syncRef.current();
    terminalRef.current?.focus();
  }, [active]);

  return (
    <div
      ref={host}
      className="terminal-view"
      role="tabpanel"
      id={`terminal-${tab.id}`}
      aria-label={`${tab.title} terminal`}
      hidden={!active}
    />
  );
}

function ShellMenu({ projectId }: { projectId: string | null }) {
  const shells = useTerminalStore((snapshot) => snapshot.shells);
  const defaultShell = useAppStore((snapshot) => snapshot.settings.terminalShell ?? "powershell");
  return (
    <DropdownMenu.Root onOpenChange={(open) => open && void terminalStore.loadShells(true)}>
      <DropdownMenu.Trigger asChild>
        <Button
          className="terminal-shell-trigger"
          variant="ghost"
          size="compact"
          aria-label="Choose shell"
          title="Choose shell"
        >
          <ChevronDown size={12} aria-hidden="true" />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="menu-content terminal-menu" sideOffset={6} align="end">
          <DropdownMenu.Label className="menu-label">New terminal</DropdownMenu.Label>
          {(shells ?? []).map((shell) => (
            <DropdownMenu.Item
              className="menu-item"
              key={shell.id}
              disabled={!shell.available || !projectId}
              onSelect={() => projectId && void terminalStore.newTab(projectId, shell.id)}
            >
              <span>{shell.label}</span>
              {!shell.available && <small>not installed</small>}
            </DropdownMenu.Item>
          ))}
          <DropdownMenu.Separator className="menu-separator" />
          <DropdownMenu.Label className="menu-label">Default shell</DropdownMenu.Label>
          <DropdownMenu.RadioGroup
            value={defaultShell}
            onValueChange={(value) => void terminalStore.setDefaultShell(value as TerminalShell)}
          >
            {(shells ?? []).map((shell) => (
              <DropdownMenu.RadioItem
                className="menu-item"
                key={shell.id}
                value={shell.id}
                disabled={!shell.available}
              >
                <span>{shell.label}</span>
                <DropdownMenu.ItemIndicator className="terminal-menu-check">
                  <Check size={12} aria-hidden="true" />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function TerminalPanel() {
  const open = useTerminalStore((snapshot) => snapshot.open);
  const height = useTerminalStore((snapshot) => snapshot.height);
  const tabs = useTerminalStore((snapshot) => snapshot.tabs);
  const activeTabId = useTerminalStore((snapshot) => snapshot.activeTabId);
  const starting = useTerminalStore((snapshot) => snapshot.starting);
  const pending = useTerminalStore((snapshot) => snapshot.pending);
  const notice = useTerminalStore((snapshot) => snapshot.notice);
  const projects = useAppStore((snapshot) => snapshot.projects);
  const activeProjectId = useAppStore((snapshot) => snapshot.activeProjectId);
  const drag = useRef<{ y: number; height: number } | null>(null);
  const multipleProjects = new Set(tabs.map((tab) => tab.projectId)).size > 1;
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const newTabProject = activeProjectId ?? activeTab?.projectId ?? null;

  return (
    <section className="terminal-panel" hidden={!open} style={{ height }} aria-label="Terminal">
      <button
        type="button"
        className="terminal-resize"
        aria-label="Resize terminal (drag, or use the arrow keys)"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { y: event.clientY, height };
        }}
        onPointerMove={(event) => {
          if (drag.current) {
            terminalStore.setHeight(drag.current.height + drag.current.y - event.clientY);
          }
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowUp") terminalStore.setHeight(height + 24);
          else if (event.key === "ArrowDown") terminalStore.setHeight(height - 24);
          else return;
          event.preventDefault();
        }}
      />
      <div className="terminal-bar">
        <div className="terminal-tabs" role="tablist" aria-label="Terminals">
          {tabs.map((tab) => {
            const project = projects.find((item) => item.id === tab.projectId);
            const exited = tab.status === "exited";
            return (
              <div
                className="terminal-tab"
                data-active={tab.id === activeTabId}
                data-status={tab.status}
                key={tab.id}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab.id === activeTabId}
                  aria-controls={`terminal-${tab.id}`}
                  title={tab.cwd}
                  onClick={() => terminalStore.setActive(tab.id)}
                >
                  <span className={`terminal-dot ${tab.status}`} aria-hidden="true" />
                  <span className="terminal-tab-title">{tab.title}</span>
                  {multipleProjects && project && (
                    <small className="terminal-tab-project">{project.name}</small>
                  )}
                  {exited && (
                    <small className="terminal-tab-exit">
                      {tab.exitCode ? `exit ${tab.exitCode}` : "exited"}
                    </small>
                  )}
                </button>
                <button
                  type="button"
                  className="terminal-tab-close"
                  aria-label={`Close ${tab.title} terminal`}
                  title="Close terminal"
                  onClick={() => void terminalStore.closeTab(tab.id)}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </div>
            );
          })}
          {starting && (
            <span className="terminal-starting" role="status">
              starting shell…
            </span>
          )}
        </div>
        <div className="terminal-actions">
          <div className="terminal-new">
            <Button
              variant="ghost"
              size="compact"
              aria-label="New terminal"
              title="New terminal"
              disabled={!newTabProject || starting}
              onClick={() => newTabProject && void terminalStore.newTab(newTabProject)}
            >
              <Plus size={13} aria-hidden="true" />
            </Button>
            <ShellMenu projectId={newTabProject} />
          </div>
          <Button
            variant="ghost"
            size="compact"
            aria-label="Hide terminal"
            title="Hide terminal (Ctrl+`)"
            onClick={() => terminalStore.hide()}
          >
            <PanelBottomClose size={13} aria-hidden="true" />
          </Button>
        </div>
      </div>
      {notice && (
        <div className="terminal-notice" role="status">
          <TriangleAlert size={12} aria-hidden="true" />
          <span>{notice}</span>
          <Button variant="ghost" size="sm" onClick={() => terminalStore.clearNotice()}>
            Dismiss
          </Button>
        </div>
      )}
      {pending && (
        <section className="terminal-pending" aria-label="Review code before running">
          <div className="terminal-pending-head">
            <p>
              <strong>Review {pending.text.split("\n").length} lines before running.</strong> This
              shell can't hold multi-line input without executing it.
            </p>
            <div className="terminal-pending-actions">
              <Button size="sm" variant="primary" onClick={() => terminalStore.runPending()}>
                <Play size={11} aria-hidden="true" /> Run
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  void navigator.clipboard.writeText(pending.text);
                }}
              >
                <Copy size={11} aria-hidden="true" /> Copy
              </Button>
              <Button size="sm" variant="ghost" onClick={() => terminalStore.dismissPending()}>
                Dismiss
              </Button>
            </div>
          </div>
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable preview must be keyboard reachable */}
          <pre tabIndex={0}>{pending.text}</pre>
        </section>
      )}
      <div className="terminal-views">
        {tabs.map((tab) => (
          <TerminalView key={tab.id} tab={tab} active={open && tab.id === activeTabId} />
        ))}
        {!tabs.length && !starting && (
          <p className="terminal-empty">
            No terminals open. Press <kbd>+</kbd> above to start one.
          </p>
        )}
      </div>
    </section>
  );
}

export default TerminalPanel;
