import { useSyncExternalStore } from "react";

import { dockStore } from "@/stores/dock-store";

/**
 * Ephemeral UI state for the Artifacts tab of the dock. Artifact data itself is derived from
 * the active transcript (see `@/lib/artifacts`), so this store only tracks the selection and
 * which of its two views is showing. Visibility belongs to the dock (dock-store.ts).
 */

export type ArtifactPanelTab = "artifacts" | "plan";

export interface ArtifactPanelState {
  tab: ArtifactPanelTab;
  selectedKey: string | null;
  selectedVersionId: string | null;
}

const initialState: ArtifactPanelState = {
  tab: "artifacts",
  selectedKey: null,
  selectedVersionId: null,
};

let state = initialState;
const listeners = new Set<() => void>();

function set(partial: Partial<ArtifactPanelState>) {
  state = { ...state, ...partial };
  for (const listener of listeners) listener();
}

export const artifactPanel = {
  getState: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  show(key: string | null = null, versionId: string | null = null) {
    set({ tab: "artifacts", selectedKey: key, selectedVersionId: versionId });
    dockStore.show("artifacts");
  },
  showPlan() {
    set({ tab: "plan" });
    dockStore.show("artifacts");
  },
  select(key: string | null, versionId: string | null = null) {
    set({ selectedKey: key, selectedVersionId: versionId });
  },
  setTab(tab: ArtifactPanelTab) {
    set({ tab });
  },
  reset() {
    state = initialState;
    for (const listener of listeners) listener();
  },
};

export function useArtifactPanel<T>(selector: (value: ArtifactPanelState) => T): T {
  return useSyncExternalStore(
    artifactPanel.subscribe,
    () => selector(state),
    () => selector(state),
  );
}
