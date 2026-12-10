import { isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Check, Copy, SquareTerminal } from "lucide-react";
import { memo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { Button } from "@/components/ui/button";
import { looksLikeFilePath, openFileTarget, parseFileTarget } from "@/lib/file-links";
import { snippetKind } from "@/lib/terminal-snippets";
import { appStore } from "@/stores/app-store";
import { browserStore } from "@/stores/browser-store";
import { terminalStore } from "@/stores/terminal-store";

function Code({ className, children, ...props }: React.ComponentProps<"code">) {
  const [copied, setCopied] = useState(false);
  const text = String(children ?? "").replace(/\n$/, "");
  const block = Boolean(className?.includes("language-")) || text.includes("\n");
  if (!block) {
    if (looksLikeFilePath(text)) {
      return (
        <button
          type="button"
          className="file-link"
          title="Open in Files (Ctrl+click: VS Code or the default app)"
          onClick={(event) => openFileTarget(text, event)}
        >
          <code className="inline-code" {...props}>
            {children}
          </code>
        </button>
      );
    }
    return (
      <code className="inline-code" {...props}>
        {children}
      </code>
    );
  }
  const language = /language-([\w+-]+)/.exec(className ?? "")?.[1];
  const runnable = snippetKind(language) !== null;
  return (
    <div className={runnable ? "code-block runnable" : "code-block"}>
      {runnable && (
        <Button
          className="code-run"
          variant="ghost"
          size="compact"
          aria-label="Run in terminal"
          title="Paste into a terminal to review and run"
          onClick={() => {
            const projectId = appStore.getSnapshot().activeProjectId;
            if (projectId) void terminalStore.runSnippet(projectId, language, text);
          }}
        >
          <SquareTerminal size={13} />
        </Button>
      )}
      <Button
        className="code-copy"
        variant="ghost"
        size="compact"
        aria-label="Copy code"
        onClick={() => {
          void navigator.clipboard.writeText(text);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1_200);
        }}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </Button>
      <pre>
        <code className={className} {...props}>
          {children}
        </code>
      </pre>
    </div>
  );
}

function Link({ href, ...props }: React.ComponentProps<"a">) {
  const external = href && /^https?:\/\//i.test(href);
  if (!external && href && parseFileTarget(href)) {
    return (
      <a
        href={href}
        className="file-link"
        title="Open in Files (Ctrl+click: VS Code or the default app)"
        onClick={(event) => {
          event.preventDefault();
          openFileTarget(href, event);
        }}
        {...props}
      />
    );
  }
  return (
    <a
      href={external ? href : undefined}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => {
        if (!external) event.preventDefault();
        else if (isTauri()) {
          event.preventDefault();
          // Ctrl/Shift-click opens the system browser; plain clicks use the browser pane.
          if (event.ctrlKey || event.shiftKey || event.metaKey) void openUrl(href);
          else void browserStore.openUrl(href);
        }
      }}
      {...props}
    />
  );
}

const REMARK_PLUGINS = [remarkGfm];
const COMPONENTS = { code: Code, a: Link };

/**
 * Parses completed Markdown. Memoised on the text so a row is parsed once, not again on
 * every store update while another reply streams.
 */
export const MarkdownBody = memo(function MarkdownBody({ children }: { children: string }) {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} skipHtml components={COMPONENTS}>
      {children}
    </ReactMarkdown>
  );
});
