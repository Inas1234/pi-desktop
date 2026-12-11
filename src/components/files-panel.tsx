import { useVirtualizer } from "@tanstack/react-virtual";
import { Copy, ExternalLink, FileSearch, Pencil, RefreshCw, Save, X } from "lucide-react";
import {
  type KeyboardEvent,
  memo,
  useEffect,
  useLayoutEffect,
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
  completedToolSignature,
  highlightLine,
  type Language,
  languageFor,
} from "@/lib/changes";
import { qolDesktop } from "@/lib/qol-bridge";
import type { FileMention, ProjectRecord, ProjectRuntime } from "@/lib/types";
import { appStore } from "@/stores/app-store";
import { filesStore, type OpenFile, useFilesStore } from "@/stores/files-store";

/**
 * The dock's Files tab: a light viewer and editor for project files. View mode is a virtualized,
 * syntax-light listing; edit mode is a plain textarea, so large files stay cheap. Reads and
 * writes go through Rust, which validates every path.
 */

const ROW_HEIGHT = 18;

function fileName(path: string) {
  return path.split("/").at(-1) ?? path;
}

function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

interface FilesPanelProps {
  project: ProjectRecord;
  runtime: ProjectRuntime;
}

export function FilesPanel({ project, runtime }: FilesPanelProps) {
  const state = useFilesStore((value) => value);
  const own = state.projectId === project.id;
  const files = own ? state.files : [];
  const current = own ? files.find((file) => file.path === state.active) : undefined;
  const [pendingClose, setPendingClose] = useState<OpenFile | null>(null);

  // Re-read the showing file when a Pi tool that edits files finishes, and when the run settles
  // (a shell command may have changed it). Nothing runs while the tab is not showing.
  const signature = useMemo(() => completedToolSignature(runtime.messages), [runtime.messages]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: snapshot messages per completed tool
  const stableMessages = useMemo(() => runtime.messages, [signature]);
  const touched = useMemo(
    () => chatFileChanges(stableMessages, project.path).map((change) => change.path),
    [stableMessages, project.path],
  );
  const firstSignature = useRef(signature);
  useEffect(() => {
    if (firstSignature.current === signature) return;
    firstSignature.current = signature;
    void filesStore.refreshIfTouched(project.id, touched);
  }, [signature, touched, project.id]);
  const wasSettled = useRef(runtime.isSettled);
  useEffect(() => {
    if (runtime.isSettled && !wasSettled.current)
      void filesStore.refreshIfTouched(project.id, null);
    wasSettled.current = runtime.isSettled;
  }, [runtime.isSettled, project.id]);
  // Opening the tab shows the file as it is now.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per mount
  useEffect(() => {
    void filesStore.refreshIfTouched(project.id, null);
  }, []);

  // A file opened from chat may land past the end of a crowded strip; keep its tab visible.
  const tabsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!state.active) return;
    tabsRef.current
      ?.querySelector('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [state.active]);

  function requestClose(file: OpenFile) {
    if (file.dirty) setPendingClose(file);
    else filesStore.close(file.path);
  }

  const showQuickOpen = state.quickOpen || files.length === 0;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Ctrl+S anywhere in the tab saves
    <div
      className="files-panel"
      onKeyDown={(event) => {
        if (event.ctrlKey && event.key.toLowerCase() === "s" && !event.defaultPrevented) {
          event.preventDefault();
          void filesStore.save();
        }
      }}
    >
      <div className="files-toolbar">
        <Button
          variant="ghost"
          size="compact"
          aria-label="Open a file"
          title="Open a file (Ctrl+P)"
          onClick={() => filesStore.requestQuickOpen()}
        >
          <FileSearch size={13} aria-hidden="true" />
        </Button>
        <div ref={tabsRef} className="files-tabs" role="tablist" aria-label="Open files">
          {files.map((file) => (
            <div
              key={file.path}
              className="files-tab"
              data-active={file.path === state.active || undefined}
            >
              <button
                type="button"
                role="tab"
                aria-selected={file.path === state.active}
                title={file.path}
                onClick={() => void filesStore.setActive(file.path)}
              >
                <span className="files-tab-name">{fileName(file.path)}</span>
                {file.dirty && (
                  <span className="files-dirty" role="img" aria-label="unsaved edits">
                    ●
                  </span>
                )}
              </button>
              <button
                type="button"
                className="files-tab-close"
                aria-label={`Close ${fileName(file.path)}`}
                title="Close"
                onClick={() => requestClose(file)}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
        {current && <FileActions project={project} file={current} editing={state.editing} />}
      </div>
      {showQuickOpen && (
        <QuickOpen
          projectId={project.id}
          dismissible={files.length > 0}
          onClose={() => filesStore.closeQuickOpen()}
        />
      )}
      {current?.conflict && (
        <div className="files-conflict" role="alert">
          <span>Pi changed this file on disk.</span>
          <Button variant="ghost" size="sm" onClick={() => void filesStore.reload()}>
            Reload
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void filesStore.overwrite()}>
            Overwrite
          </Button>
        </div>
      )}
      {current && (
        <FileBody key={current.path} project={project} file={current} editing={state.editing} />
      )}
      <Dialog open={pendingClose !== null} onOpenChange={(open) => !open && setPendingClose(null)}>
        <DialogContent className="files-close-dialog" showClose={false}>
          <DialogHeader>
            <DialogTitle>
              Save changes to {pendingClose ? fileName(pendingClose.path) : ""}?
            </DialogTitle>
            <DialogDescription>Your edits are lost if you don't save them.</DialogDescription>
          </DialogHeader>
          <div className="dialog-actions">
            <Button variant="ghost" onClick={() => setPendingClose(null)}>
              Cancel
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                if (pendingClose) filesStore.close(pendingClose.path);
                setPendingClose(null);
              }}
            >
              Discard
            </Button>
            <Button
              onClick={async () => {
                const file = pendingClose;
                setPendingClose(null);
                if (!file) return;
                await filesStore.setActive(file.path);
                await filesStore.save();
                const saved = filesStore.getState().files.find((entry) => entry.path === file.path);
                if (saved && !saved.dirty) filesStore.close(file.path);
              }}
            >
              Save
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function FileActions({
  project,
  file,
  editing,
}: {
  project: ProjectRecord;
  file: OpenFile;
  editing: boolean;
}) {
  const editable = isEditable(file);
  return (
    <div className="files-actions">
      {editable && (
        <Button
          variant="ghost"
          size="sm"
          aria-pressed={editing}
          title={editing ? "Stop editing (Esc)" : "Edit"}
          onClick={() => filesStore.setEditing(!editing)}
        >
          <Pencil size={12} aria-hidden="true" />
          <span>{editing ? "Editing" : "Edit"}</span>
        </Button>
      )}
      {file.dirty && (
        <Button
          variant="ghost"
          size="compact"
          aria-label="Save"
          title="Save (Ctrl+S)"
          onClick={() => void filesStore.save()}
        >
          <Save size={13} aria-hidden="true" />
        </Button>
      )}
      <Button
        variant="ghost"
        size="compact"
        aria-label="Reload from disk"
        title={file.dirty ? "Reload from disk (discards your edits)" : "Reload from disk"}
        onClick={() => void filesStore.reload()}
      >
        <RefreshCw size={12} aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="compact"
        aria-label="Copy path"
        title="Copy path"
        onClick={() => void navigator.clipboard.writeText(file.path)}
      >
        <Copy size={12} aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="compact"
        aria-label="Open in editor"
        title="Open in VS Code or the default app"
        onClick={() =>
          void desktop
            .openChangedFile(project.id, file.path)
            .catch((cause) => appStore.showError(errorText(cause)))
        }
      >
        <ExternalLink size={12} aria-hidden="true" />
      </Button>
    </div>
  );
}

function QuickOpen({
  projectId,
  dismissible,
  onClose,
}: {
  projectId: string;
  dismissible: boolean;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<FileMention[]>([]);
  const [selected, setSelected] = useState(0);
  const request = useRef(0);
  const input = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    input.current?.focus();
  }, []);

  useEffect(() => {
    const id = ++request.current;
    // Rust caches the bounded project walk, so a search per keystroke stays cheap.
    void qolDesktop
      .searchProjectFiles(projectId, query, 30)
      .then((found) => {
        if (id !== request.current) return;
        setResults(found.filter((entry) => !entry.isDir));
        setSelected(0);
      })
      .catch(() => {
        if (id === request.current) setResults([]);
      });
  }, [projectId, query]);

  function choose(path: string) {
    void filesStore.openFile(projectId, path);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!results.length) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setSelected((value) => (value + step + results.length) % results.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const target = results[selected];
      if (target) choose(target.path);
    } else if (event.key === "Escape" && dismissible) {
      event.preventDefault();
      onClose();
    }
  }

  return (
    <div className="files-quick-open">
      <input
        ref={input}
        className="files-quick-input"
        role="combobox"
        aria-expanded={results.length > 0}
        aria-controls="files-quick-results"
        aria-activedescendant={results[selected] ? `files-quick-${selected}` : undefined}
        aria-label="Find a file by name"
        placeholder="Find a file by name"
        spellCheck={false}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <div id="files-quick-results" className="files-quick-results" role="listbox">
        {results.map((entry, index) => (
          <div
            key={entry.path}
            id={`files-quick-${index}`}
            role="option"
            tabIndex={-1}
            aria-selected={index === selected}
            className="files-quick-item"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => choose(entry.path)}
            onKeyDown={() => undefined}
          >
            <span className="files-quick-name">{fileName(entry.path)}</span>
            <span className="files-quick-path">{entry.path}</span>
          </div>
        ))}
        {query && results.length === 0 && <p className="files-quick-empty">No matching files</p>}
        {!query && !dismissible && (
          <p className="files-quick-empty">
            Find a file by name, or click a file path in the chat to open it here.
          </p>
        )}
      </div>
    </div>
  );
}

