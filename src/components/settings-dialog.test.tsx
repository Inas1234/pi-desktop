import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requestSettingsPane } from "@/components/settings/pane-request";
import { SettingsDialog } from "@/components/settings-dialog";
import { desktop } from "@/lib/bridge";
import type { AppStoreState, ProjectRecord } from "@/lib/types";
import { appStore } from "@/stores/app-store";

const project: ProjectRecord = {
  id: "project",
  name: "Project",
  path: "D:\\Project",
  trusted: false,
  activeSession: null,
  createdAt: "2026-07-19T00:00:00Z",
  lastOpenedAt: "2026-07-19T00:00:00Z",
};

function state(overrides: Partial<AppStoreState> = {}): AppStoreState {
  return {
    bootstrapped: true,
    loading: false,
    error: null,
    settings: {
      theme: "system",
      idleTimeoutMinutes: 10,
      sidebarCollapsed: false,
      piPath: null,
      activeProjectId: "project",
      showReasoning: true,
    },
    projects: [project],
    activeProjectId: "project",
    environment: {
      status: "ok",
      path: "C:\\pi.cmd",
      version: "1.8.0",
      compatible: true,
      validated: true,
      nodePath: null,
      message: "Pi is ready.",
    },
    providers: [
      {
        id: "anthropic",
        name: "Anthropic",
        environmentVariable: "ANTHROPIC_API_KEY",
        configuredInApp: false,
        configuredInPi: false,
      },
    ],
    dismissedNotificationKeys: [],
    runtimes: {},
    sidebarOpen: true,
    settingsOpen: true,
    commandPaletteOpen: false,
    packagesOpen: false,
    lastEventSeq: 0,
    ...overrides,
  } as AppStoreState;
}

describe("SettingsDialog", () => {
  beforeEach(() => appStore._replaceForTest(state()));
  afterEach(() => vi.restoreAllMocks());

  it("opens on General and mounts only the active pane", () => {
    render(<SettingsDialog />);

    expect(screen.getByRole("tab", { name: "General" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel", { name: "General" })).toBeVisible();
    expect(screen.getByText("Theme")).toBeVisible();
    expect(screen.queryByText("Idle process timeout")).not.toBeInTheDocument();
    expect(screen.queryByText("Completion notifications")).not.toBeInTheDocument();
  });

  it("switches panes from the navigation", async () => {
    const user = userEvent.setup();
    render(<SettingsDialog />);

    await user.click(screen.getByRole("tab", { name: "Pi runtime" }));
    expect(screen.getByRole("tabpanel", { name: "Pi runtime" })).toBeVisible();
    expect(screen.getByText("Idle process timeout")).toBeVisible();
    expect(screen.getByText("C:\\pi.cmd")).toBeVisible();
    expect(screen.queryByText("Theme")).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "API keys" }));
    expect(screen.getByRole("button", { name: /Anthropic/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await user.click(screen.getByRole("button", { name: /Anthropic/ }));
    expect(screen.getByLabelText("Anthropic API key")).toBeVisible();

    await user.click(screen.getByRole("tab", { name: "About" }));
    expect(screen.getByRole("button", { name: "Copy diagnostics" })).toBeVisible();
  });

  it("moves between categories with the arrow keys", async () => {
    const user = userEvent.setup();
    render(<SettingsDialog />);

    screen.getByRole("tab", { name: "General" }).focus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("tab", { name: "Desktop" })).toHaveFocus();
    expect(screen.getByText("Completion notifications")).toBeVisible();

    await user.keyboard("{End}");
    expect(screen.getByRole("tab", { name: "About" })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("tab", { name: "General" })).toHaveFocus();
    expect(screen.getByRole("tab", { name: "About" })).toHaveAttribute("tabindex", "-1");
  });

  it("exposes every toggle as a switch and saves changes", async () => {
    const update = vi.spyOn(appStore, "updateSettings").mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<SettingsDialog />);

    const reasoning = screen.getByRole("switch", { name: "Show reasoning" });
    expect(reasoning).toBeChecked();
    await user.click(reasoning);
    expect(update).toHaveBeenCalledWith({ showReasoning: false });

    await user.click(screen.getByRole("button", { name: "dark" }));
    expect(update).toHaveBeenCalledWith({ theme: "dark" });

    await user.click(screen.getByRole("tab", { name: "Desktop" }));
    await user.click(screen.getByRole("switch", { name: "Keep running in the tray" }));
    expect(update).toHaveBeenCalledWith({ minimizeToTray: true });
    expect(screen.getByRole("switch", { name: "Completion notifications" })).toBeChecked();
  });

  it("opens on the pane another surface asked for", () => {
    requestSettingsPane("about");
    render(<SettingsDialog />);

    expect(screen.getByRole("tab", { name: "About" })).toHaveAttribute("aria-selected", "true");
  });

  it("keeps the project actions and jumps working", async () => {
    const trust = vi
      .spyOn(desktop, "updateProjectTrust")
      .mockResolvedValue({ ...project, trusted: true });
    const user = userEvent.setup();
    render(<SettingsDialog />);

    await user.click(screen.getByRole("tab", { name: "Project" }));
    const trustSwitch = screen.getByRole("switch", { name: "Trust this project" });
    expect(trustSwitch).not.toBeChecked();
    await user.click(trustSwitch);
    expect(trust).toHaveBeenCalledWith("project", true);

    await user.click(screen.getByRole("button", { name: "Manage packages" }));
    expect(appStore.getSnapshot().settingsOpen).toBe(false);
    expect(appStore.getSnapshot().packagesOpen).toBe(true);
  });

  it("opens instructions and shortcuts from their rows", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<SettingsDialog />);

    await user.click(screen.getByRole("tab", { name: "Project" }));
    await user.click(screen.getByRole("button", { name: "Edit instructions" }));
    expect(appStore.getSnapshot().contextFilesOpen).toBe(true);
    unmount();

    appStore._replaceForTest(state());
    render(<SettingsDialog />);
    await user.click(screen.getByRole("tab", { name: "Desktop" }));
    await user.click(screen.getByRole("button", { name: "View shortcuts" }));
    expect(appStore.getSnapshot().shortcutsOpen).toBe(true);
    expect(appStore.getSnapshot().settingsOpen).toBe(false);
  });

  it("says so when no project is open", async () => {
    appStore._replaceForTest(state({ projects: [], activeProjectId: null }));
    const user = userEvent.setup();
    render(<SettingsDialog />);

    await user.click(screen.getByRole("tab", { name: "Project" }));

    expect(screen.getByText(/No project is open/)).toBeVisible();
  });
});
