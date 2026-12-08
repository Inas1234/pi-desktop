import { useVirtualizer } from "@tanstack/react-virtual";
import { Columns2, Copy, ExternalLink, RefreshCw, Rows2, Undo2, X } from "lucide-react";
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { desktop } from "@/lib/bridge";
import {
  chatFileChanges,
  chatFilePatch,
  completedToolSignature,
  type DiffRow,
  highlightLine,
  type Language,
  languageFor,
  parsePatch,
  pathKey,
  toSplitRows,
} from "@/lib/changes";
import type {
  ChangeStatus,
  ChangesReport,
  FileDiff,
  ProjectRecord,
  ProjectRuntime,
} from "@/lib/types";
import { errorMessage } from "@/lib/utils";
import { appStore } from "@/stores/app-store";

export const DIFF_ROW_HEIGHT = 18;

type ViewMode = "unified" | "split";
type Scope = "all" | "chat";
type EntryStatus = ChangeStatus | "chat";

interface ListEntry {
  path: string;
  status: EntryStatus;
  added: number | null;
  removed: number | null;
  binary: boolean;
  inChat: boolean;
  external: boolean;
}

interface DiffState {
  loading: boolean;
  diff: FileDiff | null;
  error: string | null;
}

const STATUS_LABEL: Record<EntryStatus, { letter: string; label: string }> = {
  modified: { letter: "M", label: "Modified" },
  added: { letter: "A", label: "Added" },
  deleted: { letter: "D", label: "Deleted" },
  untracked: { letter: "U", label: "Untracked" },
  conflicted: { letter: "!", label: "Conflicted" },
  typechange: { letter: "T", label: "Type changed" },
  chat: { letter: "E", label: "Edited in this chat" },
};

function displayRoot(path: string): string {
  return path.replace(/^\\\\\?\\UNC\\/, "\\\\").replace(/^\\\\\?\\/, "");
}

function absolutePath(project: ProjectRecord, entry: ListEntry): string {
  if (entry.external) return entry.path.replace(/\//g, "\\");
  const root = displayRoot(project.path).replace(/[\\/]+$/, "");
  return `${root}\\${entry.path.replace(/\//g, "\\")}`;
}

function discardDescription(status: EntryStatus): string {
  if (status === "untracked") {
    return "This file is not tracked by git. It will be moved to the Windows Recycle Bin.";
  }
  if (status === "added") {
    return "This new file will be moved to the Windows Recycle Bin and removed from the git index.";
  }
  if (status === "deleted") {
    return "The file will be restored from the last commit.";
  }
  return "The current file will be moved to the Windows Recycle Bin and the last committed version restored. You can recover the discarded content from the Recycle Bin.";
}

function splitPath(path: string): { directory: string; name: string } {
  const index = path.lastIndexOf("/");
  return index < 0
    ? { directory: "", name: path }
    : { directory: path.slice(0, index + 1), name: path.slice(index + 1) };
}

function LineCounts({ added, removed }: { added: number | null; removed: number | null }) {
  return (
    <span className="changes-counts">
      {added != null && added > 0 && <span className="changes-added">+{added}</span>}
      {removed != null && removed > 0 && <span className="changes-removed">-{removed}</span>}
    </span>
  );
}

function Code({ text, language }: { text: string; language: Language }) {
  const tokens = highlightLine(text, language);
  return (
    <code className="diff-code">
      {tokens.map((token, index) =>
        token.kind ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: tokens are positional and never reorder
          <span key={index} className={`syntax-${token.kind}`}>
            {token.text}
          </span>
        ) : (
          token.text
        ),
      )}
    </code>
  );
}

function SplitCell({ row, language }: { row: DiffRow | null; language: Language }) {
  if (!row) return <div className="diff-cell" data-kind="empty" />;
  const number = row.kind === "add" ? row.newLine : row.oldLine;
  return (
    <div className="diff-cell" data-kind={row.kind}>
      <span className="diff-num">{number ?? ""}</span>
      <span className="diff-sign" aria-hidden="true">
        {row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}
      </span>
      <Code text={row.text} language={language} />
    </div>
  );
}

