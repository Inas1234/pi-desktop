// Replays Pi RPC streams recorded from real Pi releases (see src-tauri/tests/fixtures/pi-rpc) through
// the reducer. The raw recordings are used, so the store's own guards are tested even for events
// Rust already filters before IPC.

import type { AppStoreState, PiMessage } from "@/lib/types";
import { createRuntime, normalizeMessages, reduceEvent } from "@/stores/app-store";
import pi080Prompt from "../../src-tauri/tests/fixtures/pi-rpc/pi-0.80.10-prompt.jsonl?raw";
import pi180Prompt from "../../src-tauri/tests/fixtures/pi-rpc/pi-1.8.0-prompt.jsonl?raw";
import pi180Session from "../../src-tauri/tests/fixtures/pi-rpc/pi-1.8.0-session.jsonl?raw";

function records(jsonl: string): Record<string, unknown>[] {
  return jsonl
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function state(): AppStoreState {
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
    runtimes: { project: createRuntime() },
    sidebarOpen: true,
    settingsOpen: false,
    commandPaletteOpen: false,
    packagesOpen: false,
    lastEventSeq: 0,
  };
}

/** Feeds a recording's events (after the prompt response) to the reducer one by one. */
function replay(recording: string): AppStoreState {
  const [response, ...events] = records(recording);
  expect(response).toMatchObject({ type: "response", command: "prompt", success: true });
  return events.reduce(
    (current, event, index) =>
      reduceEvent(current, { seq: index + 1, projectId: "project", type: "pi_event", event }),
    state(),
  );
}

function transcript(current: AppStoreState) {
  return current.runtimes.project.messages.map((item) =>
    item.type === "message"
      ? `${item.role}: ${item.text}`
      : item.type === "tool"
        ? `tool ${item.name} ${item.status}: ${item.output.trim()}`
        : `${item.type}: ${"label" in item ? item.label : ""}`,
  );
}

describe("recorded Pi RPC streams", () => {
  const expected = [
    "user: read hello",
    "assistant: Let me look.",
    "tool read success: hi",
    "assistant: Hello world",
  ];

  it("renders a Pi 0.80.10 run", () => {
    const current = replay(pi080Prompt);
    expect(transcript(current)).toEqual(expected);
    expect(current.runtimes.project.isSettled).toBe(true);
    expect(current.runtimes.project.isStreaming).toBe(false);
  });

  it("renders the same Pi 1.8.0 run without its system prompt message", () => {
    const events = records(pi180Prompt);
    // The recording really carries the 1.x differences this test guards.
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message_start",
        message: expect.objectContaining({ role: "system" }),
      }),
    );
    expect(events[0]).toMatchObject({ data: { disposition: "started" } });
    expect(events.at(-1)).toEqual({ type: "agent_settled", aborted: false });
    expect(
      events.filter((event) => event.type === "message_update").every((event) => !event.message),
    ).toBe(true);

    const current = replay(pi180Prompt);
    expect(transcript(current)).toEqual(expected);
    expect(current.runtimes.project.isSettled).toBe(true);
    expect(current.runtimes.project.currentAssistantId).toBeNull();
  });

  it("drops the system prompt from a Pi 1.8.0 message history", () => {
    const messages = records(pi180Session)
      .filter((entry) => entry.type === "message")
      .map((entry) => ({ ...(entry.message as PiMessage), id: String(entry.id) }));
    expect(messages[0].role).toBe("system");

    const items = normalizeMessages(messages);
    expect(items.map((item) => (item.type === "message" ? item.role : item.type))).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
  });
});
