import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { PackageManagerDialog } from "@/components/package-manager-dialog";
import type {
  AppStoreState,
  PackageOperationResult,
  PiUpdateReport,
  ProjectRecord,
} from "@/lib/types";
import { appStore, createRuntime } from "@/stores/app-store";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  catalog: vi.fn(),
  run: vi.fn(),
  cancel: vi.fn(),
  reload: vi.fn(),
  config: vi.fn(),
  openUrl: vi.fn(),
  check: vi.fn(),
}));

vi.mock("@/lib/bridge", () => ({
  desktop: {
    listPiPackages: mocks.list,
    browsePiPackageCatalog: mocks.catalog,
    runPiPackageOperation: mocks.run,
    cancelPiPackageOperation: mocks.cancel,
    reloadPiResources: mocks.reload,
    openPiPackageConfig: mocks.config,
    checkPiUpdate: mocks.check,
  },
}));

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: mocks.openUrl }));

const project: ProjectRecord = {
  id: "project",
  name: "Example",
  path: "C:\\repo",
  trusted: true,
  activeSession: null,
  createdAt: "2026-01-01T00:00:00Z",
  lastOpenedAt: "2026-01-01T00:00:00Z",
};

function storeState(currentProject = project): AppStoreState {
  return {
    bootstrapped: true,
    loading: false,
    error: null,
    settings: {
      theme: "system",
      idleTimeoutMinutes: 10,
      sidebarCollapsed: false,
      piPath: null,
      activeProjectId: currentProject.id,
      showReasoning: true,
    },
    projects: [currentProject],
    activeProjectId: currentProject.id,
    environment: null,
    providers: [],
    dismissedNotificationKeys: [],
    runtimes: { [currentProject.id]: createRuntime() },
    sidebarOpen: true,
    settingsOpen: false,
    commandPaletteOpen: false,
    packagesOpen: true,
    lastEventSeq: 0,
  };
}

const installed = [
  {
    source: "npm:pi-agents",
    scope: "user" as const,
    installedPath: "C:\\Users\\me\\.pi\\agent\\npm\\pi-agents",
    filtered: true,
  },
];

const catalog = {
  items: [
    {
      name: "pi-subagents",
      description: "Delegate work to parallel subagents.",
      author: "nicopreme",
      downloads: 113_300,
      published: "18h ago",
      types: ["extension"],
      npmUrl: "https://www.npmjs.com/package/pi-subagents",
      repositoryUrl: "https://github.com/example/pi-subagents",
      detailUrl: "https://pi.dev/packages/pi-subagents",
    },
  ],
  page: 1,
  pageCount: 106,
  total: 5300,
  from: 1,
  to: 50,
};

const upToDate: PiUpdateReport = {
  installed: "1.8.0",
  latest: "1.8.0",
  target: "1.8.0",
  targetValidated: true,
  validatedSeries: "0.80.x and 1.0–1.8",
  updateAvailable: false,
  canUpdate: true,
};