export const DiffView = memo(function DiffView({
  rows,
  mode,
  language,
  label,
}: {
  rows: DiffRow[];
  mode: ViewMode;
  language: Language;
  label: string;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const split = useMemo(() => (mode === "split" ? toSplitRows(rows) : null), [rows, mode]);
  const count = split ? split.length : rows.length;
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => DIFF_ROW_HEIGHT,
    overscan: 24,
  });

  return (
    <section
      ref={scrollRef}
      className="changes-diff-scroll"
      data-mode={mode}
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: lets keyboard users scroll the diff
      tabIndex={0}
    >
      <div className="changes-diff-canvas" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => {
          const style = { transform: `translateY(${item.start}px)`, height: DIFF_ROW_HEIGHT };
          if (split) {
            const row = split[item.index];
            if (row.kind !== "pair") {
              return (
                <div key={item.key} className="diff-row" data-kind={row.kind} style={style}>
                  <span className="diff-banner">{row.text}</span>
                </div>
              );
            }
            return (
              <div key={item.key} className="diff-row diff-split" style={style}>
                <SplitCell row={row.left} language={language} />
                <SplitCell row={row.right} language={language} />
              </div>
            );
          }
          const row = rows[item.index];
          if (row.kind === "hunk" || row.kind === "note") {
            return (
              <div key={item.key} className="diff-row" data-kind={row.kind} style={style}>
                <span className="diff-banner">{row.text}</span>
              </div>
            );
          }
          return (
            <div key={item.key} className="diff-row" data-kind={row.kind} style={style}>
              <span className="diff-num">{row.oldLine ?? ""}</span>
              <span className="diff-num">{row.newLine ?? ""}</span>
              <span className="diff-sign" aria-hidden="true">
                {row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}
              </span>
              <Code text={row.text} language={language} />
            </div>
          );
        })}
      </div>
    </section>
  );
});

