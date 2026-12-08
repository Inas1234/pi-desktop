import { Boxes, GitCompare } from "lucide-react";

import { Button } from "@/components/ui/button";
import type { ProjectRuntime } from "@/lib/types";
import { appStore, useAppStore } from "@/stores/app-store";

interface WorkspaceHeaderProps {
  runtime: ProjectRuntime;
}

export function WorkspaceHeader({ runtime }: WorkspaceHeaderProps) {
  const changesOpen = useAppStore((snapshot) => snapshot.changesOpen);
  return (
    <div className="workspace-header">
      <div className="workspace-header-session">
        <strong>/ {runtime.state.sessionName || "new session"}</strong>
        <span className={`connection-dot ${runtime.connection}`} />{" "}
        <small>
          {runtime.connection === "starting"
            ? "Starting Pi"
            : runtime.sessionSwitchingTo
              ? "Opening session"
              : runtime.isStreaming
                ? "Pi is working"
                : runtime.connection === "connected"
                  ? "Ready"
                  : runtime.connection}
        </small>
      </div>
      <div className="workspace-header-actions">
        {runtime.state.isCompacting && <span className="compact-state">Compacting context…</span>}
        <Button
          className="workspace-package-button"
          variant="ghost"
          size="compact"
          aria-label="Open Pi package manager"
          title="Open Pi package manager"
          onClick={() => appStore.setPackagesOpen(true)}
        >
          <Boxes size={13} />
          <span>Packages</span>
        </Button>
        <Button
          className="workspace-package-button"
          variant="ghost"
          size="compact"
          aria-label="Toggle changes panel"
          aria-pressed={changesOpen}
          title="Changes (Ctrl+Shift+G)"
          onClick={() => appStore.toggleChanges()}
        >
          <GitCompare size={13} />
          <span>Changes</span>
        </Button>
      </div>
    </div>
  );
}
