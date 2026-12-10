import { Boxes, FileText, GitCompare, Globe } from "lucide-react";

import { ArtifactsToggle } from "@/components/artifacts-host";
import { Button } from "@/components/ui/button";
import type { ProjectRuntime } from "@/lib/types";
import { appStore } from "@/stores/app-store";
import { dockStore, useDockStore } from "@/stores/dock-store";

interface WorkspaceHeaderProps {
  runtime: ProjectRuntime;
}

export function WorkspaceHeader({ runtime }: WorkspaceHeaderProps) {
  const shown = useDockStore((value) => (value.open ? value.tab : null));
  const changesOpen = shown === "changes";
  const browserOpen = shown === "browser";
  const filesOpen = shown === "files";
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
          aria-label={changesOpen ? "Hide changes" : "Show changes"}
          aria-pressed={changesOpen}
          title="Changes (Ctrl+Shift+G)"
          onClick={() => dockStore.toggle("changes")}
        >
          <GitCompare size={13} />
          <span>Changes</span>
        </Button>
        <Button
          className="workspace-package-button"
          variant="ghost"
          size="compact"
          aria-label={filesOpen ? "Hide files" : "Show files"}
          aria-pressed={filesOpen}
          title="Files (Ctrl+Shift+E)"
          onClick={() => dockStore.toggle("files")}
        >
          <FileText size={13} />
          <span>Files</span>
        </Button>
        <Button
          className="workspace-package-button"
          variant="ghost"
          size="compact"
          aria-label={browserOpen ? "Hide browser" : "Show browser"}
          aria-pressed={browserOpen}
          title="Browser (Ctrl+Shift+B)"
          onClick={() => dockStore.toggle("browser")}
        >
          <Globe size={13} />
          <span>Browser</span>
        </Button>
      </div>
    </div>
  );
}
