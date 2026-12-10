import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { AlertTriangle, FolderOpen, Info, LoaderCircle, RefreshCw, Settings } from "lucide-react";
import { LazyMotion, MotionConfig } from "motion/react";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";

import { ArtifactsHost } from "@/components/artifacts-host";
import { Composer } from "@/components/composer";
import { Conversation } from "@/components/conversation";
import { Dock } from "@/components/dock";
import { ExtensionDialog } from "@/components/extension-dialog";
import { PiMark } from "@/components/pi-mark";
import { Sidebar } from "@/components/sidebar";
import { TitleBar } from "@/components/title-bar";
import { Button } from "@/components/ui/button";
import { ExitPresence } from "@/components/ui/exit-presence";
import { WorkspaceHeader } from "@/components/workspace-header";
import { desktop } from "@/lib/bridge";
import { glideWorkspace } from "@/lib/motion";
import { setupHeadline } from "@/lib/runtime";
import { appStore, useAppStore } from "@/stores/app-store";
import { browserStore } from "@/stores/browser-store";
import { handleDockShortcut, useDockStore } from "@/stores/dock-store";
import { filesStore } from "@/stores/files-store";
import { terminalStore, useTerminalStore } from "@/stores/terminal-store";

const SettingsDialog = lazy(() =>
  import("@/components/settings-dialog").then((module) => ({ default: module.SettingsDialog })),
);
const CommandPalette = lazy(() =>
  import("@/components/command-palette").then((module) => ({ default: module.CommandPalette })),
);
const ShortcutHelp = lazy(() =>
  import("@/components/shortcut-help").then((module) => ({ default: module.ShortcutHelp })),
);
const ContextFilesDialog = lazy(() =>
  import("@/components/context-files-dialog").then((module) => ({
    default: module.ContextFilesDialog,
  })),
);
const TerminalPanel = lazy(() => import("@/components/terminal-panel"));
const PackageManagerDialog = lazy(() =>
  import("@/components/package-manager-dialog").then((module) => ({
    default: module.PackageManagerDialog,
  })),
);

