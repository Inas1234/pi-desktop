import { Keyboard } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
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
      <h3>Desktop</h3>
      <div className="setting-row">
        <span>
          <strong>Completion notifications</strong>
          <small>
            Show a Windows notification when Pi finishes or needs input while unfocused.
          </small>
        </span>
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={notify}
          aria-label="Completion notifications"
          data-on={notify}
          onClick={() => void appStore.updateSettings({ notifyOnCompletion: !notify })}
        >
          <span />
        </button>
      </div>
      <div className="setting-row">
        <span>
          <strong>Keep running in the tray</strong>
          <small>Closing or minimising hides the window; quit from the tray icon.</small>
        </span>
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={tray}
          aria-label="Keep running in the tray"
          data-on={tray}
          onClick={() => void appStore.updateSettings({ minimizeToTray: !tray })}
        >
          <span />
        </button>
      </div>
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
      <div className="setting-actions">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            appStore.setSettingsOpen(false);
            appStore.setShortcutsOpen(true);
          }}
        >
          <Keyboard size={14} /> Keyboard shortcuts
        </Button>
      </div>
    </section>
  );
}
