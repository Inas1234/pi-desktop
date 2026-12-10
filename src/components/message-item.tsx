import * as Collapsible from "@radix-ui/react-collapsible";
import { ChevronRight, File as FileIcon, FileText, ImageIcon } from "lucide-react";
import { memo, useEffect, useRef } from "react";
import { ArtifactPreviewButtons } from "@/components/artifacts-host";
import { Markdown, preloadMarkdown } from "@/components/lazy-markdown";
import { relativeToProject } from "@/lib/changes";
import { openFileTarget } from "@/lib/file-links";
import { attachmentKind } from "@/lib/mentions";
import type { MessageItem as Message, MessageAttachment } from "@/lib/types";
import { fileName } from "@/lib/utils";
import { appStore } from "@/stores/app-store";

function activeProjectPath(): string | null {
  const snapshot = appStore.getSnapshot();
  return snapshot.projects.find((project) => project.id === snapshot.activeProjectId)?.path ?? null;
}

/** Files attached to a prompt. Project files open in the Files tab; others show their path. */
function AttachmentChips({ attachments }: { attachments: MessageAttachment[] }) {
  const root = activeProjectPath();
  return (
    <div className="message-attachments">
      {attachments.map(({ name }) => {
        const kind = attachmentKind(name);
        const Icon = kind === "image" ? ImageIcon : kind === "text" ? FileText : FileIcon;
        const label = fileName(name);
        const inside = root !== null && !relativeToProject(name, root).external;
        return inside ? (
          <button
            key={name}
            type="button"
            className="message-attachment"
            aria-label={`Open ${label}`}
            title={name}
            onClick={(event) => openFileTarget(name, event)}
          >
            <Icon size={12} aria-hidden="true" />
            {label}
          </button>
        ) : (
          <span key={name} className="message-attachment" title={name}>
            <Icon size={12} aria-hidden="true" />
            {label}
          </span>
        );
      })}
    </div>
  );
}

export const MessageItem = memo(function MessageItem({
  message,
  showReasoning,
}: {
  message: Message;
  showReasoning: boolean;
}) {
  // True only when this mounted row watched the reply stream in; a completed message that
  // scrolls back into view must not replay the settle fade.
  const streamedHere = useRef(!message.complete);

  useEffect(() => {
    if (!message.complete) void preloadMarkdown().catch(() => undefined);
  }, [message.complete]);

  return (
    <article className="message" data-role={message.role}>
      <div className="message-label">{message.role === "user" ? "> you" : "π pi"}</div>
      {message.attachments && message.attachments.length > 0 && (
        <AttachmentChips attachments={message.attachments} />
      )}
      {message.role === "assistant" && message.reasoning && showReasoning && (
        <Collapsible.Root className="reasoning-row">
          <Collapsible.Trigger className="reasoning-trigger">
            <ChevronRight size={12} /> [thinking]
          </Collapsible.Trigger>
          <Collapsible.Content className="reasoning-content">
            {message.reasoning}
          </Collapsible.Content>
        </Collapsible.Root>
      )}
      {(!message.complete || message.text || !message.error) && (
        <div className="message-body">
          {message.complete ? (
            <div className="message-settled" data-settle={streamedHere.current}>
              <Markdown fallback={<div className="streaming-text">{message.text}</div>}>
                {message.text}
              </Markdown>
            </div>
          ) : (
            <div className="streaming-text">
              {message.text}
              <span className="stream-caret" />
            </div>
          )}
        </div>
      )}
      {message.error && (
        <div className="message-error" role="alert">
          <div className="message-error-title">[error] the turn failed</div>
          <div className="message-error-text">{message.error}</div>
          {message.errorHint && <div className="message-error-hint">{message.errorHint}</div>}
        </div>
      )}
      {message.complete && message.role === "assistant" && (
        <ArtifactPreviewButtons item={message} />
      )}
    </article>
  );
});
