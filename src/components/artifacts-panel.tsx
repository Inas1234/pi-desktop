import mermaidRuntime from "@mermaid-js/tiny/dist/mermaid.tiny.js?url";
import { convertFileSrc, isTauri } from "@tauri-apps/api/core";
import { resolveResource } from "@tauri-apps/api/path";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  Copy,
  Download,
  ExternalLink,
  LoaderCircle,
} from "lucide-react";
import { lazy, type RefObject, Suspense, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  buildPreviewDocument,
  MERMAID_MESSAGE,
  SANDBOX_PERMISSIONS,
} from "@/lib/artifact-documents";
import {
  type Artifact,
  type ArtifactKind,
  type ArtifactVersion,
  baseName,
  KIND_EXTENSION,
  KIND_LABEL,
  latestPlan,
  type Plan,
  type PlanStatus,
} from "@/lib/artifacts";
import { desktop } from "@/lib/bridge";
import type { ProjectRecord, ProjectRuntime } from "@/lib/types";
import { useAppStore } from "@/stores/app-store";
import { artifactPanel, useArtifactPanel } from "@/stores/artifact-panel";

const MarkdownBody = lazy(() =>
  import("@/components/markdown-body").then((module) => ({ default: module.MarkdownBody })),
);

const MAX_RENDERED_SVG = 4 * 1024 * 1024;
const PLAN_PACKAGE_RESOURCE = "pi-extensions/pi-desktop-plan";

type ContentState =
  | { status: "loading" }
  | { status: "ready"; content: string; fromDisk: boolean }
  | { status: "error"; message: string };

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function StateError({ children }: { children: string }) {
  return (
    <div className="artifact-state" data-tone="error">
      <span className="artifact-state-mark" aria-hidden="true">
        [!]
      </span>
      <span>{children}</span>
    </div>
  );
}

function useArtifactContent(projectId: string, version: ArtifactVersion | undefined): ContentState {
  const [loaded, setLoaded] = useState<{ id: string; state: ContentState } | null>(null);
  const inline = version?.content ?? null;
  const path = version?.path ?? null;
  const id = version?.id ?? "";

  useEffect(() => {
    if (!id || inline !== null || !path) return;
    let cancelled = false;
    desktop
      .readArtifactFile(projectId, path)
      .then((file) => {
        if (!cancelled)
          setLoaded({ id, state: { status: "ready", content: file.content, fromDisk: true } });
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoaded({ id, state: { status: "error", message: errorText(error) } });
      });
    return () => {
      cancelled = true;
    };
  }, [id, inline, path, projectId]);

  if (!version) return { status: "error", message: "Nothing selected" };
  if (inline !== null) return { status: "ready", content: inline, fromDisk: false };
  if (!path) return { status: "error", message: "This artifact has no content" };
  return loaded?.id === id ? loaded.state : { status: "loading" };
}

/** The only place artifact HTML is displayed: an opaque-origin, script-only sandbox. */
export function ArtifactFrame({
  src,
  title,
  frameRef,
}: {
  src: string;
  title: string;
  frameRef?: RefObject<HTMLIFrameElement | null>;
}) {
  return (
    <iframe
      ref={frameRef}
      className="artifact-frame"
      title={title}
      src={src}
      sandbox={SANDBOX_PERMISSIONS}
      referrerPolicy="no-referrer"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'"
    />
  );
}

