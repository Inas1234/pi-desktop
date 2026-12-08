import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ChangesPanel } from "@/components/changes-panel";
import type { ChangesReport, FileDiff, ProjectRecord, ToolItem } from "@/lib/types";
import { appStore, createRuntime } from "@/stores/app-store";

const mocks = vi.hoisted(() => ({
  listChanges: vi.fn(),
  fileDiff: vi.fn(),
  discardFileChange: vi.fn(),
  openChangedFile: vi.fn(),
}));

vi.mock("@/lib/bridge", () => ({ desktop: mocks }));

const project: ProjectRecord = {
  id: "project",
  name: "Example",
  path: "C:\\repo",
  trusted: true,
  activeSession: null,
  createdAt: "2026-01-01T00:00:00Z",
  lastOpenedAt: "2026-01-01T00:00:00Z",
};

const gitReport: ChangesReport = {
  source: "git",
  repoRoot: "C:/repo",
  truncated: false,
  message: null,
  files: [
    { path: "src/app.ts", status: "modified", added: 2, removed: 1, binary: false },
    { path: "notes.md", status: "untracked", added: 3, removed: 0, binary: false },
  ],
};

function diff(overrides: Partial<FileDiff>): FileDiff {
  return {
    path: "src/app.ts",
    status: "modified",
    binary: false,
    tooLarge: false,
    patch: "@@ -1,2 +1,3 @@\n keep\n-old line\n+new line\n+another\n",
    added: 2,
    removed: 1,
    message: null,
    ...overrides,
  };
}

function editTool(path: string): ToolItem {
  return {
    id: `edit-${path}`,
    type: "tool",
    name: "edit",
    args: { path, oldText: "old line", newText: "new line" },
    output: "",
    status: "success",
    isError: false,
    details: null,
    detailsTruncated: false,
    argsTruncated: false,
  };
}

// jsdom has no layout; give the virtualized diff a viewport so rows render.
const layout = {
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
};

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get: () => 600,
  });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get: () => 800,
  });
});

afterAll(() => {
  if (layout.offsetHeight) {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", layout.offsetHeight);
  }
  if (layout.offsetWidth) {
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", layout.offsetWidth);
  }
});

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe("ChangesPanel", () => {
  it("lists git files with counts and chat attribution, then renders the unified diff", async () => {
    mocks.listChanges.mockResolvedValue(gitReport);
    mocks.fileDiff.mockImplementation((_project: string, path: string) =>
      Promise.resolve(
        path === "src/app.ts" ? diff({}) : diff({ path, patch: "@@ -0,0 +1 @@\n+hi\n" }),
      ),
    );
    const runtime = { ...createRuntime(), messages: [editTool("C:\\repo\\src\\app.ts")] };

    render(<ChangesPanel project={project} runtime={runtime} />);

    const list = await screen.findByRole("list", { name: "Changed files" });
    const rows = within(list).getAllByRole("button");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("app.ts");
    expect(rows[0]).toHaveTextContent("+2");
    expect(rows[0]).toHaveTextContent("-1");
    expect(rows[0]).toHaveTextContent("chat");
    expect(rows[1]).not.toHaveTextContent("chat");

    const view = await screen.findByRole("region", { name: "Diff of src/app.ts" });
    expect(view).toHaveTextContent("old line");
    expect(view).toHaveTextContent("new line");
    expect(view.querySelectorAll('.diff-row[data-kind="add"]')).toHaveLength(2);
    expect(view.querySelectorAll('.diff-row[data-kind="del"]')).toHaveLength(1);
    expect(mocks.fileDiff).toHaveBeenCalledWith("project", "src/app.ts");
  });

  it("switches to the split view and filters to this chat", async () => {
    const user = userEvent.setup();
    mocks.listChanges.mockResolvedValue(gitReport);
    mocks.fileDiff.mockResolvedValue(diff({}));
    const runtime = { ...createRuntime(), messages: [editTool("src/app.ts")] };

    render(<ChangesPanel project={project} runtime={runtime} />);
    await screen.findByRole("region", { name: "Diff of src/app.ts" });

    await user.click(screen.getByRole("button", { name: "Show split diff" }));
    const view = screen.getByRole("region", { name: "Diff of src/app.ts" });
    expect(view).toHaveAttribute("data-mode", "split");
    const pair = view.querySelector(".diff-split:has(.diff-cell[data-kind='del'])");
    expect(pair).toHaveTextContent("old line");
    expect(pair).toHaveTextContent("new line");

    await user.click(screen.getByRole("button", { name: "all files" }));
    expect(within(screen.getByRole("list")).getAllByRole("button")).toHaveLength(1);
  });

  it("shows the too-large state instead of rendering the diff", async () => {
    mocks.listChanges.mockResolvedValue(gitReport);
    mocks.fileDiff.mockResolvedValue(diff({ patch: null, tooLarge: true }));

    render(<ChangesPanel project={project} runtime={createRuntime()} />);

    expect(await screen.findByText("Diff too large to show")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /Diff of/ })).not.toBeInTheDocument();
  });

  it("asks for confirmation before discarding and refreshes afterwards", async () => {
    const user = userEvent.setup();
    mocks.listChanges.mockResolvedValue(gitReport);
    mocks.fileDiff.mockResolvedValue(diff({}));
    mocks.discardFileChange.mockResolvedValue(undefined);

    render(<ChangesPanel project={project} runtime={createRuntime()} />);
    await screen.findByRole("region", { name: "Diff of src/app.ts" });

    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(mocks.discardFileChange).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Recycle Bin");

    const callsBefore = mocks.listChanges.mock.calls.length;
    await user.click(within(dialog).getByRole("button", { name: "Discard changes" }));
    expect(mocks.discardFileChange).toHaveBeenCalledWith("project", "src/app.ts");
    await waitFor(() => expect(mocks.listChanges.mock.calls.length).toBeGreaterThan(callsBefore));
  });

  it("falls back to the chat's tool calls outside git", async () => {
    mocks.listChanges.mockResolvedValue({
      source: "none",
      repoRoot: null,
      truncated: false,
      message: "Not a git repository. Showing files Pi edited in this chat.",
      files: [],
    } satisfies ChangesReport);
    const runtime = { ...createRuntime(), messages: [editTool("src/app.ts")] };

    render(<ChangesPanel project={project} runtime={runtime} />);

    expect(await screen.findByText(/Not a git repository/)).toBeInTheDocument();
    const view = await screen.findByRole("region", { name: "Diff of src/app.ts" });
    expect(view).toHaveTextContent("old line");
    expect(mocks.fileDiff).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Discard changes" })).not.toBeInTheDocument();
  });

  it("closes on Escape", async () => {
    const user = userEvent.setup();
    mocks.listChanges.mockResolvedValue({ ...gitReport, files: [] });
    appStore.setChangesOpen(true);

    render(<ChangesPanel project={project} runtime={createRuntime()} />);
    await screen.findByText("Working tree clean.");
    await user.keyboard("{Escape}");

    expect(appStore.getSnapshot().changesOpen).toBe(false);
  });
});