export default function App() {
  // Each field is its own subscription so a store publish re-renders the shell only when
  // something it shows changed (not on every streamed delta of another project).
  const loading = useAppStore((value) => value.loading);
  const sidebarOpen = useAppStore((value) => value.sidebarOpen);
  const environment = useAppStore((value) => value.environment);
  const showReasoning = useAppStore((value) => value.settings.showReasoning);
  const error = useAppStore((value) => value.error);
  const notice = useAppStore((value) => value.notice);
  const settingsOpen = useAppStore((value) => value.settingsOpen);
  const commandPaletteOpen = useAppStore((value) => value.commandPaletteOpen);
  const packagesOpen = useAppStore((value) => value.packagesOpen);
  const shortcutsOpen = useAppStore((value) => Boolean(value.shortcutsOpen));
  const contextFilesOpen = useAppStore((value) => Boolean(value.contextFilesOpen));
  const project = useAppStore((value) =>
    value.projects.find((item) => item.id === value.activeProjectId),
  );
  const runtime = useAppStore((value) => (project ? value.runtimes[project.id] : undefined));
  const [quickPath, setQuickPath] = useState<string | null>(null);
  const terminalMounted = useTerminalStore((value) => value.mounted);
  const dockOpen = useDockStore((value) => value.open);
  // The Changes and Artifacts tabs need a project Pi can run in; the Browser tab does not.
  const usable = environment?.compatible && project && runtime ? { project, runtime } : null;
  const workspaceRef = useRef<HTMLElement>(null);
  const shownSidebarOpen = useRef<boolean | null>(null);

  useLayoutEffect(() => {
    if (loading) return;
    const previous = shownSidebarOpen.current;
    shownSidebarOpen.current = sidebarOpen;
    if (previous !== null && previous !== sidebarOpen) {
      glideWorkspace(workspaceRef.current, sidebarOpen);
    }
  }, [loading, sidebarOpen]);

  useEffect(() => {
    void appStore.initialize();
    void browserStore.connect();
  }, []);

  useEffect(() => {
    document.title = runtime?.extensionTitle || "Pi Desktop";
  }, [runtime?.extensionTitle]);

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (handleDockShortcut(event)) return;
      if (event.ctrlKey && event.key.toLowerCase() === "b") {
        event.preventDefault();
        void appStore.toggleSidebar();
      }
      if (event.ctrlKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        appStore.setCommandPaletteOpen(true);
      }
      if (event.ctrlKey && event.code === "Backquote") {
        event.preventDefault();
        terminalStore.toggle(appStore.getSnapshot().activeProjectId);
      }
      if (event.ctrlKey && event.key.toLowerCase() === "l") {
        event.preventDefault();
        window.dispatchEvent(new Event("pi:model-picker"));
      }
      if (event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === "n") {
        event.preventDefault();
        const projectId = appStore.getSnapshot().activeProjectId;
        if (projectId) void appStore.newSession(projectId);
      }
      if (event.ctrlKey && event.key === "/") {
        event.preventDefault();
        appStore.setShortcutsOpen(!appStore.getSnapshot().shortcutsOpen);
      }
      if (event.ctrlKey && event.key === ",") {
        event.preventDefault();
        appStore.setSettingsOpen(true);
      }
      if (event.ctrlKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        if (appStore.getSnapshot().activeProjectId) filesStore.requestQuickOpen();
      }
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        window.dispatchEvent(new Event("pi:search-chats"));
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  // Events from the tray menu and the global quick-entry window.
  useEffect(() => {
    if (!isTauri()) return;
    const stops: Array<() => void> = [];
    let disposed = false;
    const keep = (stop: () => void) => {
      if (disposed) stop();
      else stops.push(stop);
    };
    void listen<{ text: string; newChat: boolean }>("quick-entry", (event) => {
      void appStore.quickEntry(event.payload.text, event.payload.newChat);
    })
      .then(keep)
      .catch(() => undefined);
    void listen<{ action: string }>("desktop-action", (event) => {
      const projectId = appStore.getSnapshot().activeProjectId;
      if (event.payload.action === "new-chat" && projectId) {
        void appStore.newSession(projectId);
        window.dispatchEvent(new Event("pi:focus-composer"));
      }
    })
      .then(keep)
      .catch(() => undefined);
    return () => {
      disposed = true;
      for (const stop of stops) stop();
    };
  }, []);

  async function chooseFirstProject() {
    const selected = await open({ directory: true, multiple: false, title: "Open a project" });
    if (typeof selected === "string") setQuickPath(selected);
  }

  if (loading) {
    return (
      <div className="splash">
        <PiMark />
        <LoaderCircle className="spin" size={17} />
        <span>Starting Pi Desktop</span>
      </div>
    );
  }

  return (
    <LazyMotion
      features={() => import("@/lib/motion-features").then((module) => module.default)}
      strict
    >
      <MotionConfig reducedMotion="user">
        <div className="app-shell">
          <TitleBar />
          <div className="app-body">
            <Sidebar />
            <main className="workspace" ref={workspaceRef}>
              {!environment?.compatible ? (
                <div className="setup-state">
                  <span className="setup-marker">[!]</span>
                  <h1>{setupHeadline(environment)}</h1>
                  <p>{environment?.message ?? "Pi could not be diagnosed."}</p>
                  <code>pnpm add -g @earendil-works/pi-coding-agent</code>
                  <div>
                    <Button variant="primary" onClick={() => appStore.setSettingsOpen(true)}>
                      <Settings size={14} /> Open settings
                    </Button>
                    <Button onClick={() => window.location.reload()}>
                      <RefreshCw size={14} /> Check again
                    </Button>
                  </div>
                </div>
              ) : !project || !runtime ? (
                <div className="setup-state">
                  <span className="setup-marker">[dir]</span>
                  <h1>select a working directory</h1>
                  <p>
                    Choose the folder Pi should work in. You decide whether project-local Pi
                    resources are trusted.
                  </p>
                  <Button variant="primary" onClick={() => void chooseFirstProject()}>
                    <FolderOpen size={14} /> Open project
                  </Button>
                  {quickPath && (
                    <div className="quick-trust">
                      <code>{quickPath}</code>
                      <p>
                        Allow Pi to load project-local settings, extensions, prompts, and packages?
                      </p>
                      <div>
                        <Button
                          onClick={() => {
                            void appStore.addProject(quickPath, false);
                            setQuickPath(null);
                          }}
                        >
                          Open restricted
                        </Button>
                        <Button
                          variant="primary"
                          onClick={() => {
                            void appStore.addProject(quickPath, true);
                            setQuickPath(null);
                          }}
                        >
                          Trust and open
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <WorkspaceHeader runtime={runtime} />
                  {runtime.connection === "error" && (
                    <div className="connection-error">
                      <span>{runtime.connectionMessage}</span>
                      <Button size="sm" onClick={() => void desktop.restartProject(project.id)}>
                        <RefreshCw size={13} /> Restart
                      </Button>
                    </div>
                  )}
                  <Conversation
                    key={project.id}
                    project={project}
                    runtime={runtime}
                    showReasoning={showReasoning}
                  />
                  <Composer project={project} runtime={runtime} />
                  <ExtensionDialog
                    projectId={project.id}
                    request={runtime.extensionRequests[0] ?? null}
                  />
                </>
              )}
              {terminalMounted && (
                <Suspense fallback={null}>
                  <TerminalPanel />
                </Suspense>
              )}
            </main>
            {usable && <ArtifactsHost project={usable.project} runtime={usable.runtime} />}
            {dockOpen && <Dock project={usable?.project} runtime={usable?.runtime} />}
          </div>
          {error && (
            <button type="button" className="app-toast error" onClick={() => appStore.clearError()}>
              <AlertTriangle size={14} />
              <span>{error}</span>
              <small>Dismiss</small>
            </button>
          )}
          {notice && (
            <button type="button" className="app-toast info" onClick={() => appStore.clearNotice()}>
              <Info size={14} aria-hidden />
              <span>{notice}</span>
              <small>Dismiss</small>
            </button>
          )}
          {project && runtime?.notifications[0] && (
            <button
              type="button"
              className={`app-toast ${runtime.notifications[0].tone}`}
              onClick={() => void appStore.dismissNotification(runtime.notifications[0].key)}
            >
              <span>{runtime.notifications[0].message}</span>
              <small>Dismiss</small>
            </button>
          )}
          <Suspense fallback={null}>
            <ExitPresence open={settingsOpen}>
              <SettingsDialog />
            </ExitPresence>
            <ExitPresence open={commandPaletteOpen}>
              <CommandPalette />
            </ExitPresence>
            {project && (
              <ExitPresence open={packagesOpen}>
                <PackageManagerDialog project={project} />
              </ExitPresence>
            )}
            <ExitPresence open={shortcutsOpen}>
              <ShortcutHelp />
            </ExitPresence>
            {project && (
              <ExitPresence open={contextFilesOpen}>
                <ContextFilesDialog project={project} />
              </ExitPresence>
            )}
          </Suspense>
        </div>
      </MotionConfig>
    </LazyMotion>
  );
}