export function ChangesPanel({
  project,
  runtime,
}: {
  project: ProjectRecord;
  runtime: ProjectRuntime;
}) {
  const projectId = project.id;
  const panelRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const mounted = useRef(true);
  const inflight = useRef(false);
  const queued = useRef(false);
  const diffRequest = useRef(0);

  const [report, setReport] = useState<ChangesReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [diffState, setDiffState] = useState<DiffState>({
    loading: false,
    diff: null,
    error: null,
  });
  const [view, setView] = useState<ViewMode>("unified");
  const [scope, setScope] = useState<Scope>("all");
  const [pendingDiscard, setPendingDiscard] = useState<ListEntry | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  // Tool attribution only needs to change when a tool finishes, not on every streamed token.
  const signature = useMemo(() => completedToolSignature(runtime.messages), [runtime.messages]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: snapshot messages per completed tool
  const stableMessages = useMemo(() => runtime.messages, [signature]);
  const chatChanges = useMemo(
    () => chatFileChanges(stableMessages, project.path),
    [stableMessages, project.path],
  );
  const settled = runtime.isSettled;

  useEffect(() => {
    mounted.current = true;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    return () => {
      mounted.current = false;
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  const refresh = useCallback(async () => {
    if (inflight.current) {
      queued.current = true;
      return;
    }
    inflight.current = true;
    setLoading(true);
    try {
      do {
        queued.current = false;
        try {
          const next = await desktop.listChanges(projectId);
          if (mounted.current) {
            setReport(next);
            setError(null);
          }
        } catch (cause) {
          if (mounted.current) setError(errorMessage(cause));
        }
      } while (queued.current && mounted.current);
    } finally {
      inflight.current = false;
      if (mounted.current) setLoading(false);
    }
  }, [projectId]);

  // Refresh when opened and whenever a Pi tool finishes. Nothing runs while the panel is closed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: signature is the refresh trigger
  useEffect(() => {
    void refresh();
  }, [refresh, signature]);

  const wasSettled = useRef(settled);
  useEffect(() => {
    if (settled && !wasSettled.current) void refresh();
    wasSettled.current = settled;
  }, [refresh, settled]);

  const gitMode = report?.source === "git";
  const chatKeys = useMemo(
    () => new Set(chatChanges.filter((change) => !change.external).map((c) => pathKey(c.path))),
    [chatChanges],
  );

  const entries = useMemo<ListEntry[]>(() => {
    if (!report) return [];
    if (report.source === "git") {
      const all = report.files.map((file) => ({
        ...file,
        inChat: chatKeys.has(pathKey(file.path)),
        external: false,
      }));
      return scope === "chat" ? all.filter((entry) => entry.inChat) : all;
    }
    return chatChanges.map((change) => ({
      path: change.path,
      status: "chat" as const,
      added: change.added,
      removed: change.removed,
      binary: false,
      inChat: true,
      external: change.external,
    }));
  }, [report, chatChanges, chatKeys, scope]);

  const active = entries.find((entry) => entry.path === selected) ?? entries[0] ?? null;
  const activePath = active?.path ?? null;

  useEffect(() => {
    if (!gitMode || !activePath || !report) return;
    const request = diffRequest.current + 1;
    diffRequest.current = request;
    setDiffState((current) => ({ ...current, loading: true, error: null }));
    desktop
      .fileDiff(projectId, activePath)
      .then((diff) => {
        if (mounted.current && diffRequest.current === request) {
          setDiffState({ loading: false, diff, error: null });
        }
      })
      .catch((cause: unknown) => {
        if (mounted.current && diffRequest.current === request) {
          setDiffState({ loading: false, diff: null, error: errorMessage(cause) });
        }
      });
  }, [gitMode, activePath, projectId, report]);

  const chatDiff = useMemo(() => {
    if (gitMode || !activePath) return null;
    const change = chatChanges.find((item) => item.path === activePath);
    return change ? chatFilePatch(stableMessages, change) : null;
  }, [gitMode, activePath, chatChanges, stableMessages]);

  const currentDiff = gitMode && diffState.diff?.path === activePath ? diffState.diff : null;
  const patchText = gitMode ? (currentDiff?.patch ?? null) : (chatDiff?.patch ?? null);
  const rows = useMemo(() => (patchText ? parsePatch(patchText) : []), [patchText]);
  const language = useMemo(() => languageFor(activePath ?? ""), [activePath]);
  const tooLarge = gitMode ? Boolean(currentDiff?.tooLarge) : Boolean(chatDiff?.tooLarge);

  const totals = useMemo(
    () =>
      entries.reduce(
        (sum, entry) => ({
          added: sum.added + (entry.added ?? 0),
          removed: sum.removed + (entry.removed ?? 0),
        }),
        { added: 0, removed: 0 },
      ),
    [entries],
  );

  function close() {
    appStore.setChangesOpen(false);
  }

  function onPanelKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape" && !pendingDiscard && !event.defaultPrevented) {
      event.preventDefault();
      close();
    }
  }

  function onListKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    if (!entries.length) return;
    const index = Math.max(
      0,
      entries.findIndex((entry) => entry.path === activePath),
    );
    let next = index;
    if (event.key === "ArrowDown") next = Math.min(entries.length - 1, index + 1);
    else if (event.key === "ArrowUp") next = Math.max(0, index - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = entries.length - 1;
    else return;
    event.preventDefault();
    setSelected(entries[next].path);
    listRef.current?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
  }

  async function openFile(entry: ListEntry) {
    try {
      await desktop.openChangedFile(projectId, entry.path);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }

  async function copyPath(entry: ListEntry) {
    try {
      await navigator.clipboard.writeText(absolutePath(project, entry));
      setCopied(entry.path);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }

  async function confirmDiscard() {
    if (!pendingDiscard) return;
    setDiscarding(true);
    try {
      await desktop.discardFileChange(projectId, pendingDiscard.path);
      setPendingDiscard(null);
    } catch (cause) {
      setError(errorMessage(cause));
      setPendingDiscard(null);
    } finally {
      setDiscarding(false);
      void refresh();
    }
  }

  const canDiscard =
    gitMode && active && active.status !== "conflicted" && active.status !== "chat";
  const canOpen = active && !active.external && active.status !== "deleted";

  const activeParts = splitPath(active?.path ?? "");

  let body: ReactNode;
  if (!active) {
    body = null;
  } else if (gitMode && diffState.error && !currentDiff) {
    body = <div className="changes-state error">{diffState.error}</div>;
  } else if (gitMode && !currentDiff) {
    body = <div className="changes-state">Loading diff…</div>;
  } else if (tooLarge) {
    body = (
      <div className="changes-state">
        <strong>Diff too large to show</strong>
        <span>Diffs over 512 KB or 20,000 lines are not rendered to keep the app responsive.</span>
        {canOpen && (
          <Button size="sm" onClick={() => void openFile(active)}>
            <ExternalLink size={12} /> Open in editor
          </Button>
        )}
      </div>
    );
  } else if (currentDiff?.binary || active.binary) {
    body = (
      <div className="changes-state">
        <strong>Binary file</strong>
        <span>There is no text diff to show.</span>
      </div>
    );
  } else if (rows.length) {
    body = (
      <DiffView rows={rows} mode={view} language={language} label={`Diff of ${active.path}`} />
    );
  } else {
    body = (
      <div className="changes-state">
        {currentDiff?.message ??
          (gitMode ? "No line changes." : "Pi did not report the content of this change.")}
      </div>
    );
  }

  return (
    <aside
      ref={panelRef}
      className="changes-panel"
      aria-label="Changes"
      tabIndex={-1}
      onKeyDown={onPanelKeyDown}
    >
      <header className="changes-toolbar">
        <strong>changes</strong>
        <span className="changes-source">{report ? (gitMode ? "git" : "this chat") : "…"}</span>
        <LineCounts added={totals.added} removed={totals.removed} />
        <div className="changes-toolbar-actions">
          {gitMode && (
            <Button
              variant="ghost"
              size="sm"
              aria-pressed={scope === "chat"}
              title="Show only files changed by Pi in this chat"
              onClick={() => setScope((value) => (value === "all" ? "chat" : "all"))}
            >
              {scope === "chat" ? "this chat" : "all files"}
            </Button>
          )}
          <Button
            variant="ghost"
            size="compact"
            aria-label={view === "unified" ? "Show split diff" : "Show unified diff"}
            title={view === "unified" ? "Split view" : "Unified view"}
            onClick={() => setView((value) => (value === "unified" ? "split" : "unified"))}
          >
            {view === "unified" ? <Columns2 size={13} /> : <Rows2 size={13} />}
          </Button>
          <Button
            variant="ghost"
            size="compact"
            aria-label="Refresh changes"
            title="Refresh"
            disabled={loading}
            onClick={() => void refresh()}
          >
            <RefreshCw size={13} className={loading ? "spin" : undefined} />
          </Button>
          <Button
            variant="ghost"
            size="compact"
            aria-label="Close changes panel"
            title="Close (Esc)"
            onClick={close}
          >
            <X size={14} />
          </Button>
        </div>
      </header>

      {error && (
        <button
          type="button"
          className="changes-error"
          title="Dismiss"
          onClick={() => setError(null)}
        >
          <span className="changes-error-mark" aria-hidden="true">
            !
          </span>
          <span className="changes-error-text">{error}</span>
          <X size={11} aria-hidden="true" />
        </button>
      )}
      {report?.message && <div className="changes-note">{report.message}</div>}

      {!report ? (
        <div className="changes-state">Reading changes…</div>
      ) : !entries.length ? (
        <div className="changes-state">
          {gitMode
            ? scope === "chat"
              ? "None of the files Pi edited in this chat differ from git."
              : "Working tree clean."
            : "Files Pi edits or writes in this chat will appear here."}
        </div>
      ) : (
        <>
          <ul
            ref={listRef}
            className="changes-files"
            aria-label="Changed files"
            onKeyDown={onListKeyDown}
          >
            {entries.map((entry) => {
              const { directory, name } = splitPath(entry.path);
              const status = STATUS_LABEL[entry.status];
              const current = entry.path === activePath;
              return (
                <li key={entry.path}>
                  <button
                    type="button"
                    className="changes-file"
                    data-status={entry.status}
                    aria-current={current ? "true" : undefined}
                    tabIndex={current ? 0 : -1}
                    title={entry.path}
                    onClick={() => setSelected(entry.path)}
                  >
                    <span
                      className="changes-status"
                      data-status={entry.status}
                      title={status.label}
                    >
                      <span aria-hidden="true">{status.letter}</span>
                      <span className="sr-only">{status.label}</span>
                    </span>
                    <span className="changes-path">
                      <span className="changes-name">{name}</span>
                      {directory && (
                        <span className="changes-dir">
                          <span dir="ltr">{directory}</span>
                        </span>
                      )}
                    </span>
                    {gitMode && entry.inChat && (
                      <span className="changes-chat" title="Edited by Pi in this chat">
                        chat
                      </span>
                    )}
                    {entry.binary ? (
                      <span className="changes-binary">bin</span>
                    ) : (
                      <LineCounts added={entry.added} removed={entry.removed} />
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
          {report.truncated && (
            <div className="changes-note">Showing the first 1,000 changed files.</div>
          )}

          {active && (
            <div className="changes-diff">
              <div className="changes-diff-header">
                <span className="changes-diff-path" title={active.path}>
                  {activeParts.directory && (
                    <span className="changes-dir">
                      <span dir="ltr">{activeParts.directory}</span>
                    </span>
                  )}
                  <span className="changes-diff-name">{activeParts.name}</span>
                </span>
                {diffState.loading && gitMode && <RefreshCw size={11} className="spin" />}
                <div className="changes-diff-actions">
                  <Button
                    variant="ghost"
                    size="compact"
                    aria-label="Open in editor"
                    title="Open in editor"
                    disabled={!canOpen}
                    onClick={() => void openFile(active)}
                  >
                    <ExternalLink size={12} />
                  </Button>
                  <Button
                    variant="ghost"
                    size="compact"
                    aria-label={copied === active.path ? "Path copied" : "Copy path"}
                    title={copied === active.path ? "Copied" : "Copy path"}
                    onClick={() => void copyPath(active)}
                    onBlur={() => setCopied(null)}
                  >
                    <Copy size={12} />
                  </Button>
                  {canDiscard && (
                    <Button
                      variant="ghost"
                      size="compact"
                      aria-label="Discard changes"
                      title="Discard changes…"
                      onClick={() => setPendingDiscard(active)}
                    >
                      <Undo2 size={12} />
                    </Button>
                  )}
                </div>
              </div>
              {body}
            </div>
          )}
        </>
      )}

      <Dialog
        open={Boolean(pendingDiscard)}
        onOpenChange={(open) => !open && !discarding && setPendingDiscard(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Discard changes?</DialogTitle>
            <DialogDescription>
              {pendingDiscard ? discardDescription(pendingDiscard.status) : ""}
            </DialogDescription>
          </DialogHeader>
          <div className="trust-path">{pendingDiscard?.path}</div>
          <div className="dialog-actions">
            <Button disabled={discarding} onClick={() => setPendingDiscard(null)}>
              Cancel
            </Button>
            <Button variant="danger" disabled={discarding} onClick={() => void confirmDiscard()}>
              Discard changes
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </aside>
  );
}
