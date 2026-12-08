import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ConnectorsSettings } from "@/components/connectors-settings";
import type { AppStoreState, ConnectorRecord } from "@/lib/types";
import { appStore, createRuntime } from "@/stores/app-store";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
  setEnabled: vi.fn(),
  importConnectors: vi.fn(),
  reload: vi.fn(),
}));

vi.mock("@/lib/bridge", () => ({
  desktop: {
    listConnectors: mocks.list,
    saveConnector: mocks.save,
    deleteConnector: mocks.remove,
    setConnectorEnabled: mocks.setEnabled,
    importConnectors: mocks.importConnectors,
    reloadConnectors: mocks.reload,
  },
}));

const files: ConnectorRecord = {
  id: "c1",
  name: "files",
  enabled: true,
  transport: "stdio",
  command: "npx",
  args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
  cwd: null,
  url: null,
  envKeys: ["TOKEN"],
  headerKeys: [],
  timeoutSeconds: null,
  exposure: null,
  description: null,
};

function storeState(): AppStoreState {
  const runtime = {
    ...createRuntime(),
    connection: "connected" as const,
    connectors: {
      mode: "client" as const,
      warnings: [],
      servers: [
        {
          name: "files",
          state: "connected" as const,
          error: null,
          toolCount: 1,
          tools: [{ name: "mcp__files__read_file", description: "Read a file" }],
        },
      ],
    },
  };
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
    projects: [],
    activeProjectId: "project",
    environment: null,
    providers: [],
    dismissedNotificationKeys: [],
    runtimes: { project: runtime },
    sidebarOpen: true,
    settingsOpen: true,
    commandPaletteOpen: false,
    packagesOpen: false,
    lastEventSeq: 0,
  };
}

describe("ConnectorsSettings", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    act(() => appStore._replaceForTest(storeState()));
  });

  it("shows live status and the tools a connector exposes", async () => {
    mocks.list.mockResolvedValue([files]);
    const user = userEvent.setup();
    render(<ConnectorsSettings />);
    const row = await screen.findByRole("button", { name: /^files/ });
    expect(row).toHaveTextContent("1 tools");
    expect(row).toHaveTextContent("npx -y @modelcontextprotocol/server-filesystem .");
    await user.click(row);
    expect(screen.getByText("mcp__files__read_file")).toBeInTheDocument();
    expect(screen.getByText("Read a file")).toBeInTheDocument();
  });

  it("adds an HTTP server with a password-masked header value", async () => {
    mocks.list.mockResolvedValue([]);
    mocks.save.mockResolvedValue({
      connectors: [],
      restartedProjectIds: ["project"],
      warnings: [],
    });
    const user = userEvent.setup();
    render(<ConnectorsSettings />);
    await screen.findByText(/No connectors yet/);
    await user.click(screen.getByRole("button", { name: /Add server/ }));
    const form = screen.getByRole("form", { name: "Add MCP server" });
    await user.type(within(form).getByPlaceholderText("filesystem"), "docs");
    await user.click(within(form).getByRole("button", { name: "url" }));
    await user.type(
      within(form).getByPlaceholderText("https://example.com/mcp"),
      "https://x.dev/mcp",
    );
    await user.click(within(form).getByRole("button", { name: /Add header/ }));
    await user.type(within(form).getByLabelText("Header name"), "Authorization");
    const value = within(form).getByLabelText("Value for Authorization");
    expect(value).toHaveAttribute("type", "password");
    await user.type(value, "Bearer secret");
    await user.click(within(form).getByRole("button", { name: "Add server" }));

    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
    expect(mocks.save.mock.calls[0][0]).toMatchObject({
      id: null,
      name: "docs",
      transport: "http",
      url: "https://x.dev/mcp",
      headers: [{ key: "Authorization", value: "Bearer secret" }],
      env: [],
    });
    expect(await screen.findByText("Reloaded 1 Pi project.")).toBeInTheDocument();
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
  });

  it("imports pasted JSON, toggles servers, and surfaces errors", async () => {
    mocks.list.mockResolvedValue([files]);
    mocks.importConnectors.mockRejectedValue("Paste a JSON object with an mcpServers map");
    mocks.setEnabled.mockResolvedValue({
      connectors: [{ ...files, enabled: false }],
      restartedProjectIds: [],
      warnings: ["Saved. Pi was not reloaded: busy."],
    });
    const user = userEvent.setup();
    render(<ConnectorsSettings />);
    await screen.findByRole("button", { name: /^files/ });

    await user.click(screen.getByRole("button", { name: /Paste JSON/ }));
    await user.type(screen.getByRole("textbox"), "nope");
    await user.click(screen.getByRole("button", { name: "Import" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("mcpServers map");
    expect(mocks.importConnectors).toHaveBeenCalledWith("nope");

    await user.click(screen.getByRole("button", { name: "Disable files" }));
    expect(mocks.setEnabled).toHaveBeenCalledWith("c1", false);
    expect(await screen.findByText("Saved. Pi was not reloaded: busy.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^files/ })).toHaveTextContent("Off");
  });
});
