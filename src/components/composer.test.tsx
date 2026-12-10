import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const dialog = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);

import { Composer } from "@/components/composer";
import type { PiCommand, ProjectRecord } from "@/lib/types";
import { appStore, createRuntime } from "@/stores/app-store";

const project: ProjectRecord = {
  id: "project",
  name: "Project",
  path: "D:\\Project",
  trusted: true,
  activeSession: null,
  createdAt: "2026-07-19T00:00:00Z",
  lastOpenedAt: "2026-07-19T00:00:00Z",
};

const catalog: PiCommand[] = [
  {
    name: "settings",
    description: "Open settings menu",
    source: "builtin",
    invocation: "interactive",
  },
  {
    name: "model",
    description: "Select model",
    argumentHint: "<provider/model>",
    source: "builtin",
    invocation: "interactive",
  },
  {
    name: "compact",
    description: "Manually compact context",
    source: "builtin",
    invocation: "interactive",
  },
];

describe("Composer command catalog", () => {
  afterEach(() => vi.restoreAllMocks());

  it("renders Pi catalog order, argument hints, and terminal-only labels", async () => {
    const runtime = createRuntime();
    runtime.commands = catalog;
    const user = userEvent.setup();
    render(<Composer project={project} runtime={runtime} />);

    await user.type(screen.getByRole("textbox", { name: "Message Pi" }), "/");

    const options = screen.getAllByRole("option");
    expect(options.slice(0, 3).map((option) => option.textContent)).toEqual([
      "/settingsOpen settings menu",
      "/model <provider/model>Select model",
      "/compactManually compact contextCLI",
    ]);
  });

  it("does not send terminal-only commands to the model", async () => {
    const runtime = createRuntime();
    runtime.commands = catalog;
    const showError = vi.spyOn(appStore, "showError").mockImplementation(() => undefined);
    const send = vi.spyOn(appStore, "send").mockResolvedValue(true);
    const user = userEvent.setup();
    render(<Composer project={project} runtime={runtime} />);

    await user.type(screen.getByRole("textbox", { name: "Message Pi" }), "/compact ");
    await user.keyboard("{Enter}");

    expect(showError).toHaveBeenCalledWith(expect.stringContaining("Pi's terminal UI"));
    expect(send).not.toHaveBeenCalled();
  });

  it("does not accept a prompt until the selected session is ready", () => {
    const runtime = createRuntime();
    runtime.sessionSwitchingTo = "D:\\sessions\\next.jsonl";

    render(<Composer project={project} runtime={runtime} />);

    expect(screen.getByRole("textbox", { name: "Message Pi" })).toBeDisabled();
    expect(screen.getByText("Opening session...")).toBeVisible();
  });

  it("opens the model menu from the Ctrl+L event and from its control", async () => {
    const runtime = createRuntime();
    runtime.models = [{ id: "gpt-5", name: "GPT-5", provider: "openai", reasoning: true }];
    runtime.state = { model: runtime.models[0], thinkingLevel: "low" };
    const user = userEvent.setup();
    render(<Composer project={project} runtime={runtime} />);

    expect(screen.getByTitle("Choose account and model (Ctrl+L)")).toHaveTextContent("GPT-5");
    act(() => {
      window.dispatchEvent(new Event("pi:model-picker"));
    });

    expect(await screen.findByRole("textbox", { name: "Search models" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: /GPT-5/ })).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("textbox", { name: "Search models" })).not.toBeInTheDocument(),
    );
  });

  it("labels the thinking control and cycles it with Shift+Tab", async () => {
    const runtime = createRuntime();
    runtime.state = {
      model: { id: "gpt-5", provider: "openai", reasoning: true },
      thinkingLevel: "high",
    };
    const setThinking = vi.spyOn(appStore, "setThinking").mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<Composer project={project} runtime={runtime} />);

    expect(screen.getByRole("button", { name: "Thinking: High" })).toBeEnabled();
    await user.click(screen.getByRole("textbox", { name: "Message Pi" }));
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(setThinking).toHaveBeenCalledWith("project", "xhigh");

    await user.click(screen.getByRole("button", { name: "Thinking: High" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Off" }));
    expect(setThinking).toHaveBeenLastCalledWith("project", "off");
  });

  it("disables thinking for a model that cannot reason", async () => {
    const runtime = createRuntime();
    runtime.state = { model: { id: "small", provider: "openai", reasoning: false } };
    const setThinking = vi.spyOn(appStore, "setThinking").mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<Composer project={project} runtime={runtime} />);

    expect(
      screen.getByRole("button", { name: "Thinking is not available for this model" }),
    ).toBeDisabled();
    await user.click(screen.getByRole("textbox", { name: "Message Pi" }));
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(setThinking).not.toHaveBeenCalled();
  });

  it("keeps input disabled during a concurrent new-session handoff", () => {
    const runtime = createRuntime();
    runtime.isStreaming = true;
    runtime.isSettled = false;
    runtime.sessionTransitionPending = {
      kind: "new",
      fromSessionId: "current",
    };

    render(<Composer project={project} runtime={runtime} />);

    expect(screen.getByRole("textbox", { name: "Message Pi" })).toBeDisabled();
    expect(screen.getByText("Opening new session...")).toBeVisible();
  });

  it("attaches any files from the picker as chips and sends them with the prompt", async () => {
    const runtime = createRuntime();
    dialog.open.mockResolvedValue(["D:\\Project\\shot.png", "C:\\Docs\\notes.md"]);
    const send = vi.spyOn(appStore, "send").mockResolvedValue(true);
    const user = userEvent.setup();
    render(<Composer project={project} runtime={runtime} />);

    await user.click(screen.getByRole("button", { name: "Attach files" }));
    expect(await screen.findByText("notes.md")).toBeInTheDocument();
    expect(screen.getByText("shot.png")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message Pi" })).toHaveValue("");

    await user.type(screen.getByRole("textbox", { name: "Message Pi" }), "summarise");
    await user.keyboard("{Enter}");
    expect(send).toHaveBeenCalledWith(
      "project",
      "summarise",
      ["D:\\Project\\shot.png", "C:\\Docs\\notes.md"],
      "prompt",
    );
    await waitFor(() => expect(screen.queryByText("notes.md")).not.toBeInTheDocument());
  });

  it("limits attachments to ten files", async () => {
    const runtime = createRuntime();
    dialog.open.mockResolvedValue(Array.from({ length: 11 }, (_, index) => `C:\\f${index}.txt`));
    const showError = vi.spyOn(appStore, "showError").mockImplementation(() => undefined);
    const user = userEvent.setup();
    render(<Composer project={project} runtime={runtime} />);
    await user.click(screen.getByRole("button", { name: "Attach files" }));
    await screen.findByText("f9.txt");
    expect(screen.queryByText("f10.txt")).not.toBeInTheDocument();
    expect(showError).toHaveBeenCalledWith("Attach no more than 10 files at once.");
  });

  it("restores the prompt and attachments when sending fails", async () => {
    const runtime = createRuntime();
    dialog.open.mockResolvedValue(["C:\\Docs\\big.log"]);
    vi.spyOn(appStore, "send").mockResolvedValue(false);
    const user = userEvent.setup();
    render(<Composer project={project} runtime={runtime} />);
    await user.click(screen.getByRole("button", { name: "Attach files" }));
    await screen.findByText("big.log");
    await user.type(screen.getByRole("textbox", { name: "Message Pi" }), "read this");
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Message Pi" })).toHaveValue("read this"),
    );
    expect(screen.getByText("big.log")).toBeInTheDocument();
  });
});
