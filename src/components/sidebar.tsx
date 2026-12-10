import { open } from "@tauri-apps/plugin-dialog";
import {
  ChevronRight,
  Folder,
  FolderPlus,
  LoaderCircle,
  MessageSquarePlus,
  Search,
  Settings,
  ShieldCheck,
  ShieldOff,
  SquareTerminal,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { SessionRow } from "@/components/session-row";
import { SessionSearchResults } from "@/components/session-search-results";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { desktop } from "@/lib/bridge";
import type { ChatMarks, ProjectRuntime, SessionSummary } from "@/lib/types";
import { recordOfShallowEqual } from "@/lib/use-store-selector";
import { appStore, useAppStore } from "@/stores/app-store";
import { terminalStore } from "@/stores/terminal-store";

const INITIAL_SESSION_LIMIT = 8;

function matchesSession(session: SessionSummary, query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return `${session.name ?? ""} ${session.preview ?? ""}`.toLowerCase().includes(needle);
}

function sessionTitle(session: SessionSummary) {
  return session.name || session.preview || "New session";
}

function markKey(path: string) {
  return path
    .replaceAll("/", "\\")
    .replace(/^\\\\\?\\/, "")
    .toLowerCase();
}

/** Pinned chats first (keeping recency order), archived chats hidden unless shown. */
export function organizeSessions(
  sessions: SessionSummary[],
  marks: ChatMarks | undefined,
  showArchived: boolean,
) {
  const pinned = new Set((marks?.pinned ?? []).map(markKey));
  const archived = new Set((marks?.archived ?? []).map(markKey));
  const visible: SessionSummary[] = [];
  const rest: SessionSummary[] = [];
  let archivedCount = 0;
  for (const session of sessions) {
    const key = markKey(session.path);
    if (archived.has(key)) {
      archivedCount += 1;
      if (!showArchived && !session.isActive) continue;
    }
    (pinned.has(key) ? visible : rest).push(session);
  }
  return {
    sessions: [...visible, ...rest],
    archivedCount,
    isPinned: (session: SessionSummary) => pinned.has(markKey(session.path)),
    isArchived: (session: SessionSummary) => archived.has(markKey(session.path)),
  };
}

type SidebarRuntime = Pick<
  ProjectRuntime,
  | "sessions"
  | "sessionsLoaded"
  | "sessionsLoading"
  | "sessionsError"
  | "sessionSwitchingTo"
  | "sessionTransitionPending"
  | "connection"
  | "isStreaming"
  | "sessionActivity"
>;

function sidebarRuntimes(runtimes: Record<string, ProjectRuntime>): Record<string, SidebarRuntime> {
  const result: Record<string, SidebarRuntime> = {};
  for (const [id, runtime] of Object.entries(runtimes)) {
    result[id] = {
      sessions: runtime.sessions,
      sessionsLoaded: runtime.sessionsLoaded,
      sessionsLoading: runtime.sessionsLoading,
      sessionsError: runtime.sessionsError,
      sessionSwitchingTo: runtime.sessionSwitchingTo,
      sessionTransitionPending: runtime.sessionTransitionPending,
      connection: runtime.connection,
      isStreaming: runtime.isStreaming,
      sessionActivity: runtime.sessionActivity,
    };
  }
  return result;
}

export function Sidebar() {
  const openSidebar = useAppStore((snapshot) => snapshot.sidebarOpen);
  const projects = useAppStore((snapshot) => snapshot.projects);
  const activeProjectId = useAppStore((snapshot) => snapshot.activeProjectId);
  // Only the runtime fields the sidebar shows, so streamed text does not re-render it.
  const runtimes = useAppStore(
    (snapshot) => sidebarRuntimes(snapshot.runtimes),
    recordOfShallowEqual,
  );
  const chatMarks = useAppStore((snapshot) => snapshot.chatMarks);
  const activeProject = projects.find((project) => project.id === activeProjectId);
  const [query, setQuery] = useState("");
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  const [expandedProjectIds, setExpandedProjectIds] = useState<Set<string>>(
    () => new Set(activeProjectId ? [activeProjectId] : []),
  );
  const [sessionLimits, setSessionLimits] = useState<Record<string, number>>({});
  const [pendingDeletePath, setPendingDeletePath] = useState<string | null>(null);
  const [deletingSessionPath, setDeletingSessionPath] = useState<string | null>(null);
  const [messageSearch, setMessageSearch] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState<Record<string, boolean>>({});
  const searchInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const focusSearch = () => {
      if (!openSidebar) void appStore.toggleSidebar();
      requestAnimationFrame(() => searchInput.current?.focus());
    };
    window.addEventListener("pi:search-chats", focusSearch);
    return () => window.removeEventListener("pi:search-chats", focusSearch);
  }, [openSidebar]);

  useEffect(() => {
    if (!activeProjectId) return;
    setExpandedProjectIds((current) => {
      if (current.has(activeProjectId)) return current;
      const next = new Set(current);
      next.add(activeProjectId);
      return next;
    });
  }, [activeProjectId]);

  useEffect(() => {
    for (const project of projects) {
      const runtime = runtimes[project.id];
      if (
        expandedProjectIds.has(project.id) &&
        runtime &&
        !runtime.sessionsLoaded &&
        !runtime.sessionsLoading &&
        !runtime.sessionsError
      ) {
        void appStore.refreshSessions(project.id);
      }
    }
  }, [expandedProjectIds, projects, runtimes]);

  async function chooseProject() {
    const selected = await open({ directory: true, multiple: false, title: "Open a project" });
    if (typeof selected === "string") setPendingPath(selected);
  }

  function toggleProject(projectId: string) {
    setExpandedProjectIds((current) => {
      const next = new Set(current);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }

  async function selectProject(projectId: string) {
    setExpandedProjectIds((current) => new Set(current).add(projectId));
    await appStore.selectProject(projectId);
  }

  async function createSession(projectId: string) {
    if (projectId !== activeProjectId) await appStore.selectProject(projectId);
    await appStore.newSession(projectId);
  }

  async function openSession(projectId: string, sessionPath: string) {
    await appStore.openSession(projectId, sessionPath);
  }

  async function trashSession(projectId: string, sessionPath: string) {
    setDeletingSessionPath(sessionPath);
    try {
      await desktop.trashSession(projectId, sessionPath);
      await appStore.refreshSessions(projectId);
      setPendingDeletePath(null);
    } finally {
      setDeletingSessionPath(null);
    }
  }

  return (
    <>
      <aside className="sidebar" data-open={openSidebar} aria-hidden={!openSidebar}>
        <div className="sidebar-brand">
          <span className="sidebar-wordmark">π_</span>
          <span>pi</span>
          <span className="sidebar-brand-mode">desktop</span>
          <Button
            variant="ghost"
            size="compact"
            aria-label="Open project"
            title="Open project"
            onClick={() => void chooseProject()}
          >
            <FolderPlus size={14} />
          </Button>
        </div>

        {projects.length > 0 && (
          <label className="sidebar-search">
            <Search size={12} />
            <input
              ref={searchInput}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && query.trim().length >= 2) {
                  event.preventDefault();
                  setMessageSearch(query.trim());
                }
                if (event.key === "Escape") {
                  setQuery("");
                  setMessageSearch(null);
                }
              }}
              placeholder="Search · Enter searches messages"
              aria-label="Search sessions"
              title="Filter chat titles; press Enter to search message text"
            />
          </label>
        )}

        {messageSearch && activeProject && (
          <SessionSearchResults
            projectId={activeProject.id}
            projectName={activeProject.name}
            query={messageSearch}
            onClose={() => setMessageSearch(null)}
          />
        )}

        <div className="project-list">
          {!projects.length && (
            <button type="button" className="project-empty" onClick={() => void chooseProject()}>
              <FolderPlus size={15} />
              <strong>Open a project</strong>
              <span>Projects and their Pi sessions will appear here.</span>
            </button>
          )}

          {projects.map((project) => {
            const runtime = runtimes[project.id];
            const expanded = expandedProjectIds.has(project.id);
            const organized = organizeSessions(
              runtime?.sessions ?? [],
              chatMarks?.[project.id],
              Boolean(showArchived[project.id] || query.trim()),
            );
            const filteredSessions = organized.sessions.filter((session) =>
              matchesSession(session, query),
            );
            const limit = sessionLimits[project.id] ?? INITIAL_SESSION_LIMIT;
            const visibleSessions = filteredSessions.slice(0, limit);
            const sessionChanging = Boolean(
              runtime?.sessionSwitchingTo || runtime?.sessionTransitionPending,
            );

            return (
              <section
                className="project-group"
                data-active={project.id === activeProjectId}
                key={project.id}
              >
                <div className="project-row">
                  <button
                    type="button"
                    className="project-toggle"
                    aria-label={`${expanded ? "Collapse" : "Expand"} ${project.name}`}
                    aria-expanded={expanded}
                    onClick={() => toggleProject(project.id)}
                  >
                    <ChevronRight size={13} />
                  </button>
                  <button
                    type="button"
                    className="project-row-main"
                    aria-label={`Select project ${project.name}`}
                    onClick={() => void selectProject(project.id)}
                  >
                    <span className="project-icon">
                      <Folder size={13} />
                    </span>
                    <span className="project-copy">
                      <strong>{project.name}</strong>
                      <small>{project.path}</small>
                    </span>
                    {runtime?.connection === "starting" ? (
                      <LoaderCircle className="spin" size={12} />
                    ) : (
                      <span
                        className={`run-dot ${
                          runtime?.isStreaming || Object.keys(runtime?.sessionActivity ?? {}).length
                            ? "active"
                            : ""
                        }`}
                      />
                    )}
                  </button>
                  <Button
                    className="project-open-terminal"
                    variant="ghost"
                    size="compact"
                    aria-label={`Open terminal in ${project.name}`}
                    title="Open terminal here"
                    onClick={() => void terminalStore.newTab(project.id)}
                  >
                    <SquareTerminal size={13} />
                  </Button>
                  <Button
                    className="project-new-session"
                    variant="ghost"
                    size="compact"
                    aria-label={`New session in ${project.name}`}
                    title={
                      sessionChanging
                        ? "A session change is already queued"
                        : `New session in ${project.name}`
                    }
                    disabled={sessionChanging}
                    onClick={() => void createSession(project.id)}
                  >
                    {sessionChanging ? (
                      <LoaderCircle className="spin" size={13} />
                    ) : (
                      <MessageSquarePlus size={13} />
                    )}
                  </Button>
                </div>

                {expanded && (
                  <div className="project-sessions">
                    {runtime?.sessionsLoading && !runtime.sessionsLoaded && (
                      <div className="sidebar-loading">
                        <LoaderCircle className="spin" size={12} /> Loading sessions
                      </div>
                    )}

                    {!runtime?.sessionsLoading && runtime?.sessionsError && (
                      <button
                        type="button"
                        className="session-retry"
                        onClick={() => void appStore.refreshSessions(project.id)}
                      >
                        Retry loading sessions
                      </button>
                    )}

                    {runtime?.sessionsLoaded && !filteredSessions.length && (
                      <button
                        type="button"
                        className="session-empty"
                        disabled={Boolean(query.trim())}
                        onClick={() => void createSession(project.id)}
                      >
                        {query.trim() ? "No matching sessions" : "Start a new session"}
                      </button>
                    )}

                    {visibleSessions.map((session) => {
                      const title = sessionTitle(session);
                      const selected = project.id === activeProjectId && session.isActive;
                      const activity =
                        selected && runtime?.isStreaming
                          ? "running"
                          : runtime?.sessionActivity[session.id];
                      return (
                        <SessionRow
                          key={session.path}
                          projectId={project.id}
                          session={session}
                          title={title}
                          selected={selected}
                          activity={activity}
                          sessionChanging={sessionChanging}
                          pinned={organized.isPinned(session)}
                          archived={organized.isArchived(session)}
                          confirmingDelete={pendingDeletePath === session.path}
                          deleting={deletingSessionPath === session.path}
                          onOpen={() => void openSession(project.id, session.path)}
                          onRequestDelete={() => setPendingDeletePath(session.path)}
                          onCancelDelete={() => setPendingDeletePath(null)}
                          onConfirmDelete={() => void trashSession(project.id, session.path)}
                        />
                      );
                    })}

                    {filteredSessions.length > visibleSessions.length && (
                      <button
                        type="button"
                        className="session-more-results"
                        onClick={() =>
                          setSessionLimits((current) => ({
                            ...current,
                            [project.id]: limit + INITIAL_SESSION_LIMIT,
                          }))
                        }
                      >
                        Show {Math.min(INITIAL_SESSION_LIMIT, filteredSessions.length - limit)} more
                      </button>
                    )}

                    {organized.archivedCount > 0 && !query.trim() && (
                      <button
                        type="button"
                        className="session-more-results session-archived-toggle"
                        aria-expanded={Boolean(showArchived[project.id])}
                        onClick={() =>
                          setShowArchived((current) => ({
                            ...current,
                            [project.id]: !current[project.id],
                          }))
                        }
                      >
                        <span className="session-prefix" aria-hidden>
                          {showArchived[project.id] ? "-" : "+"}
                        </span>
                        {showArchived[project.id]
                          ? "Hide archived"
                          : `Show archived (${organized.archivedCount})`}
                      </button>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>

        <div className="sidebar-footer">
          {activeProject ? (
            <div className="trust-state" title="Project trust controls project-local Pi resources">
              {activeProject.trusted ? <ShieldCheck size={13} /> : <ShieldOff size={13} />}
              <span>{activeProject.trusted ? "Trusted" : "Restricted"}</span>
              <small>{activeProject.name}</small>
            </div>
          ) : (
            <span />
          )}
          <Button
            variant="ghost"
            size="compact"
            aria-label="Settings"
            title="Settings"
            onClick={() => appStore.setSettingsOpen(true)}
          >
            <Settings size={15} />
          </Button>
        </div>
      </aside>

      <Dialog open={Boolean(pendingPath)} onOpenChange={(open) => !open && setPendingPath(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Trust this project?</DialogTitle>
            <DialogDescription>
              Pi can load project-local settings, extensions, prompts, and packages from this
              folder. Trust does not change Pi tool execution or add a separate approval layer.
            </DialogDescription>
          </DialogHeader>
          <div className="trust-path">{pendingPath}</div>
          <div className="dialog-actions">
            <Button
              onClick={() => {
                if (pendingPath) void appStore.addProject(pendingPath, false);
                setPendingPath(null);
              }}
            >
              Open restricted
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                if (pendingPath) void appStore.addProject(pendingPath, true);
                setPendingPath(null);
              }}
            >
              Trust and open
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
