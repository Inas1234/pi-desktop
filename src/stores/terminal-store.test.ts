import type { TerminalEvent, TerminalInfo, TerminalShell } from "@/lib/types";

const mocks = vi.hoisted(() => ({
  openTerminal: vi.fn(),
  writeTerminal: vi.fn(),
  resizeTerminal: vi.fn(),
  closeTerminal: vi.fn(),
  listTerminalShells: vi.fn(),
  updateSettings: vi.fn(),
}));

vi.mock("@/lib/bridge", () => ({ desktop: mocks }));

let handlers: Record<string, (event: TerminalEvent) => void> = {};
let counter = 0;

async function load() {
  vi.resetModules();
  return import("@/stores/terminal-store");
}

beforeEach(() => {
  handlers = {};
  counter = 0;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.writeTerminal.mockResolvedValue(undefined);
  mocks.resizeTerminal.mockResolvedValue(undefined);
  mocks.closeTerminal.mockResolvedValue(undefined);
  mocks.listTerminalShells.mockResolvedValue([
    { id: "powershell", label: "PowerShell", available: true },
    { id: "pwsh", label: "PowerShell 7", available: false },
    { id: "cmd", label: "Command Prompt", available: true },
    { id: "gitBash", label: "Git Bash", available: true },
  ]);
  mocks.openTerminal.mockImplementation(
    async (
      projectId: string,
      shell: TerminalShell | null,
      _size: unknown,
      onEvent: (event: TerminalEvent) => void,
    ): Promise<TerminalInfo> => {
      counter += 1;
      const id = `t${counter}`;
      handlers[id] = onEvent;
      const resolved = shell ?? "powershell";
      return { id, projectId, shell: resolved, title: resolved, cwd: "C:\\repo" };
    },
  );
});

