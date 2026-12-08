import { Boxes, GitCompare, Globe } from "lucide-react";

import { ArtifactsToggle } from "@/components/artifacts-host";
import { Button } from "@/components/ui/button";
import type { ProjectRuntime } from "@/lib/types";
import { appStore, useAppStore } from "@/stores/app-store";
import { browserStore, useBrowserStore } from "@/stores/browser-store";

interface WorkspaceHeaderProps {
  runtime: ProjectRuntime;
}

export function WorkspaceHeader({ runtime }: WorkspaceHeaderProps) {
  const changesOpen = useAppStore((snapshot) => snapshot.changesOpen);
  const browserOpen = useBrowserStore((value) => value.open);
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
        <ArtifactsToggle runtime={runtime} />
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
        <Button
          className="workspace-package-button"
          variant="ghost"
          size="compact"
          aria-label={browserOpen ? "Close browser" : "Open browser"}
          aria-pressed={browserOpen}
          title="Browser (Ctrl+Shift+B)"
          onClick={() => void browserStore.togglePane()}
        >
          <Globe size={13} />
          <span>Browser</span>
        </Button>
      </div>
    </div>
  );
}
