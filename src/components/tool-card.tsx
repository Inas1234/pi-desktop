import { FileText } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import { ArtifactPreviewButtons } from "@/components/artifacts-host";
import { Markdown } from "@/components/lazy-markdown";
import { StructuredData } from "@/components/structured-data";
import { SubagentCard } from "@/components/subagent-card";
import { openFileTarget, parseFileTarget } from "@/lib/file-links";
import { subagentGroupFromTool } from "@/lib/subagents";
import { toolLineChanges } from "@/lib/tool-line-changes";
import type { ToolItem } from "@/lib/types";

function arg(record: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) {
    if (typeof record[key] === "string") return record[key] as string;
  }
  return "";
}

function summary(tool: ToolItem): string {
  const args =
    tool.args && typeof tool.args === "object" ? (tool.args as Record<string, unknown>) : {};
  if (tool.name === "bash") return arg(args, "command");
  if (["read", "write", "edit", "ls"].includes(tool.name)) return arg(args, "path", "file_path");
  if (tool.name === "grep")
    return [arg(args, "pattern", "query"), arg(args, "path")].filter(Boolean).join(" · ");
  if (tool.name === "find") return arg(args, "pattern", "query", "path");
  const preferred = arg(args, "path", "command", "query", "task", "agent", "url");
  if (preferred) return preferred;
  const scalar = Object.entries(args)
    .filter(([, value]) => ["string", "number", "boolean"].includes(typeof value))
    .slice(0, 2)
    .map(([key, value]) => `${key}:${String(value)}`)
    .join(" · ");
  if (scalar) return scalar;
  const collection = Object.entries(args).find(([, value]) => Array.isArray(value));
  return collection ? `${collection[0]}:${(collection[1] as unknown[]).length}` : "custom tool";
}

function GenericToolCard({ tool }: { tool: ToolItem }) {
  const [expanded, setExpanded] = useState(tool.status !== "success");
  const detail = useMemo(() => summary(tool), [tool]);
  const lineChanges = useMemo(() => toolLineChanges(tool), [tool]);
  const openable =
    ["read", "write", "edit"].includes(tool.name) && parseFileTarget(detail) !== null;

  useEffect(() => {
    if (tool.status === "error") setExpanded(true);
    if (tool.status === "success") setExpanded(false);
  }, [tool.status]);

  return (
    <section className="tool-card" data-status={tool.status}>
      <div className="tool-header-row">
        <button
          type="button"
          className="tool-header"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <span className="tool-chevron" data-open={expanded}>
            {expanded ? "−" : "+"}
          </span>
          <span className="tool-prefix">
            {tool.status === "running" ? "[~]" : tool.status === "success" ? "[+]" : "[x]"}
          </span>
          <strong>{tool.name}</strong>
          <span className="tool-summary">{detail}</span>
          {lineChanges && (
            <span
              className="tool-line-changes"
              title={`${lineChanges.added} added, ${lineChanges.removed} removed`}
            >
              {lineChanges.added > 0 && (
                <span className="tool-lines-added">+{lineChanges.added}</span>
              )}
              {lineChanges.removed > 0 && (
                <span className="tool-lines-removed">-{lineChanges.removed}</span>
              )}
            </span>
          )}
          <span className="tool-state">
            {tool.status === "running" ? "running" : tool.status === "success" ? "done" : "error"}
          </span>
        </button>
        {openable && (
          <button
            type="button"
            className="tool-open-file"
            aria-label={`Open ${detail} in Files`}
            title="Open in Files (Ctrl+click: VS Code or the default app)"
            onClick={(event) => openFileTarget(detail, event)}
          >
            <FileText size={12} aria-hidden="true" />
          </button>
        )}
      </div>
      <ArtifactPreviewButtons item={tool} />
      {expanded && (
        <div className="tool-content">
          {tool.output ? (
            tool.status === "running" ? (
              <pre>{tool.output}</pre>
            ) : (
              <div className="tool-markdown message-body">
                <Markdown fallback={<pre>{tool.output}</pre>}>{tool.output}</Markdown>
              </div>
            )
          ) : (
            <div className="tool-waiting">Waiting for output…</div>
          )}
          {typeof tool.args === "object" &&
            tool.args !== null &&
            Object.keys(tool.args).length > 0 && (
              <details className="tool-structured">
                <summary>Arguments{tool.argsTruncated ? " (truncated)" : ""}</summary>
                <StructuredData value={tool.args} />
              </details>
            )}
          {tool.details != null && (
            <details className="tool-structured">
              <summary>Details{tool.detailsTruncated ? " (truncated)" : ""}</summary>
              <StructuredData value={tool.details} />
            </details>
          )}
        </div>
      )}
    </section>
  );
}

export const ToolCard = memo(function ToolCard({ tool }: { tool: ToolItem }) {
  const subagents = useMemo(() => subagentGroupFromTool(tool), [tool]);
  return subagents ? <SubagentCard group={subagents} /> : <GenericToolCard tool={tool} />;
});