function isEditable(file: OpenFile): boolean {
  return file.file?.kind === "text" && !file.file.tooLarge && file.file.lineEnding !== "mixed";
}

/** Set when Esc leaves the editor, so the view that replaces it takes focus and a second Esc
 * reaches the dock instead of the document body. */
let focusViewOnMount = false;

function FileBody({
  project,
  file,
  editing,
}: {
  project: ProjectRecord;
  file: OpenFile;
  editing: boolean;
}) {
  const data = file.file;
  if (!data) return <p className="dock-state">Loading {fileName(file.path)}…</p>;
  if (data.kind === "image") {
    if (data.tooLarge)
      return (
        <FileNotice project={project} path={file.path} reason="This image is larger than 20 MB." />
      );
    return <ImageView projectId={project.id} path={file.path} bytes={data.bytes} />;
  }
  if (data.kind === "binary") {
    return (
      <FileNotice
        project={project}
        path={file.path}
        reason="This file isn't text, so it can't be shown here."
      />
    );
  }
  if (data.tooLarge) {
    return (
      <FileNotice
        project={project}
        path={file.path}
        reason="This file is larger than 2 MB, too large to show here."
      />
    );
  }
  const text = file.draft ?? data.content;
  if (text === null) return <p className="dock-state">Loading {fileName(file.path)}…</p>;
  const language = languageFor(file.path);
  const editable = isEditable(file);
  if (editing && editable) return <FileEditor text={text} />;
  return (
    <>
      {data.lineEnding === "mixed" && (
        <p className="files-note">
          This file has mixed line endings, so it is read-only here to keep them as they are.
        </p>
      )}
      <FileView
        text={text}
        language={language}
        line={file.line}
        reveal={file.reveal}
        editable={editable}
      />
    </>
  );
}

