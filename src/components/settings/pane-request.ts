export type SettingsPaneId =
  | "general"
  | "desktop"
  | "runtime"
  | "project"
  | "accounts"
  | "connectors"
  | "keys"
  | "about";

let requested: SettingsPaneId | null = null;

/** Ask the settings dialog to show a particular pane the next time it opens. */
export function requestSettingsPane(pane: SettingsPaneId) {
  requested = pane;
}

/** The pane requested since the dialog last opened, if any. Clears the request. */
export function takeRequestedSettingsPane(): SettingsPaneId | null {
  const pane = requested;
  requested = null;
  return pane;
}
