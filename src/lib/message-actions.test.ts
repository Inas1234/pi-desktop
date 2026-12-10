import { describe, expect, it } from "vitest";

import { lastAssistantId, planFork } from "@/lib/message-actions";
import type { MessageItem, TranscriptItem } from "@/lib/types";

function message(id: string, role: "user" | "assistant", text: string): MessageItem {
  return { id, type: "message", role, text, reasoning: "", complete: true };
}

const transcript: TranscriptItem[] = [
  message("u1", "user", "first question"),
  message("a1", "assistant", "first answer"),
  {
    id: "tool-1",
    type: "tool",
    name: "bash",
    args: {},
    output: "",
    status: "success",
    isError: false,
    details: null,
    detailsTruncated: false,
    argsTruncated: false,
  },
  message("u2", "user", "second question"),
  message("a2", "assistant", "second answer"),
];

describe("message action planning", () => {
  it("edits a user message by forking before it and sending the new text", () => {
    expect(planFork(transcript, "u1", "edit", "  better question ")).toEqual({
      request: { entryId: "u1", text: "first question", userIndexFromEnd: 1 },
      followUp: { kind: "send", text: "better question" },
    });
    expect(planFork(transcript, "u1", "edit", "   ")).toBeNull();
  });

  it("retries the latest reply by forking at its prompt and resending it", () => {
    expect(planFork(transcript, "a2", "retry")).toEqual({
      request: { entryId: "u2", text: "second question", userIndexFromEnd: 0 },
      followUp: { kind: "send", text: "second question" },
    });
  });

  it("prefills instead of resending an image-only prompt", () => {
    const imageOnly = [message("u", "user", ""), message("a", "assistant", "saw it")];
    expect(planFork(imageOnly, "a", "retry")?.followUp).toEqual({ kind: "prefill", text: null });
  });

  it("forks an earlier reply at the next prompt and clones after the latest reply", () => {
    expect(planFork(transcript, "a1", "fork")).toEqual({
      request: { entryId: "u2", text: "second question", userIndexFromEnd: 0 },
      followUp: { kind: "none" },
    });
    expect(planFork(transcript, "a2", "fork")).toEqual({
      request: { cloneCurrent: true },
      followUp: { kind: "none" },
    });
  });

  it("forks from a user message and prefills the composer with Pi's returned text", () => {
    expect(planFork(transcript, "u2", "fork")?.followUp).toEqual({ kind: "prefill", text: null });
  });

  it("ignores unknown or non-message targets", () => {
    expect(planFork(transcript, "missing", "fork")).toBeNull();
    expect(planFork(transcript, "tool-1", "fork")).toBeNull();
    expect(planFork(transcript, "u1", "retry")).toBeNull();
  });

  it("finds the latest assistant reply", () => {
    expect(lastAssistantId(transcript)).toBe("a2");
    expect(lastAssistantId([message("u", "user", "hi")])).toBeNull();
  });

  it("resends attachments when retrying or editing a prompt that had them", () => {
    const withFiles: TranscriptItem[] = [
      { ...message("u1", "user", ""), attachments: [{ name: "C:/docs/notes.md" }] },
      message("a1", "assistant", "answer"),
    ];
    expect(planFork(withFiles, "a1", "retry")?.followUp).toEqual({
      kind: "send",
      text: "",
      attachments: ["C:/docs/notes.md"],
    });
    expect(planFork(withFiles, "u1", "edit", "again")?.followUp).toEqual({
      kind: "send",
      text: "again",
      attachments: ["C:/docs/notes.md"],
    });
  });
});
