import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Composer } from "@/components/composer";
import { MessageActions } from "@/components/message-actions";
import { ShortcutHelp } from "@/components/shortcut-help";
import { organizeSessions, Sidebar } from "@/components/sidebar";
import { desktop } from "@/lib/bridge";
import { rememberPrompt, saveDraft } from "@/lib/composer-memory";
import { qolDesktop } from "@/lib/qol-bridge";
import type {
  AppStoreState,
  MessageItem,
  ProjectRecord,
  ProjectRuntime,
  SessionSummary,
} from "@/lib/types";
import { appStore, createRuntime } from "@/stores/app-store";

const project: ProjectRecord = {
  id: "project",
  name: "Project",
  path: "D:\\Project",
  trusted: true,
  activeSession: "D:\\sessions\\a.jsonl",
  createdAt: "",
  lastOpenedAt: "",
};

function session(id: string, active = false): SessionSummary {
  return {
    id,
    path: `D:\\sessions\\${id}.jsonl`,
    name: `Chat ${id}`,
    preview: null,
    messageCount: 2,
    updatedAt: "2026-07-18T12:00:00Z",
    isActive: active,
  };
}

function message(id: string, role: "user" | "assistant", text: string): MessageItem {
  return { id, type: "message", role, text, reasoning: "", complete: true };
}

function state(runtime: ProjectRuntime, extra: Partial<AppStoreState> = {}): AppStoreState {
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
    environment: null,
    providers: [],
    dismissedNotificationKeys: [],
    runtimes: { project: runtime },
    sidebarOpen: true,
    settingsOpen: false,
    commandPaletteOpen: false,
    packagesOpen: false,
    lastEventSeq: 0,
    ...extra,
  };
}

function settledRuntime(): ProjectRuntime {
  const runtime = createRuntime();
  runtime.connection = "connected";
  runtime.state = { sessionId: "a", sessionFile: "D:\\sessions\\a.jsonl" };
  runtime.messages = [
    message("u1", "user", "first"),
    message("a1", "assistant", "one"),
    message("u2", "user", "second"),
    message("a2", "assistant", "two"),
  ];
  return runtime;
}

