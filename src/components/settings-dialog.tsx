import {
  AppWindow,
  FolderOpen,
  Info,
  KeyRound,
  type LucideIcon,
  Plug,
  SlidersHorizontal,
  SquareTerminal,
  UserRound,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";

import { AccountsSettings } from "@/components/accounts-settings";
import { ConnectorsSettings } from "@/components/connectors-settings";
import { DesktopSettings } from "@/components/desktop-settings";
import { type SettingsPaneId, takeRequestedSettingsPane } from "@/components/settings/pane-request";
import {
  AboutPane,
  GeneralPane,
  KeysPane,
  ProjectPane,
  RuntimePane,
} from "@/components/settings/panes";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { appStore, useAppStore } from "@/stores/app-store";

/** `group` starts a new cluster in the navigation: app, Pi, access, about. */
const PANES: { id: SettingsPaneId; label: string; icon: LucideIcon; group?: boolean }[] = [
  { id: "general", label: "General", icon: SlidersHorizontal },
  { id: "desktop", label: "Desktop", icon: AppWindow },
  { id: "runtime", label: "Pi runtime", icon: SquareTerminal, group: true },
  { id: "project", label: "Project", icon: FolderOpen },
  { id: "accounts", label: "Accounts", icon: UserRound, group: true },
  { id: "connectors", label: "Connectors", icon: Plug },
  { id: "keys", label: "API keys", icon: KeyRound },
  { id: "about", label: "About", icon: Info, group: true },
];

export function SettingsDialog() {
  const isOpen = useAppStore((snapshot) => snapshot.settingsOpen);
  const [pane, setPane] = useState<SettingsPaneId>(() => takeRequestedSettingsPane() ?? "general");
  const tabs = useRef<HTMLDivElement>(null);

  // In a narrow window the categories scroll sideways; keep the current one in view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the pane changes.
  useEffect(() => {
    tabs.current
      ?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [pane]);

  function onTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = PANES.findIndex((item) => item.id === pane);
    let next = index;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (index + 1) % PANES.length;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft")
      next = (index - 1 + PANES.length) % PANES.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = PANES.length - 1;
    else return;
    event.preventDefault();
    setPane(PANES[next].id);
    tabs.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  }

  return (
    <Dialog open={isOpen} onOpenChange={(open) => appStore.setSettingsOpen(open)}>
      <DialogContent className="settings-dialog">
        <nav className="settings-nav" aria-label="Settings">
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription className="sr-only">
            Pi Desktop keeps app preferences here. Pi continues to own agent settings and sessions.
          </DialogDescription>
          <div
            className="settings-tabs"
            role="tablist"
            aria-label="Settings categories"
            aria-orientation="vertical"
            ref={tabs}
            onKeyDown={onTabKeyDown}
          >
            {PANES.map(({ id, label, icon: Icon, group }) => (
              <button
                type="button"
                role="tab"
                id={`settings-tab-${id}`}
                aria-selected={pane === id}
                aria-controls="settings-pane"
                tabIndex={pane === id ? 0 : -1}
                data-group-start={group || undefined}
                key={id}
                onClick={() => setPane(id)}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
          </div>
        </nav>
        <div
          className="settings-pane"
          role="tabpanel"
          id="settings-pane"
          aria-labelledby={`settings-tab-${pane}`}
          key={pane}
        >
          <ActivePane pane={pane} />
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Only the visible pane is mounted, so each one subscribes to just what it shows. */
function ActivePane({ pane }: { pane: SettingsPaneId }) {
  switch (pane) {
    case "general":
      return <GeneralPaneContainer />;
    case "desktop":
      return <DesktopPaneContainer />;
    case "runtime":
      return <RuntimePaneContainer />;
    case "project":
      return <ProjectPaneContainer />;
    case "accounts":
      return <AccountsSettings />;
    case "connectors":
      return <ConnectorsSettings />;
    case "keys":
      return <KeysPaneContainer />;
    case "about":
      return <AboutPaneContainer />;
  }
}

function GeneralPaneContainer() {
  return <GeneralPane settings={useAppStore((snapshot) => snapshot.settings)} />;
}

function DesktopPaneContainer() {
  return <DesktopSettings settings={useAppStore((snapshot) => snapshot.settings)} />;
}

function RuntimePaneContainer() {
  const settings = useAppStore((snapshot) => snapshot.settings);
  const environment = useAppStore((snapshot) => snapshot.environment);
  return <RuntimePane settings={settings} environment={environment} />;
}

function ProjectPaneContainer() {
  const project = useAppStore((snapshot) =>
    snapshot.projects.find((item) => item.id === snapshot.activeProjectId),
  );
  return <ProjectPane project={project} />;
}

function KeysPaneContainer() {
  return <KeysPane providers={useAppStore((snapshot) => snapshot.providers)} />;
}

function AboutPaneContainer() {
  return <AboutPane environment={useAppStore((snapshot) => snapshot.environment)} />;
}