function SandboxedPreview({
  kind,
  content,
  title,
  dark,
  onRendered,
}: {
  kind: ArtifactKind;
  content: string;
  title: string;
  dark: boolean;
  onRendered: (svg: string | null) => void;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [staged, setStaged] = useState<{ src: string } | { error: string } | null>(null);

  useEffect(() => {
    if (!isTauri()) {
      setStaged({ error: "Previews run in the Pi Desktop app." });
      return;
    }
    const document = buildPreviewDocument(kind, content, {
      dark,
      mermaidUrl: new URL(mermaidRuntime, window.location.href).href,
    });
    if (!document) return;
    let cancelled = false;
    let token: string | null = null;
    setStaged(null);
    onRendered(null);
    desktop
      .stageArtifact(document)
      .then((value) => {
        token = value;
        if (cancelled) void desktop.releaseArtifact(value);
        else setStaged({ src: convertFileSrc(value, "pi-artifact") });
      })
      .catch((error: unknown) => {
        if (!cancelled) setStaged({ error: errorText(error) });
      });
    return () => {
      cancelled = true;
      if (token) void desktop.releaseArtifact(token);
    };
  }, [kind, content, dark, onRendered]);

  useEffect(() => {
    if (kind !== "mermaid") return;
    function receive(event: MessageEvent) {
      if (event.source !== frameRef.current?.contentWindow) return;
      const data = event.data as { type?: unknown; svg?: unknown } | null;
      if (!data || data.type !== MERMAID_MESSAGE) return;
      onRendered(
        typeof data.svg === "string" && data.svg.length <= MAX_RENDERED_SVG ? data.svg : null,
      );
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [kind, onRendered]);

  if (!staged)
    return (
      <div className="artifact-state" role="status">
        <LoaderCircle className="spin" size={12} aria-hidden="true" />
        <span>Preparing preview</span>
      </div>
    );
  if ("error" in staged) return <StateError>{staged.error}</StateError>;
  return <ArtifactFrame src={staged.src} title={`${title} preview`} frameRef={frameRef} />;
}

function ArtifactViewer({
  projectId,
  artifact,
  version,
}: {
  projectId: string;
  artifact: Artifact;
  version: ArtifactVersion;
}) {
  const theme = useAppStore((value) => value.settings.theme);
  const dark = useMemo(
    () => theme === "dark" || document.documentElement.classList.contains("dark"),
    [theme],
  );
  const content = useArtifactContent(projectId, version);
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [renderedSvg, setRenderedSvg] = useState<string | null>(null);
  const [status, setStatus] = useState<{ text: string; failed: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  const index = artifact.versions.findIndex((entry) => entry.id === version.id);
  const ready = content.status === "ready" ? content.content : null;
  const fileName = version.path ? baseName(version.path) : version.title;

  async function run(label: string, action: () => Promise<unknown>) {
    setStatus(null);
    try {
      await action();
    } catch (error) {
      setStatus({ text: `${label} failed: ${errorText(error)}`, failed: true });
    }
  }

  function exportable(): { content: string; extension: string } | null {
    if (!ready) return null;
    if (version.kind === "mermaid")
      return renderedSvg ? { content: renderedSvg, extension: "svg" } : null;
    return { content: ready, extension: KIND_EXTENSION[version.kind] };
  }

  const external = exportable();

  return (
    <>
      <div className="artifact-toolbar">
        <div className="artifact-toolbar-group">
          {/* biome-ignore lint/a11y/useSemanticElements: a fieldset would add form semantics to a view switch */}
          <div className="artifact-mode" role="group" aria-label="View">
            <button
              type="button"
              aria-label="Show preview"
              aria-pressed={mode === "preview"}
              onClick={() => setMode("preview")}
            >
              Preview
            </button>
            <button
              type="button"
              aria-label="Show source"
              aria-pressed={mode === "source"}
              onClick={() => setMode("source")}
            >
              Source
            </button>
          </div>
          {artifact.versions.length > 1 && (
            <div className="artifact-versions">
              <Button
                variant="ghost"
                size="compact"
                aria-label="Previous version"
                disabled={index <= 0}
                onClick={() => artifactPanel.select(artifact.key, artifact.versions[index - 1]?.id)}
              >
                <ChevronLeft size={13} aria-hidden="true" />
              </Button>
              <span aria-live="polite">
                v{index + 1}/{artifact.versions.length}
              </span>
              <Button
                variant="ghost"
                size="compact"
                aria-label="Next version"
                disabled={index >= artifact.versions.length - 1}
                onClick={() => artifactPanel.select(artifact.key, artifact.versions[index + 1]?.id)}
              >
                <ChevronRight size={13} aria-hidden="true" />
              </Button>
            </div>
          )}
        </div>
        <div className="artifact-actions">
          <Button
            variant="ghost"
            size="compact"
            aria-label="Copy source"
            title="Copy source"
            disabled={!ready}
            onClick={() =>
              void run("Copy", async () => {
                if (!ready) return;
                await navigator.clipboard.writeText(ready);
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1_200);
              })
            }
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </Button>
          <Button
            variant="ghost"
            size="compact"
            aria-label="Save as"
            title="Save as…"
            disabled={!ready}
            onClick={() =>
              void run("Save", async () => {
                if (!ready) return;
                const saved = await desktop.saveArtifact(
                  ready,
                  fileName,
                  KIND_EXTENSION[version.kind],
                );
                if (saved) setStatus({ text: `Saved to ${saved}`, failed: false });
              })
            }
          >
            <Download size={13} />
          </Button>
          <Button
            variant="ghost"
            size="compact"
            aria-label="Open in browser"
            title={
              version.kind === "mermaid" && !renderedSvg
                ? "Available once the diagram renders"
                : "Open in browser"
            }
            disabled={!external}
            onClick={() =>
              void run("Open", async () => {
                if (external)
                  await desktop.openArtifactExternal(external.content, external.extension);
              })
            }
          >
            <ExternalLink size={13} />
          </Button>
        </div>
      </div>
      <div className="artifact-body" data-mode={mode}>
        {content.status === "loading" && (
          <div className="artifact-state" role="status">
            <LoaderCircle className="spin" size={12} aria-hidden="true" />
            <span>Reading {fileName}</span>
          </div>
        )}
        {content.status === "error" && <StateError>{content.message}</StateError>}
        {ready !== null &&
          (mode === "source" ? (
            <pre className="artifact-source">{ready}</pre>
          ) : version.kind === "markdown" ? (
            <div className="artifact-markdown message-body">
              <Suspense fallback={<pre className="artifact-source">{ready}</pre>}>
                <MarkdownBody>{ready}</MarkdownBody>
              </Suspense>
            </div>
          ) : (
            <SandboxedPreview
              kind={version.kind}
              content={ready}
              title={version.title}
              dark={dark}
              onRendered={setRenderedSvg}
            />
          ))}
      </div>
      {(status || (content.status === "ready" && content.fromDisk)) && (
        <div
          className="artifact-footer"
          aria-live="polite"
          data-tone={status?.failed ? "error" : undefined}
        >
          {status?.failed && (
            <span className="artifact-state-mark" aria-hidden="true">
              [!]
            </span>
          )}
          <span>{status?.text ?? `Showing the current file on disk: ${version.path}`}</span>
        </div>
      )}
    </>
  );
}

const PLAN_MARK: Record<PlanStatus, string> = {
  completed: "[x]",
  in_progress: "[~]",
  pending: "[ ]",
  cancelled: "[-]",
};

const PLAN_LABEL: Record<PlanStatus, string> = {
  completed: "completed",
  in_progress: "in progress",
  pending: "pending",
  cancelled: "cancelled",
};

export function PlanView({ plan, projectId }: { plan: Plan | null; projectId: string }) {
  const [install, setInstall] = useState<
    { state: "idle" } | { state: "running" } | { state: "done"; message: string }
  >({ state: "idle" });

  if (!plan) {
    return (
      <div className="artifact-empty">
        <p className="artifact-empty-title">No plan yet.</p>
        <p>
          When Pi tracks multi-step work with a todo tool (<code>todo_write</code>,{" "}
          <code>todo</code>, <code>update_plan</code> and similar), the latest list appears here as
          a live checklist.
        </p>
        {isTauri() && (
          <>
            <p>
              Pi Desktop ships a small Pi extension that adds a <code>todo_write</code> tool.
            </p>
            <Button
              size="sm"
              disabled={install.state === "running"}
              onClick={() => {
                setInstall({ state: "running" });
                void resolveResource(PLAN_PACKAGE_RESOURCE)
                  .then((source) =>
                    desktop.runPiPackageOperation(
                      projectId,
                      { kind: "install", source, scope: "user" },
                      () => undefined,
                    ),
                  )
                  .then((result) =>
                    setInstall({
                      state: "done",
                      message: result.warnings[0] ?? "Installed. Pi reloaded with the plan tool.",
                    }),
                  )
                  .catch((error: unknown) =>
                    setInstall({ state: "done", message: `Install failed: ${errorText(error)}` }),
                  );
              }}
            >
              {install.state === "running" && (
                <LoaderCircle className="spin" size={12} aria-hidden="true" />
              )}
              Install plan tool (user scope)
            </Button>
            {install.state === "done" && <p role="status">{install.message}</p>}
          </>
        )}
      </div>
    );
  }
  const done = plan.items.filter((item) => item.status === "completed").length;
  return (
    <div className="plan-view">
      <div className="plan-summary">
        <span>
          {done}/{plan.items.length} completed
        </span>
        {plan.updating && (
          <span className="plan-updating">
            <LoaderCircle className="spin" size={11} aria-hidden="true" /> updating
          </span>
        )}
      </div>
      <ol className="plan-list" aria-label="Plan">
        {plan.items.map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: plan items have no stable identity
          <li key={index} data-status={item.status}>
            <span className="plan-mark" aria-hidden="true">
              {PLAN_MARK[item.status]}
            </span>
            <span className="plan-text">{item.text}</span>
            <span className="sr-only">, {PLAN_LABEL[item.status]}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function ArtifactsPanel({
  project,
  runtime,
  artifacts,
}: {
  project: ProjectRecord;
  runtime: ProjectRuntime;
  artifacts: Artifact[];
}) {
  const panel = useArtifactPanel((value) => value);
  const plan = useMemo(() => latestPlan(runtime.messages), [runtime.messages]);
  const artifact = artifacts.find((entry) => entry.key === panel.selectedKey) ?? artifacts[0];
  const version =
    artifact?.versions.find((entry) => entry.id === panel.selectedVersionId) ??
    artifact?.versions.at(-1);

  return (
    <div className="artifacts-panel">
      <div className="artifacts-header">
        <div
          className="artifacts-tabs"
          role="tablist"
          aria-label="Artifacts"
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const next = panel.tab === "artifacts" ? "plan" : "artifacts";
            artifactPanel.setTab(next);
            event.currentTarget.querySelector<HTMLElement>(`#artifacts-tab-${next}`)?.focus();
          }}
        >
          <button
            type="button"
            role="tab"
            id="artifacts-tab-artifacts"
            aria-selected={panel.tab === "artifacts"}
            tabIndex={panel.tab === "artifacts" ? 0 : -1}
            onClick={() => artifactPanel.setTab("artifacts")}
          >
            Previews
            {artifacts.length > 0 && (
              <span className="artifacts-tab-count">{artifacts.length}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            id="artifacts-tab-plan"
            aria-selected={panel.tab === "plan"}
            tabIndex={panel.tab === "plan" ? 0 : -1}
            onClick={() => artifactPanel.setTab("plan")}
          >
            Plan
            {plan && (
              <span className="artifacts-tab-count">
                {plan.items.filter((item) => item.status === "completed").length}/
                {plan.items.length}
              </span>
            )}
          </button>
        </div>
      </div>
      {panel.tab === "plan" ? (
        <div className="artifacts-content" role="tabpanel" aria-labelledby="artifacts-tab-plan">
          <PlanView plan={plan} projectId={project.id} />
        </div>
      ) : !artifact || !version ? (
        <div
          className="artifacts-content"
          role="tabpanel"
          aria-labelledby="artifacts-tab-artifacts"
        >
          <div className="artifact-empty">
            <p className="artifact-empty-title">No previews yet.</p>
            <p>
              Ask Pi for an HTML page, an SVG, a Mermaid diagram or a Markdown document. Fenced
              blocks in finished replies and files Pi writes appear here.
            </p>
          </div>
        </div>
      ) : (
        <div
          className="artifacts-content"
          role="tabpanel"
          aria-labelledby="artifacts-tab-artifacts"
        >
          <div className="artifact-picker">
            <span className="artifact-kind">{KIND_LABEL[artifact.kind]}</span>
            {artifacts.length > 1 ? (
              <div className="artifact-select">
                <select
                  aria-label="Artifact"
                  value={artifact.key}
                  onChange={(event) => artifactPanel.select(event.target.value, null)}
                >
                  {artifacts.map((entry) => (
                    <option key={entry.key} value={entry.key}>
                      {entry.title}
                      {entry.versions.length > 1 ? ` (${entry.versions.length} versions)` : ""}
                    </option>
                  ))}
                </select>
                <ChevronsUpDown size={11} aria-hidden="true" />
              </div>
            ) : (
              <span className="artifact-title" title={artifact.title}>
                {artifact.title}
              </span>
            )}
          </div>
          <ArtifactViewer
            key={version.id}
            projectId={project.id}
            artifact={artifact}
            version={version}
          />
        </div>
      )}
    </div>
  );
}
