import type { ForkRequest, MessageItem, TranscriptItem } from "@/lib/types";

/**
 * What to do once Pi has forked: send a prompt in the new session, put text in
 * the composer, or nothing (the fork already contains what the user wanted).
 */
export type ForkFollowUp =
  | { kind: "send"; text: string; attachments?: string[] }
  | { kind: "prefill"; text: string | null }
  | { kind: "none" };

export interface ForkPlan {
  request: ForkRequest;
  followUp: ForkFollowUp;
}

/** A send follow-up that re-attaches the files the original prompt had. */
function resend(message: MessageItem, text: string): ForkFollowUp {
  const attachments = message.attachments?.map((entry) => entry.name) ?? [];
  return attachments.length ? { kind: "send", text, attachments } : { kind: "send", text };
}

function isUserMessage(item: TranscriptItem): item is MessageItem {
  return item.type === "message" && item.role === "user";
}

/** Counts user messages after `index`; Pi lists forkable user messages in order. */
function userIndexFromEnd(messages: readonly TranscriptItem[], index: number): number {
  let count = 0;
  for (let cursor = index + 1; cursor < messages.length; cursor += 1) {
    if (isUserMessage(messages[cursor])) count += 1;
  }
  return count;
}

function forkAtUser(messages: readonly TranscriptItem[], index: number): ForkRequest {
  const message = messages[index] as MessageItem;
  return {
    entryId: message.id,
    text: message.text,
    userIndexFromEnd: userIndexFromEnd(messages, index),
  };
}

/** The newest assistant reply, which is the only one Retry applies to. */
export function lastAssistantId(messages: readonly TranscriptItem[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index];
    if (item.type === "message" && item.role === "assistant") return item.id;
  }
  return null;
}

/**
 * Pi forks *before* a user message (`fork`) or duplicates the whole branch
 * (`clone`). Every desktop action maps onto one of those two operations.
 */
export function planFork(
  messages: readonly TranscriptItem[],
  messageId: string,
  action: "fork" | "edit" | "retry",
  editedText?: string,
): ForkPlan | null {
  const index = messages.findIndex((item) => item.id === messageId);
  if (index < 0) return null;
  const target = messages[index];
  if (target.type !== "message") return null;

  if (target.role === "user") {
    if (action === "edit") {
      const text = editedText?.trim();
      if (!text) return null;
      return { request: forkAtUser(messages, index), followUp: resend(target, text) };
    }
    if (action === "fork") {
      return { request: forkAtUser(messages, index), followUp: { kind: "prefill", text: null } };
    }
    return null;
  }

  if (action === "retry") {
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const candidate = messages[cursor];
      if (isUserMessage(candidate)) {
        return {
          request: forkAtUser(messages, cursor),
          // A prompt with neither text nor attachments (old image-only prompts) is prefilled.
          followUp:
            candidate.text.trim() || candidate.attachments?.length
              ? resend(candidate, candidate.text)
              : { kind: "prefill", text: null },
        };
      }
    }
    return null;
  }

  if (action === "fork") {
    for (let cursor = index + 1; cursor < messages.length; cursor += 1) {
      if (isUserMessage(messages[cursor])) {
        return { request: forkAtUser(messages, cursor), followUp: { kind: "none" } };
      }
    }
    return { request: { cloneCurrent: true }, followUp: { kind: "none" } };
  }
  return null;
}