function FileNotice({
  project,
  path,
  reason,
}: {
  project: ProjectRecord;
  path: string;
  reason: string;
}) {
  return (
    <div className="dock-state files-notice">
      <p>{reason}</p>
      <Button
        variant="ghost"
        size="sm"
        onClick={() =>
          void desktop
            .openChangedFile(project.id, path)
            .catch((cause) => appStore.showError(errorText(cause)))
        }
      >
        <ExternalLink size={12} aria-hidden="true" /> Open externally
      </Button>
    </div>
  );
}

function ImageView({ projectId, path, bytes }: { projectId: string; path: string; bytes: number }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let revoked = false;
    let objectUrl: string | null = null;
    desktop
      .readProjectImage(projectId, path)
      .then((buffer) => {
        if (revoked) return;
        objectUrl = URL.createObjectURL(new Blob([buffer]));
        setUrl(objectUrl);
      })
      .catch((cause) => !revoked && setError(errorText(cause)));
    return () => {
      revoked = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [projectId, path]);
  if (error) return <p className="dock-state">{error}</p>;
  return (
    <div className="files-image">
      {url && <img src={url} alt={fileName(path)} />}
      <span className="files-image-meta">{(bytes / 1024).toFixed(1)} KB</span>
    </div>
  );
}

const Line = memo(function Line({ text, language }: { text: string; language: Language }) {
  const tokens = highlightLine(text, language);
  return (
    <code className="files-code">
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
});

function FileView({
  text,
  language,
  line,
  reveal,
  editable,
}: {
  text: string;
  language: Language;
  line: number | null;
  reveal: number;
  editable: boolean;
}) {
  const lines = useMemo(() => text.split("\n"), [text]);
  const scrollRef = useRef<HTMLElement>(null);
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 24,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: reveal re-runs a repeated request
  useLayoutEffect(() => {
    if (line && line > 0)
      virtualizer.scrollToIndex(Math.min(line, lines.length) - 1, { align: "center" });
  }, [line, reveal]);
  const gutter = `${String(lines.length).length + 1}ch`;
  useLayoutEffect(() => {
    if (!focusViewOnMount) return;
    focusViewOnMount = false;
    scrollRef.current?.focus();
  }, []);

  return (
    <section
      ref={scrollRef}
      className="files-view"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: lets keyboard users scroll the file
      tabIndex={0}
      aria-label="File contents"
      onDoubleClick={() => editable && filesStore.setEditing(true)}
    >
      <div className="files-canvas" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => (
          <div
            key={item.key}
            className="files-row"
            data-target={item.index + 1 === line || undefined}
            style={{ transform: `translateY(${item.start}px)` }}
          >
            <span className="files-num" style={{ width: gutter }}>
              {item.index + 1}
            </span>
            <Line text={lines[item.index]} language={language} />
          </div>
        ))}
      </div>
    </section>
  );
}

