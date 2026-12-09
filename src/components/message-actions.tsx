import { Check, Copy, GitBranch, Pencil, RotateCcw } from "lucide-react";
import { memo, useState } from "react";

import { Button } from "@/components/ui/button";
import type { MessageItem } from "@/lib/types";
import { appStore } from "@/stores/app-store";

interface MessageActionsProps {
  projectId: string;
  message: MessageItem;
  /** Retry only applies to the newest assistant reply. */
  isLastAssistant: boolean;
  /** False while Pi is running or a session change is pending. */
  idle: boolean;
}

export const MessageActions = memo(function MessageActions({
  projectId,
  message,
  isLastAssistant,
  idle,
}: MessageActionsProps) {
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.text);

  if (!message.complete) return null;

  async function copy() {
    try {
      await navigator.clipboard.writeText(message.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_200);
    } catch {
      appStore.showError("Could not copy to the clipboard.");
    }
  }

  function saveEdit() {
    const text = draft.trim();
    if (!text) return;
    setEditing(false);
    void appStore.forkFromMessage(projectId, message.id, "edit", text);
  }

  if (editing) {
    return (
      <div className="message-edit">
        <textarea
          aria-label="Edit message"
          value={draft}
          // biome-ignore lint/a11y/noAutofocus: the editor opens from an explicit Edit action.
          autoFocus
          rows={Math.min(10, Math.max(2, draft.split("\n").length))}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              setEditing(false);
              setDraft(message.text);
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              saveEdit();
            }
          }}
        />
        <div className="message-edit-actions">
          <small>Sends in a new forked chat · the original is kept</small>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setEditing(false);
              setDraft(message.text);
            }}
          >
            Cancel
          </Button>
          <Button size="sm" variant="primary" disabled={!draft.trim() || !idle} onClick={saveEdit}>
            Send
          </Button>
        </div>
      </div>
    );
  }

  const isUser = message.role === "user";
  return (
    <div className="message-actions" role="toolbar" aria-label="Message actions">
      <Button
        variant="ghost"
        size="compact"
        aria-label="Copy message"
        title="Copy message"
        disabled={!message.text}
        data-copied={copied}
        onClick={() => void copy()}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </Button>
      {isUser && (
        <Button
          variant="ghost"
          size="compact"
          aria-label="Edit and resend"
          title="Edit and resend in a forked chat"
          disabled={!idle}
          onClick={() => {
            setDraft(message.text);
            setEditing(true);
          }}
        >
          <Pencil size={13} />
        </Button>
      )}
      {!isUser && isLastAssistant && (
        <Button
          variant="ghost"
          size="compact"
          aria-label="Retry response"
          title="Retry in a forked chat"
          disabled={!idle}
          onClick={() => void appStore.forkFromMessage(projectId, message.id, "retry")}
        >
          <RotateCcw size={13} />
        </Button>
      )}
      <Button
        variant="ghost"
        size="compact"
        aria-label={isUser ? "Fork from this message" : "Fork chat from here"}
        title={
          isUser
            ? "Fork: new chat with the history before this message"
            : "Fork: new chat with the history up to this reply"
        }
        disabled={!idle}
        onClick={() => void appStore.forkFromMessage(projectId, message.id, "fork")}
      >
        <GitBranch size={13} />
      </Button>
    </div>
  );
});
