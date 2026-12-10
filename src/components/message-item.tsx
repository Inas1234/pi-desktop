import * as Collapsible from "@radix-ui/react-collapsible";
import { ChevronRight } from "lucide-react";
import { memo, useEffect, useRef } from "react";
import { ArtifactPreviewButtons } from "@/components/artifacts-host";
import { Markdown, preloadMarkdown } from "@/components/lazy-markdown";
import type { MessageItem as Message } from "@/lib/types";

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