describe("PackageManagerDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      "confirm",
      vi.fn(() => true),
    );
    mocks.list.mockResolvedValue(installed);
    mocks.catalog.mockResolvedValue(catalog);
    mocks.run.mockResolvedValue({
      packages: installed,
      restartedProjectIds: [],
      warnings: [],
    });
    mocks.cancel.mockResolvedValue(true);
    mocks.reload.mockResolvedValue([]);
    mocks.config.mockResolvedValue(undefined);
    mocks.openUrl.mockResolvedValue(undefined);
    mocks.check.mockResolvedValue(upToDate);
    appStore._replaceForTest(storeState());
  });

  afterEach(() => vi.unstubAllGlobals());

  it("browses the official catalog in-app and preserves installed package controls", async () => {
    const restricted = { ...project, trusted: false };
    appStore._replaceForTest(storeState(restricted));
    const user = userEvent.setup();
    render(<PackageManagerDialog project={restricted} />);

    expect(await screen.findByText("pi-subagents")).toBeVisible();
    expect(screen.getByText("Delegate work to parallel subagents.")).toBeVisible();
    expect(screen.getByText(/1–50 of 5,300/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Project" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: /details/i }));
    expect(mocks.openUrl).toHaveBeenCalledWith("https://pi.dev/packages/pi-subagents");
    await user.click(screen.getByRole("tab", { name: /installed/i }));
    expect(await screen.findByText("npm:pi-agents")).toBeVisible();
    expect(screen.getByText("filtered")).toBeVisible();
    expect(screen.getByText(/project-local packages are unavailable/i)).toBeVisible();
    await user.click(screen.getByRole("button", { name: /pi config \(user\)/i }));
    expect(mocks.config).toHaveBeenCalledWith("project", "user");
  });

  it("searches, pages, and installs catalog packages through Pi", async () => {
    const user = userEvent.setup();
    render(<PackageManagerDialog project={project} />);
    expect(await screen.findByText("pi-subagents")).toBeVisible();

    await user.type(screen.getByPlaceholderText(/search packages/i), "agents");
    await user.selectOptions(screen.getByLabelText("Package type"), "extension");
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(mocks.catalog).toHaveBeenLastCalledWith({
      name: "agents",
      packageType: "extension",
      page: 1,
    });

    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(mocks.catalog).toHaveBeenLastCalledWith({
      name: "agents",
      packageType: "extension",
      page: 2,
    });

    await user.click(screen.getByRole("button", { name: "Install" }));
    expect(mocks.run).toHaveBeenCalledWith(
      "project",
      { kind: "install", source: "npm:pi-subagents", scope: "user" },
      expect.any(Function),
    );
  });

  it("streams install progress and cancels by operation id", async () => {
    const user = userEvent.setup();
    let finish: ((result: PackageOperationResult) => void) | undefined;
    mocks.run.mockImplementation((_projectId, _request, onProgress) => {
      onProgress({ operationId: "operation", phase: "started", message: "Installing local" });
      return new Promise<PackageOperationResult>((resolve) => {
        finish = resolve;
      });
    });
    render(<PackageManagerDialog project={project} />);
    await screen.findByText("pi-subagents");
    await user.click(screen.getByRole("tab", { name: /installed/i }));

    await user.type(screen.getByLabelText("Install another source"), ".\\local-package");
    await user.click(screen.getByRole("button", { name: "Project" }));
    await user.click(screen.getByRole("button", { name: /install$/i }));

    expect(mocks.run).toHaveBeenCalledWith(
      "project",
      { kind: "install", source: ".\\local-package", scope: "project" },
      expect.any(Function),
    );
    expect(await screen.findByText("Installing local")).toBeVisible();
    await user.click(screen.getByRole("button", { name: /cancel/i }));
    expect(mocks.cancel).toHaveBeenCalledWith("operation");

    await act(async () => {
      finish?.({ packages: installed, restartedProjectIds: ["project"], warnings: [] });
    });
    expect(await screen.findByText(/restarted 1 active project/i)).toBeVisible();
  });

  it("updates, removes, reloads, and reports operation errors", async () => {
    const user = userEvent.setup();
    render(<PackageManagerDialog project={project} />);
    await screen.findByText("pi-subagents");
    await user.click(screen.getByRole("tab", { name: /installed/i }));

    await user.click(screen.getByRole("button", { name: "Update" }));
    expect(mocks.run).toHaveBeenLastCalledWith(
      "project",
      { kind: "update", source: "npm:pi-agents", scope: "user" },
      expect.any(Function),
    );
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(mocks.run).toHaveBeenLastCalledWith(
      "project",
      { kind: "remove", source: "npm:pi-agents", scope: "user" },
      expect.any(Function),
    );
    await user.click(screen.getByRole("button", { name: /reload resources/i }));
    expect(mocks.reload).toHaveBeenCalledWith("project");

    mocks.run.mockRejectedValueOnce(new Error("package failed"));
    await user.click(screen.getByRole("button", { name: "Update" }));
    expect(await screen.findByText("package failed")).toBeVisible();
    await waitFor(() => expect(mocks.list).toHaveBeenCalled());
  });

  it("checks Pi once when Installed opens and offers nothing when Pi is current", async () => {
    const user = userEvent.setup();
    render(<PackageManagerDialog project={project} />);
    await screen.findByText("pi-subagents");
    expect(mocks.check).not.toHaveBeenCalled();

    await user.click(screen.getByRole("tab", { name: /installed/i }));

    expect(await screen.findByText("Pi 1.8.0 is up to date.")).toBeVisible();
    expect(screen.queryByText(/has not been validated/)).not.toBeInTheDocument();
    expect(screen.getByText("1.8.0 installed")).toBeVisible();
    expect(screen.queryByRole("button", { name: /update pi to/i })).not.toBeInTheDocument();
    expect(mocks.check).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(mocks.check).toHaveBeenCalledTimes(2);
  });

  it("reports a failed check and lets the user try again", async () => {
    mocks.check.mockRejectedValueOnce(new Error("npm is unreachable"));
    const user = userEvent.setup();
    render(<PackageManagerDialog project={project} />);
    await screen.findByText("pi-subagents");
    await user.click(screen.getByRole("tab", { name: /installed/i }));

    expect(
      await screen.findByText(/Could not check for Pi updates\. npm is unreachable/),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("Pi 1.8.0 is up to date.")).toBeVisible();
  });

  it("updates Pi to the compatible version, then refreshes the environment and re-checks", async () => {
    mocks.check.mockResolvedValueOnce({
      ...upToDate,
      installed: "1.7.0",
      updateAvailable: true,
    });
    const refreshEnvironment = vi
      .spyOn(appStore, "refreshEnvironment")
      .mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<PackageManagerDialog project={project} />);
    await screen.findByText("pi-subagents");
    await user.click(screen.getByRole("tab", { name: /installed/i }));

    await user.click(await screen.findByRole("button", { name: "Update Pi to 1.8.0" }));

    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/chats pause .* then restart/i));
    expect(confirm).not.toHaveBeenCalledWith(expect.stringMatching(/arbitrary code/i));
    expect(mocks.run).toHaveBeenCalledWith(
      "project",
      { kind: "update_pi", source: "1.8.0" },
      expect.any(Function),
    );
    expect(screen.queryByText(/new major Pi release/)).not.toBeInTheDocument();
    expect(await screen.findByText("Pi updated to 1.8.0.")).toBeVisible();
    await waitFor(() => expect(refreshEnvironment).toHaveBeenCalled());
    await waitFor(() => expect(mocks.check).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: /update pi to/i })).not.toBeInTheDocument();
    refreshEnvironment.mockRestore();
  });

  it("explains that Pi must be updated the way it was installed when it cannot update it", async () => {
    mocks.check.mockResolvedValueOnce({
      ...upToDate,
      installed: "1.7.0",
      updateAvailable: true,
      canUpdate: false,
    });
    const user = userEvent.setup();
    render(<PackageManagerDialog project={project} />);
    await screen.findByText("pi-subagents");
    await user.click(screen.getByRole("tab", { name: /installed/i }));

    expect(await screen.findByText("Pi 1.8.0 is available.")).toBeVisible();
    expect(screen.getByText(/Update it the same way you installed it/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /update pi to/i })).not.toBeInTheDocument();
  });

  it("offers the newest supported Pi 1.x to a Pi 0.80 install and flags the major update", async () => {
    mocks.check.mockResolvedValueOnce({
      ...upToDate,
      installed: "0.80.10",
      latest: "1.8.0",
      updateAvailable: true,
    });
    const user = userEvent.setup();
    render(<PackageManagerDialog project={project} />);
    await screen.findByText("pi-subagents");
    await user.click(screen.getByRole("tab", { name: /installed/i }));

    expect(await screen.findByText("Pi 1.8.0 is available.")).toBeVisible();
    expect(screen.getByText(/This is a new major Pi release/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Update Pi to 1.8.0" })).toBeEnabled();
  });

  it("offers a release newer than the validated ones and says it is not validated", async () => {
    mocks.check.mockResolvedValueOnce({
      ...upToDate,
      latest: "1.9.0",
      target: "1.9.0",
      targetValidated: false,
      updateAvailable: true,
    });
    const user = userEvent.setup();
    render(<PackageManagerDialog project={project} />);
    await screen.findByText("pi-subagents");
    await user.click(screen.getByRole("tab", { name: /installed/i }));

    expect(await screen.findByText("Pi 1.9.0 is available.")).toBeVisible();
    expect(screen.getByText(/Pi 1\.9\.0 has not been validated/)).toBeVisible();
    expect(screen.queryByText(/new major Pi release/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update Pi to 1.9.0" })).toBeEnabled();
  });

  it("refreshes model catalogs without the package warning", async () => {
    const user = userEvent.setup();
    render(<PackageManagerDialog project={project} />);
    await screen.findByText("pi-subagents");
    await user.click(screen.getByRole("tab", { name: /installed/i }));

    await user.click(screen.getByRole("button", { name: "Refresh model catalogs" }));

    expect(confirm).not.toHaveBeenCalled();
    expect(mocks.run).toHaveBeenCalledWith(
      "project",
      { kind: "refresh_models" },
      expect.any(Function),
    );
    expect(await screen.findByText("Model catalogs refreshed.")).toBeVisible();
  });
});