describe("terminal store", () => {
  it("stays unmounted and costs nothing until first opened", async () => {
    const { terminalStore } = await load();
    expect(terminalStore.getSnapshot()).toMatchObject({ open: false, mounted: false, tabs: [] });
    terminalStore.toggle(null);
    expect(terminalStore.getSnapshot().mounted).toBe(false);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
  });

  it("opens a tab on first toggle, then hides and shows without killing it", async () => {
    const { terminalStore } = await load();
    terminalStore.toggle("project");
    await vi.waitFor(() => expect(terminalStore.getSnapshot().tabs).toHaveLength(1));
    expect(mocks.openTerminal).toHaveBeenCalledWith(
      "project",
      null,
      { cols: 100, rows: 24 },
      expect.any(Function),
    );
    expect(terminalStore.getSnapshot()).toMatchObject({ open: true, activeTabId: "t1" });

    terminalStore.toggle("project");
    expect(terminalStore.getSnapshot()).toMatchObject({ open: false, mounted: true });
    terminalStore.toggle("project");
    expect(terminalStore.getSnapshot().open).toBe(true);
    expect(mocks.openTerminal).toHaveBeenCalledTimes(1);
    expect(mocks.closeTerminal).not.toHaveBeenCalled();
  });

  it("closing tabs kills them and the last close unloads the panel", async () => {
    const { terminalStore } = await load();
    await terminalStore.newTab("project");
    await terminalStore.newTab("project", "cmd");
    expect(terminalStore.getSnapshot().activeTabId).toBe("t2");

    await terminalStore.closeTab("t2");
    expect(mocks.closeTerminal).toHaveBeenCalledWith("t2");
    expect(terminalStore.getSnapshot()).toMatchObject({ activeTabId: "t1", mounted: true });

    await terminalStore.closeTab("t1");
    expect(terminalStore.getSnapshot()).toMatchObject({
      tabs: [],
      activeTabId: null,
      open: false,
      mounted: false,
    });
  });

  it("buffers output until a view attaches, bounded, and marks exits", async () => {
    const { terminalStore, MAX_BACKLOG_CHARS } = await load();
    await terminalStore.newTab("project");
    const chunk = "x".repeat(64 * 1024);
    for (let index = 0; index < 10; index += 1) handlers.t1({ type: "output", data: chunk });

    const written: string[] = [];
    const detach = terminalStore.attach("t1", {
      write: (data) => written.push(data),
      paste: () => false,
      focus: () => undefined,
    });
    expect(written.join("").length).toBeLessThanOrEqual(MAX_BACKLOG_CHARS);
    expect(written.length).toBeGreaterThan(0);

    handlers.t1({ type: "output", data: "live" });
    expect(written.at(-1)).toBe("live");
    handlers.t1({ type: "exit", code: 0 });
    expect(terminalStore.getSnapshot().tabs[0]).toMatchObject({ status: "exited", exitCode: 0 });
    expect(written.at(-1)).toContain("exited with code 0");

    terminalStore.write("t1", "ignored");
    expect(mocks.writeTerminal).not.toHaveBeenCalled();
    detach();
  });

  it("keeps output that arrives before the open command resolves", async () => {
    mocks.openTerminal.mockImplementationOnce(
      async (projectId: string, _shell: unknown, _size: unknown, onEvent) => {
        onEvent({ type: "output", data: "banner" });
        return { id: "early", projectId, shell: "cmd", title: "cmd", cwd: "C:\\repo" };
      },
    );
    const { terminalStore } = await load();
    await terminalStore.newTab("project");
    const written: string[] = [];
    terminalStore.attach("early", {
      write: (data) => written.push(data),
      paste: () => false,
      focus: () => undefined,
    });
    expect(written).toEqual(["banner"]);
  });

  it("surfaces open failures without leaving a tab behind", async () => {
    mocks.openTerminal.mockRejectedValueOnce(new Error("Git Bash was not found"));
    const { terminalStore } = await load();
    expect(await terminalStore.newTab("project", "gitBash")).toBeNull();
    expect(terminalStore.getSnapshot()).toMatchObject({
      tabs: [],
      notice: "Git Bash was not found",
      starting: false,
    });
  });

  it("types single-line snippets without pressing Enter", async () => {
    const { terminalStore } = await load();
    await terminalStore.newTab("project");
    await terminalStore.runSnippet("project", "powershell", "Get-ChildItem\n");
    expect(mocks.writeTerminal).toHaveBeenCalledWith("t1", "Get-ChildItem");
    expect(mocks.openTerminal).toHaveBeenCalledTimes(1);
  });

  it("bracket-pastes multi-line snippets or holds them for review", async () => {
    const { terminalStore } = await load();
    await terminalStore.newTab("project");
    let bracketed = false;
    const pasted: string[] = [];
    terminalStore.attach("t1", {
      write: () => undefined,
      paste: (text) => {
        if (!bracketed) return false;
        pasted.push(text);
        return true;
      },
      focus: () => undefined,
    });

    await terminalStore.runSnippet("project", "bash", "echo a\necho b");
    expect(pasted).toEqual([]);
    expect(mocks.writeTerminal).not.toHaveBeenCalled();
    expect(terminalStore.getSnapshot().pending).toEqual({
      terminalId: "t1",
      text: "echo a\necho b",
    });

    terminalStore.runPending();
    expect(mocks.writeTerminal).toHaveBeenCalledWith("t1", "echo a\recho b\r");
    expect(terminalStore.getSnapshot().pending).toBeNull();

    bracketed = true;
    await terminalStore.runSnippet("project", "bash", "echo c\necho d");
    expect(pasted).toEqual(["echo c\necho d"]);
    expect(mocks.writeTerminal).toHaveBeenCalledTimes(1);
  });

  it("opens a matching shell for a snippet when the project has no terminal", async () => {
    const { terminalStore } = await load();
    await terminalStore.runSnippet("project", "bash", "ls");
    expect(mocks.openTerminal).toHaveBeenCalledWith(
      "project",
      "gitBash",
      expect.anything(),
      expect.any(Function),
    );
    expect(mocks.writeTerminal).toHaveBeenCalledWith("t1", "ls");
  });

  it("ignores languages that are not runnable", async () => {
    const { terminalStore } = await load();
    await terminalStore.runSnippet("project", "json", "{}");
    expect(terminalStore.getSnapshot().mounted).toBe(false);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
  });

  it("clamps the panel height", async () => {
    const { terminalStore, MIN_TERMINAL_HEIGHT } = await load();
    terminalStore.setHeight(10);
    expect(terminalStore.getSnapshot().height).toBe(MIN_TERMINAL_HEIGHT);
    terminalStore.setHeight(100_000);
    expect(terminalStore.getSnapshot().height).toBe(Math.floor(window.innerHeight * 0.7));
  });
});
