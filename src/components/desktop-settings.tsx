import { Keyboard } from "lucide-react";
import { useEffect, useState } from "react";

import { PaneHeader, SettingRow } from "@/components/settings/pane";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import type { AppSettings } from "@/lib/types";
import { appStore } from "@/stores/app-store";

const DEFAULT_SHORTCUT = "Ctrl+Alt+P";

/** Windows shell preferences: completion toasts, tray behaviour and quick entry. */
export function DesktopSettings({ settings }: { settings: AppSettings }) {
  const notify = settings.notifyOnCompletion !== false;
  const tray = settings.minimizeToTray === true;
  const savedShortcut = settings.quickEntryShortcut ?? DEFAULT_SHORTCUT;
  const [shortcut, setShortcut] = useState(savedShortcut);

  useEffect(() => setShortcut(savedShortcut), [savedShortcut]);

  return (
    <section className="settings-section">
      <PaneHeader
        title="Desktop"
        description="How Pi Desktop behaves in Windows: notifications, the tray and shortcuts."
      />
      <SettingRow
        label="Completion notifications"
        hint="Show a Windows notification when Pi finishes or needs input while unfocused."
      >
        <Switch
          aria-label="Completion notifications"
          checked={notify}
          onCheckedChange={(next) => void appStore.updateSettings({ notifyOnCompletion: next })}
        />
      </SettingRow>
      <SettingRow
        label="Keep running in the tray"
        hint="Closing or minimising hides the window; quit from the tray icon."
      >
        <Switch
          aria-label="Keep running in the tray"
          checked={tray}
          onCheckedChange={(next) => void appStore.updateSettings({ minimizeToTray: next })}
        />
      </SettingRow>
      <form
        className="setting-row"
        onSubmit={(event) => {
          event.preventDefault();
          void appStore.updateSettings({ quickEntryShortcut: shortcut.trim() });
        }}
      >
        <span>
          <strong>Quick entry shortcut</strong>
          <small>Opens a small prompt box from anywhere. Leave empty to turn it off.</small>
        </span>
        <span className="shortcut-input">
          <input
            aria-label="Quick entry shortcut"
            value={shortcut}
            placeholder="Off"
            spellCheck={false}
            onChange={(event) => setShortcut(event.target.value)}
          />
          <Button size="sm" type="submit" disabled={shortcut.trim() === savedShortcut}>
            Save
          </Button>
        </span>
      </form>
      <SettingRow
        label="Keyboard shortcuts"
        hint="Every shortcut in the app and the composer, on one sheet."
      >
        <Button
          size="sm"
          onClick={() => {
            appStore.setSettingsOpen(false);
            appStore.setShortcutsOpen(true);
          }}
        >
          <Keyboard size={14} aria-hidden="true" /> View shortcuts
        </Button>
      </SettingRow>
    </section>
  );
}
