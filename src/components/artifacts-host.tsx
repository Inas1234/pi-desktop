import { ListChecks, PanelRight } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef } from "react";

import { Button } from "@/components/ui/button";
import {
  type ArtifactVersion,
  collectArtifacts,
  detectItemArtifacts,
  latestPlan,
  planFromTool,
} from "@/lib/artifacts";
import type { ProjectRecord, ProjectRuntime, TranscriptItem } from "@/lib/types";
import { artifactPanel, useArtifactPanel } from "@/stores/artifact-panel";

/**
 * Lightweight entry points for the artifacts panel: the header toggle, the per-message
 * "Open preview" affordance, and the host that lazy-mounts the panel only while it is open.
 */

const ArtifactsPanel = lazy(() =>
  import("@/components/artifacts-panel").then((module) => ({ default: module.ArtifactsPanel })),
);

const MAX_INLINE_BUTTONS = 3;

export function ArtifactPreviewButtons({ item }: { item: TranscriptItem }) {
  const versions = detectItemArtifacts(item);
  const plan = item.type === "tool" ? planFromTool(item) : null;
  if (plan) {
    return (
      <div className="artifact-affordance">
        <Button
          variant="ghost"
          size="sm"
          className="artifact-open"
          onClick={() => artifactPanel.showPlan()}
        >
          <ListChecks size={12} aria-hidden="true" />
          <span>Show plan</span>
          <small>
            {plan.items.filter((entry) => entry.status === "completed").length}/{plan.items.length}{" "}
            completed
          </small>
        </Button>
      </div>
    );
  }
  if (!versions.length) return null;
  const shown = versions.slice(0, MAX_INLINE_BUTTONS);
  return (
    <div className="artifact-affordance">
      {shown.map((version: ArtifactVersion) => (
        <Button
          key={version.id}
          variant="ghost"
          size="sm"
          className="artifact-open"
          aria-label={`Open preview of ${version.title}`}
          onClick={() => artifactPanel.show(version.key, version.id)}
        >
          <PanelRight size={12} aria-hidden="true" />
          <span>Open preview</span>
          <small>{version.title}</small>
        </Button>
      ))}
      {versions.length > shown.length && (
        <Button
          variant="ghost"
          size="sm"
          className="artifact-open"
          onClick={() => artifactPanel.show(versions[shown.length].key, versions[shown.length].id)}
        >
          <span>+{versions.length - shown.length} more</span>
        </Button>
      )}
    </div>
  );
}

export function ArtifactsToggle({ runtime }: { runtime: ProjectRuntime }) {
  const open = useArtifactPanel((value) => value.open);
  const count = useMemo(() => collectArtifacts(runtime.messages).length, [runtime.messages]);
  const plan = useMemo(() => latestPlan(runtime.messages), [runtime.messages]);
  const done = plan?.items.filter((item) => item.status === "completed").length ?? 0;
  return (
    <>
      {plan && (
        <Button
          className="workspace-package-button"
          variant="ghost"
          size="compact"
          aria-label={`Show plan, ${done} of ${plan.items.length} completed`}
          title="Show plan"
          onClick={() => artifactPanel.showPlan()}
        >
          <ListChecks size={13} aria-hidden="true" />
          <span>
            {done}/{plan.items.length}
          </span>
        </Button>
      )}
      <Button
        className="workspace-package-button"
        variant="ghost"
        size="compact"
        aria-label={open ? "Hide artifacts panel" : "Show artifacts panel"}
        aria-pressed={open}
        title="Artifacts (Ctrl+Shift+A)"
        onClick={() => artifactPanel.toggle()}
      >
        <PanelRight size={13} aria-hidden="true" />
        <span>Artifacts{count ? ` ${count}` : ""}</span>
      </Button>
    </>
  );
}

export function ArtifactsHost({
  project,
  runtime,
}: {
  project: ProjectRecord;
  runtime: ProjectRuntime;
}) {
  const open = useArtifactPanel((value) => value.open);
  const artifacts = useMemo(() => collectArtifacts(runtime.messages), [runtime.messages]);
  const latestVersion = artifacts[0]?.versions.at(-1);
  const seen = useRef<{ projectId: string; versionId: string | null } | null>(null);
  const live = runtime.isStreaming || !runtime.isSettled;

  // Reveal a newly produced artifact during a live turn; never on history loads or switches.
  useEffect(() => {
    const versionId = latestVersion?.id ?? null;
    const previous = seen.current;
    seen.current = { projectId: project.id, versionId };
    if (!previous || previous.projectId !== project.id) return;
    if (!versionId || versionId === previous.versionId || !live || !latestVersion) return;
    artifactPanel.show(latestVersion.key, latestVersion.id);
  }, [latestVersion, live, project.id]);

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "a") {
        event.preventDefault();
        artifactPanel.toggle();
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  if (!open) return null;
  return (
    <Suspense fallback={<aside className="artifacts-panel" aria-busy="true" />}>
      <ArtifactsPanel project={project} runtime={runtime} artifacts={artifacts} />
    </Suspense>
  );
}
