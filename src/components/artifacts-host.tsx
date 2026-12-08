import { ListChecks, PanelRight } from "lucide-react";
import { lazy, useEffect, useMemo, useRef } from "react";

import { Button } from "@/components/ui/button";
import {
  type Artifact,
  type ArtifactVersion,
  collectArtifacts,
  detectItemArtifacts,
  latestPlan,
  planFromTool,
} from "@/lib/artifacts";
import type { ProjectRecord, ProjectRuntime, TranscriptItem } from "@/lib/types";
import { artifactPanel } from "@/stores/artifact-panel";
import { dockStore, useDockStore } from "@/stores/dock-store";

/**
 * Lightweight entry points for the Artifacts tab of the dock: the header toggle, the
 * per-message "Open preview" affordance, the watcher that reveals a new artifact, and the
 * tab body that lazy-loads the panel the first time it is shown.
 */

const ArtifactsPanel = lazy(() =>
  import("@/components/artifacts-panel").then((module) => ({ default: module.ArtifactsPanel })),
);

const MAX_INLINE_BUTTONS = 3;

/** The header toggle, the watcher and the open tab all read the same transcript array, so
 * one collection per array serves the three of them. */
const collected = new WeakMap<TranscriptItem[], Artifact[]>();
function artifactsFor(messages: TranscriptItem[]): Artifact[] {
  let artifacts = collected.get(messages);
  if (!artifacts) {
    artifacts = collectArtifacts(messages);
    collected.set(messages, artifacts);
  }
  return artifacts;
}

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
  const open = useDockStore((value) => value.open && value.tab === "artifacts");
  const count = artifactsFor(runtime.messages).length;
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
        aria-label={open ? "Hide artifacts" : "Show artifacts"}
        aria-pressed={open}
        title="Artifacts (Ctrl+Shift+A)"
        onClick={() => dockStore.toggle("artifacts")}
      >
        <PanelRight size={13} aria-hidden="true" />
        <span>Artifacts{count ? ` ${count}` : ""}</span>
      </Button>
    </>
  );
}

/** Reveals a newly produced artifact during a live turn; never on history loads or switches.
 * Renders nothing, so it costs one effect per transcript change while the dock is closed. */
export function ArtifactsHost({
  project,
  runtime,
}: {
  project: ProjectRecord;
  runtime: ProjectRuntime;
}) {
  const latestVersion = artifactsFor(runtime.messages)[0]?.versions.at(-1);
  const seen = useRef<{ projectId: string; versionId: string | null } | null>(null);
  const live = runtime.isStreaming || !runtime.isSettled;

  useEffect(() => {
    const versionId = latestVersion?.id ?? null;
    const previous = seen.current;
    seen.current = { projectId: project.id, versionId };
    if (!previous || previous.projectId !== project.id) return;
    if (!versionId || versionId === previous.versionId || !live || !latestVersion) return;
    artifactPanel.show(latestVersion.key, latestVersion.id);
  }, [latestVersion, live, project.id]);

  return null;
}

/** Body of the dock's Artifacts tab. Mounted only while that tab is showing. */
export function ArtifactsTab({
  project,
  runtime,
}: {
  project: ProjectRecord;
  runtime: ProjectRuntime;
}) {
  return (
    <ArtifactsPanel
      project={project}
      runtime={runtime}
      artifacts={artifactsFor(runtime.messages)}
    />
  );
}