describe("message actions", () => {
  afterEach(() => vi.restoreAllMocks());

  it("offers retry only on the latest reply and edit only on user messages", () => {
    const { rerender } = render(
      <MessageActions
        projectId="project"
        message={message("a1", "assistant", "one")}
        isLastAssistant={false}
        idle
      />,
    );
    expect(screen.queryByRole("button", { name: "Retry response" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit and resend" })).toBeNull();
    expect(screen.getByRole("button", { name: "Fork chat from here" })).toBeEnabled();

    rerender(
      <MessageActions
        projectId="project"
        message={message("a2", "assistant", "two")}
        isLastAssistant
        idle={false}
      />,
    );
    expect(screen.getByRole("button", { name: "Retry response" })).toBeDisabled();

    rerender(
      <MessageActions
        projectId="project"
        message={message("u1", "user", "first")}
        isLastAssistant={false}
        idle
      />,
    );
    expect(screen.getByRole("button", { name: "Edit and resend" })).toBeEnabled();
  });

  it("copies the message text", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    render(
      <MessageActions
        projectId="project"
        message={message("a1", "assistant", "copy me")}
        isLastAssistant
        idle
      />,
    );
    await user.click(screen.getByRole("button", { name: "Copy message" }));
    expect(writeText).toHaveBeenCalledWith("copy me");
  });

  it("edits a prompt by forking through Pi and sending the new text", async () => {
    appStore._replaceForTest(state(settledRuntime()));
    const fork = vi
      .spyOn(qolDesktop, "forkSession")
      .mockResolvedValue({ cancelled: false, text: "first" });
    const send = vi.spyOn(desktop, "sendPrompt").mockResolvedValue(undefined);
    vi.spyOn(desktop, "listSessions").mockResolvedValue([]);
    const user = userEvent.setup();
    render(
      <MessageActions
        projectId="project"
        message={message("u1", "user", "first")}
        isLastAssistant={false}
        idle
      />,
    );

    await user.click(screen.getByRole("button", { name: "Edit and resend" }));
    const editor = screen.getByRole("textbox", { name: "Edit message" });
    await user.clear(editor);
    await user.type(editor, "rewritten{Enter}");

    await waitFor(() => expect(send).toHaveBeenCalledWith("project", "rewritten", []));
    expect(fork).toHaveBeenCalledWith("project", {
      entryId: "u1",
      text: "first",
      userIndexFromEnd: 1,
    });
  });

  it("restores the previous session state when an extension cancels a fork", async () => {
    appStore._replaceForTest(state(settledRuntime()));
    vi.spyOn(qolDesktop, "forkSession").mockResolvedValue({ cancelled: true, text: null });
    const send = vi.spyOn(desktop, "sendPrompt").mockResolvedValue(undefined);

    await appStore.forkFromMessage("project", "a2", "retry");

    const snapshot = appStore.getSnapshot();
    expect(snapshot.runtimes.project.sessionTransitionPending).toBeNull();
    expect(snapshot.error).toContain("cancelled");
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses to fork while Pi is running", async () => {
    const runtime = settledRuntime();
    runtime.isStreaming = true;
    runtime.isSettled = false;
    appStore._replaceForTest(state(runtime));
    const fork = vi.spyOn(qolDesktop, "forkSession");

    await appStore.forkFromMessage("project", "a2", "retry");

    expect(fork).not.toHaveBeenCalled();
    expect(appStore.getSnapshot().error).toContain("Wait for Pi");
  });
});

describe("composer quality of life", () => {
  afterEach(() => vi.restoreAllMocks());

  it("recalls earlier prompts with the up arrow on an empty composer", async () => {
    rememberPrompt("project", "older prompt");
    rememberPrompt("project", "newest prompt");
    const user = userEvent.setup();
    render(<Composer project={project} runtime={settledRuntime()} />);
    const input = screen.getByRole("textbox", { name: "Message Pi" });

    await user.click(input);
    await user.keyboard("{ArrowUp}");
    expect(input).toHaveValue("newest prompt");
    await user.keyboard("{ArrowUp}");
    expect(input).toHaveValue("older prompt");
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(input).toHaveValue("");
  });

  it("restores the unsent draft of each chat", () => {
    saveDraft("session:d:\\sessions\\a.jsonl", "draft for a");
    const runtime = settledRuntime();
    const { rerender } = render(<Composer project={project} runtime={runtime} />);
    const input = screen.getByRole("textbox", { name: "Message Pi" });
    expect(input).toHaveValue("draft for a");

    const other = settledRuntime();
    other.state = { sessionId: "b", sessionFile: "D:\\sessions\\b.jsonl" };
    rerender(<Composer project={project} runtime={other} />);
    expect(input).toHaveValue("");

    rerender(<Composer project={project} runtime={runtime} />);
    expect(input).toHaveValue("draft for a");
  });

  it("completes @mentions from the project file search", async () => {
    const search = vi
      .spyOn(qolDesktop, "searchProjectFiles")
      .mockResolvedValue([{ path: "src/components/composer.tsx", isDir: false }]);
    const user = userEvent.setup();
    render(<Composer project={project} runtime={settledRuntime()} />);
    const input = screen.getByRole("textbox", { name: "Message Pi" });

    await user.type(input, "read @comp");
    expect(search).toHaveBeenLastCalledWith("project", "comp", 12);
    expect(await screen.findByRole("option", { name: /composer\.tsx/ })).toBeVisible();
    await user.keyboard("{Tab}");

    expect(input).toHaveValue("read @src/components/composer.tsx ");
  });
});

describe("chat organisation", () => {
  afterEach(() => vi.restoreAllMocks());

  it("lists pinned chats first and hides archived ones unless shown", () => {
    const sessions = [session("a"), session("b"), session("c"), session("d", true)];
    const marks = {
      pinned: ["d:/sessions/c.jsonl"],
      archived: ["D:\\sessions\\b.jsonl", "D:\\sessions\\d.jsonl"],
    };
    const hidden = organizeSessions(sessions, marks, false);
    expect(hidden.sessions.map((item) => item.id)).toEqual(["c", "a", "d"]);
    expect(hidden.archivedCount).toBe(2);
    expect(organizeSessions(sessions, marks, true).sessions.map((item) => item.id)).toEqual([
      "c",
      "a",
      "b",
      "d",
    ]);
  });

  it("pins a chat from its actions menu", async () => {
    const runtime = settledRuntime();
    runtime.sessions = [session("a", true), session("b")];
    runtime.sessionsLoaded = true;
    appStore._replaceForTest(state(runtime));
    const setMark = vi
      .spyOn(qolDesktop, "setChatMark")
      .mockResolvedValue({ pinned: ["D:\\sessions\\b.jsonl"], archived: [] });
    const user = userEvent.setup();
    render(<Sidebar />);

    await user.click(screen.getByRole("button", { name: "Chat actions for Chat b" }));
    await user.click(await screen.findByRole("menuitem", { name: "Pin" }));

    await waitFor(() =>
      expect(setMark).toHaveBeenCalledWith("project", "D:\\sessions\\b.jsonl", "pinned", true),
    );
    await waitFor(() =>
      expect(appStore.getSnapshot().chatMarks?.project?.pinned).toEqual(["D:\\sessions\\b.jsonl"]),
    );
    const rows = screen
      .getAllByRole("button", { name: /^Open session/ })
      .map((row) => row.getAttribute("aria-label"));
    expect(rows).toEqual(["Open session Chat b", "Open session Chat a"]);
  });

  it("renames a chat inline", async () => {
    const runtime = settledRuntime();
    runtime.sessions = [session("a", true)];
    runtime.sessionsLoaded = true;
    appStore._replaceForTest(state(runtime));
    const rename = vi.spyOn(qolDesktop, "renameSessionAt").mockResolvedValue(undefined);
    vi.spyOn(desktop, "listSessions").mockResolvedValue(runtime.sessions);
    const user = userEvent.setup();
    render(<Sidebar />);

    await user.click(screen.getByRole("button", { name: "Chat actions for Chat a" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: "Rename Chat a" });
    await user.clear(input);
    await user.type(input, "Auth refactor{Enter}");

    await waitFor(() =>
      expect(rename).toHaveBeenCalledWith("project", "D:\\sessions\\a.jsonl", "Auth refactor"),
    );
  });

  it("searches message text when Enter is pressed in the sidebar search", async () => {
    const runtime = settledRuntime();
    runtime.sessions = [session("a", true)];
    runtime.sessionsLoaded = true;
    appStore._replaceForTest(state(runtime));
    const search = vi.spyOn(qolDesktop, "searchSessions").mockResolvedValue({
      hits: [
        {
          id: "b",
          path: "D:\\sessions\\b.jsonl",
          name: "Old chat",
          preview: null,
          snippet: "the login bug",
          matchCount: 2,
          updatedAt: "2026-07-18T12:00:00Z",
        },
      ],
      nextCursor: null,
    });
    const user = userEvent.setup();
    render(<Sidebar />);

    await user.type(screen.getByRole("textbox", { name: "Search sessions" }), "login{Enter}");

    expect(search).toHaveBeenCalledWith("project", "login", 0, 20);
    expect(await screen.findByText("the login bug")).toBeVisible();
    expect(screen.getByText(/2 matches/)).toBeVisible();
  });
});

describe("shortcut help", () => {
  it("lists app and composer shortcuts including the quick-entry hotkey", () => {
    appStore._replaceForTest(
      state(createRuntime(), {
        shortcutsOpen: true,
        settings: {
          theme: "system",
          idleTimeoutMinutes: 10,
          sidebarCollapsed: false,
          piPath: null,
          activeProjectId: "project",
          showReasoning: true,
          quickEntryShortcut: "Ctrl+Shift+Space",
        },
      }),
    );
    render(<ShortcutHelp />);
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
    expect(screen.getByText("New chat")).toBeVisible();
    expect(screen.getByText("Quick entry from anywhere")).toBeVisible();
    expect(screen.getAllByText("Space").length).toBeGreaterThan(0);
  });
});
