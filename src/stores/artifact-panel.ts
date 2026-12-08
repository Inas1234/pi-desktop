import { useSyncExternalStore } from "react";

/**
 * Ephemeral UI state for the artifacts side panel. Artifact data itself is derived from the
 * active transcript (see `@/lib/artifacts`), so this store only tracks visibility and selection.
 */

export type ArtifactPanelTab = "artifacts" | "plan";

export interface ArtifactPanelState {
  open: boolean;
  tab: ArtifactPanelTab;
  selectedKey: string | null;
  selectedVersionId: string | null;
}

const initialState: ArtifactPanelState = {
  open: false,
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
    set({ open: true, tab: "artifacts", selectedKey: key, selectedVersionId: versionId });
  },
  showPlan() {
    set({ open: true, tab: "plan" });
  },
  select(key: string | null, versionId: string | null = null) {
    set({ selectedKey: key, selectedVersionId: versionId });
  },
  setTab(tab: ArtifactPanelTab) {
    set({ tab });
  },
  toggle() {
    set({ open: !state.open });
  },
  close() {
    set({ open: false });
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