function countLines(text: string) {
  let count = 1;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    count += 1;
  }
  return count;
}

function FileEditor({ text }: { text: string }) {
  const area = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const lineCount = useMemo(() => countLines(text), [text]);
  const numbers = useMemo(
    () => Array.from({ length: lineCount }, (_, index) => index + 1).join("\n"),
    [lineCount],
  );

  useLayoutEffect(() => {
    area.current?.focus();
  }, []);

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape") {
      // Leave edit mode first; a second Esc closes the dock.
      event.preventDefault();
      focusViewOnMount = true;
      filesStore.setEditing(false);
    } else if (event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      event.currentTarget.setRangeText(
        "  ",
        event.currentTarget.selectionStart,
        event.currentTarget.selectionEnd,
        "end",
      );
      filesStore.setDraft(event.currentTarget.value);
    } else if (event.key.toLowerCase() === "s" && event.ctrlKey) {
      event.preventDefault();
      void filesStore.save();
    }
  }

  return (
    <div className="files-editor">
      <div ref={gutterRef} className="files-editor-gutter" aria-hidden="true">
        {numbers}
      </div>
      <textarea
        ref={area}
        className="files-editor-text"
        aria-label="Edit file"
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        wrap="off"
        value={text}
        onChange={(event) => filesStore.setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        onScroll={(event) => {
          if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop;
        }}
      />
    </div>
  );
}
