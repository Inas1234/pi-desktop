import {
  ChevronRight,
  ClipboardPaste,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { desktop } from "@/lib/bridge";
import {
  type ConnectorDraft,
  connectorSummary,
  draftFromRecord,
  emptyDraft,
  inputFromDraft,
} from "@/lib/connectors";
import type {
  ConnectorChangeResult,
  ConnectorExposure,
  ConnectorRecord,
  ConnectorRuntimeServer,
  ConnectorRuntimeStatus,
} from "@/lib/types";
import { errorMessage } from "@/lib/utils";
import { useAppStore } from "@/stores/app-store";

const EXPOSURES: { value: ConnectorExposure | ""; label: string }[] = [
  { value: "", label: "Pi default" },
  { value: "direct", label: "Direct" },
  { value: "deferred", label: "Deferred" },
  { value: "codemode", label: "Codemode" },
  { value: "hidden", label: "Hidden" },
];

type RuntimeView =
  | { kind: "stopped" }
  | { kind: "pending" }
  | { kind: "server"; server: ConnectorRuntimeServer };

function runtimeView(
  record: ConnectorRecord,
  connected: boolean,
  status: ConnectorRuntimeStatus | null,
): RuntimeView {
  if (!connected) return { kind: "stopped" };
  const server = status?.servers.find((entry) => entry.name === record.name);
  return server ? { kind: "server", server } : { kind: "pending" };
}

function toolCount(count: number) {
  return `${count} ${count === 1 ? "tool" : "tools"}`;
}

function stateLabel(record: ConnectorRecord, view: RuntimeView) {
  if (!record.enabled) return { label: "Off", tone: "muted" };
  if (view.kind === "stopped") return { label: "Pi not running", tone: "muted" };
  if (view.kind === "pending") return { label: "Reload to apply", tone: "warning" };
  switch (view.server.state) {
    case "connected":
      return { label: toolCount(view.server.toolCount), tone: "success" };
    case "registered":
      return {
        label: view.server.toolCount ? toolCount(view.server.toolCount) : "Managed by Pi",
        tone: "success",
      };
    case "connecting":
      return { label: "Connecting", tone: "info" };
    case "disabled":
      return { label: "Hidden", tone: "muted" };
    default:
      return { label: "Error", tone: "error" };
  }
}

export function ConnectorsSettings() {
  const connected = useAppStore(
    (snapshot) =>
      snapshot.activeProjectId !== null &&
      snapshot.runtimes[snapshot.activeProjectId]?.connection === "connected",
  );
  const status = useAppStore((snapshot) =>
    snapshot.activeProjectId
      ? (snapshot.runtimes[snapshot.activeProjectId]?.connectors ?? null)
      : null,
  );
  const [connectors, setConnectors] = useState<ConnectorRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState<ConnectorDraft | null>(null);
  const [importText, setImportText] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setConnectors(await desktop.listConnectors());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function run(action: () => Promise<ConnectorChangeResult>, done?: () => void) {
    setWorking(true);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      setConnectors(result.connectors);
      done?.();
      const reloaded = result.restartedProjectIds.length;
      setNotice(
        [
          reloaded ? `Reloaded ${reloaded} Pi ${reloaded === 1 ? "project" : "projects"}.` : null,
          ...result.warnings,
        ]
          .filter(Boolean)
          .join(" ") || null,
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setWorking(false);
    }
  }

  return (
    <section className="settings-section connectors-settings">
      <div className="settings-heading">
        <div>
          <h3>Connectors</h3>
          <p>
            MCP servers run inside Pi's process tree. Environment and header values are stored in
            Windows Credential Manager.
          </p>
        </div>
        <div className="connector-heading-actions">
          <Button
            size="sm"
            variant="ghost"
            disabled={working}
            title="Reload settled Pi processes"
            onClick={() => void run(() => desktop.reloadConnectors())}
          >
            {working ? (
              <LoaderCircle className="spin" size={13} aria-hidden="true" />
            ) : (
              <RefreshCw size={13} aria-hidden="true" />
            )}{" "}
            Reload
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={working || draft !== null}
            aria-expanded={importText !== null}
            onClick={() => setImportText(importText === null ? "" : null)}
          >
            <ClipboardPaste size={13} aria-hidden="true" /> Paste JSON
          </Button>
          <Button
            size="sm"
            disabled={working || draft !== null}
            onClick={() => {
              setImportText(null);
              setDraft(emptyDraft());
            }}
          >
            <Plus size={13} aria-hidden="true" /> Add server
          </Button>
        </div>
      </div>
      <span className="sr-only" role="status">
        {working ? "Applying connector changes…" : ""}
      </span>

      {error && (
        <p className="connector-message" data-tone="error" role="alert">
          {error}
        </p>
      )}
      {notice && <p className="connector-message">{notice}</p>}
      {status?.warnings.map((warning) => (
        <p className="connector-message" data-tone="warning" key={warning}>
          {warning}
        </p>
      ))}

      {importText !== null && (
        <div className="connector-editor">
          <div className="connector-group">
            <label className="connector-field">
              <span>mcpServers JSON from Claude Desktop, Cursor, Claude Code, or VS Code</span>
              <textarea
                className="connector-textarea"
                rows={7}
                spellCheck={false}
                value={importText}
                placeholder={
                  '{\n  "mcpServers": {\n    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] }\n  }\n}'
                }
                onChange={(event) => setImportText(event.target.value)}
              />
            </label>
          </div>
          <div className="connector-editor-actions">
            <Button size="sm" variant="ghost" onClick={() => setImportText(null)}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={working || !importText.trim()}
              onClick={() =>
                void run(
                  () => desktop.importConnectors(importText),
                  () => setImportText(null),
                )
              }
            >
              Import
            </Button>
          </div>
        </div>
      )}

      {draft && (
        <ConnectorEditor
          draft={draft}
          working={working}
          onChange={setDraft}
          onCancel={() => setDraft(null)}
          onSave={() =>
            void run(
              () => desktop.saveConnector(inputFromDraft(draft)),
              () => setDraft(null),
            )
          }
        />
      )}

      {!loaded && <p className="connector-empty">Loading connectors…</p>}
      {loaded && connectors.length === 0 && !draft && importText === null && (
        <p className="connector-empty">
          No connectors yet. Add an MCP server, or paste an existing mcpServers configuration.
        </p>
      )}

      {connectors.length > 0 && (
        <div className="provider-list connector-list">
          {connectors.map((record) => {
            const view = runtimeView(record, connected, status);
            const state = stateLabel(record, view);
            const open = expanded === record.id;
            const server = view.kind === "server" ? view.server : null;
            return (
              <div className="provider-row" key={record.id} data-enabled={record.enabled}>
                <div className="connector-row">
                  <button
                    type="button"
                    className="connector-summary"
                    aria-expanded={open}
                    onClick={() => setExpanded(open ? null : record.id)}
                  >
                    <ChevronRight className="connector-chevron" size={12} aria-hidden="true" />
                    <span className="connector-identity">
                      <strong>{record.name}</strong>
                      <small>{connectorSummary(record)}</small>
                    </span>
                    <span className="connector-state" data-tone={state.tone}>
                      {state.label}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="switch"
                    data-on={record.enabled}
                    aria-label={`${record.enabled ? "Disable" : "Enable"} ${record.name}`}
                    disabled={working}
                    onClick={() =>
                      void run(() => desktop.setConnectorEnabled(record.id, !record.enabled))
                    }
                  >
                    <span />
                  </button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Edit ${record.name}`}
                    disabled={working || draft !== null}
                    onClick={() => {
                      setImportText(null);
                      setDraft(draftFromRecord(record));
                    }}
                  >
                    <Pencil size={13} aria-hidden="true" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="connector-remove"
                    aria-label={`Remove ${record.name}`}
                    disabled={working}
                    onClick={() => {
                      if (confirm(`Remove ${record.name} and its stored secrets?`)) {
                        void run(() => desktop.deleteConnector(record.id));
                      }
                    }}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </Button>
                </div>
                {open && (
                  <div className="connector-details">
                    {server?.error && <pre className="connector-error">{server.error}</pre>}
                    {server && server.tools.length > 0 ? (
                      <ul className="connector-tools">
                        {server.tools.map((tool) => (
                          <li key={tool.name}>
                            <code>{tool.name}</code>
                            {tool.description && (
                              <span title={tool.description}>{tool.description}</span>
                            )}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      !server?.error && (
                        <p>
                          {view.kind === "stopped"
                            ? "Open a project to start Pi and list this server's tools."
                            : record.enabled
                              ? "No tools reported yet."
                              : "Turn the connector on to list its tools."}
                        </p>
                      )
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function ConnectorEditor({
  draft,
  working,
  onChange,
  onCancel,
  onSave,
}: {
  draft: ConnectorDraft;
  working: boolean;
  onChange: (draft: ConnectorDraft) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const stdio = draft.transport === "stdio";
  const update = (patch: Partial<ConnectorDraft>) => onChange({ ...draft, ...patch });
  const updateSecret = (index: number, patch: Partial<ConnectorDraft["secrets"][number]>) =>
    update({
      secrets: draft.secrets.map((secret, current) =>
        current === index ? { ...secret, ...patch } : secret,
      ),
    });
  const ready = draft.name.trim() && (stdio ? draft.command.trim() : draft.url.trim());

  return (
    <form
      className="connector-editor"
      aria-label={draft.id ? `Edit ${draft.name}` : "Add MCP server"}
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !working) onSave();
      }}
    >
      <h4 className="connector-editor-title">
        {draft.id ? `Edit ${draft.name}` : "Add MCP server"}
      </h4>
      <div className="connector-group connector-grid">
        <label className="connector-field">
          <span>Name</span>
          <input
            className="field-input"
            value={draft.name}
            maxLength={64}
            placeholder="filesystem"
            autoComplete="off"
            onChange={(event) => update({ name: event.target.value })}
          />
        </label>
        <div className="connector-field">
          <span id="connector-transport-label">Transport</span>
          {/* biome-ignore lint/a11y/useSemanticElements: a fieldset would restyle the shared segment */}
          <div className="theme-segment" role="group" aria-labelledby="connector-transport-label">
            {(["stdio", "http"] as const).map((transport) => (
              <button
                type="button"
                key={transport}
                data-active={draft.transport === transport}
                aria-pressed={draft.transport === transport}
                onClick={() =>
                  update({
                    transport,
                    secrets: transport === draft.transport ? draft.secrets : [],
                  })
                }
              >
                {transport === "stdio" ? "command" : "url"}
              </button>
            ))}
          </div>
        </div>
      </div>

      {stdio ? (
        <div className="connector-group">
          <label className="connector-field">
            <span>Command</span>
            <input
              className="field-input"
              value={draft.command}
              placeholder="npx"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => update({ command: event.target.value })}
            />
          </label>
          <label className="connector-field">
            <span>Arguments, one per line</span>
            <textarea
              className="connector-textarea"
              rows={3}
              spellCheck={false}
              value={draft.args}
              placeholder={"-y\n@modelcontextprotocol/server-filesystem\n."}
              onChange={(event) => update({ args: event.target.value })}
            />
          </label>
          <label className="connector-field">
            <span>Working directory (optional, relative to the project)</span>
            <input
              className="field-input"
              value={draft.cwd}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => update({ cwd: event.target.value })}
            />
          </label>
        </div>
      ) : (
        <div className="connector-group">
          <label className="connector-field">
            <span>Streamable HTTP URL</span>
            <input
              className="field-input"
              value={draft.url}
              placeholder="https://example.com/mcp"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => update({ url: event.target.value })}
            />
          </label>
        </div>
      )}

      <div className="connector-group connector-field">
        <span>{stdio ? "Environment variables" : "Headers"} (stored in Credential Manager)</span>
        {draft.secrets.map((secret, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place by position
          <div className="connector-secret" key={index}>
            <input
              className="field-input"
              aria-label={stdio ? "Variable name" : "Header name"}
              value={secret.key}
              placeholder={stdio ? "API_TOKEN" : "Authorization"}
              autoComplete="off"
              spellCheck={false}
              readOnly={secret.stored}
              onChange={(event) => updateSecret(index, { key: event.target.value })}
            />
            <input
              className="field-input"
              type="password"
              aria-label={`Value for ${secret.key || "new entry"}`}
              value={secret.value}
              placeholder={secret.stored ? "Stored · leave blank to keep" : "Value"}
              autoComplete="new-password"
              onChange={(event) => updateSecret(index, { value: event.target.value })}
            />
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Remove ${secret.key || "entry"}`}
              onClick={() =>
                update({ secrets: draft.secrets.filter((_, current) => current !== index) })
              }
            >
              <X size={13} aria-hidden="true" />
            </Button>
          </div>
        ))}
        <Button
          size="sm"
          variant="ghost"
          className="connector-add-secret"
          onClick={() =>
            update({ secrets: [...draft.secrets, { key: "", value: "", stored: false }] })
          }
        >
          <Plus size={12} aria-hidden="true" /> Add {stdio ? "variable" : "header"}
        </Button>
      </div>

      <div className="connector-group">
        <div className="connector-grid" data-layout="options">
          <label className="connector-field">
            <span>Timeout (seconds)</span>
            <input
              className="field-input"
              inputMode="numeric"
              value={draft.timeoutSeconds}
              placeholder="60"
              onChange={(event) =>
                update({ timeoutSeconds: event.target.value.replace(/[^0-9]/g, "").slice(0, 4) })
              }
            />
          </label>
          <label className="connector-field">
            <span>Tool exposure (Pi 0.99+)</span>
            <select
              className="field-input"
              value={draft.exposure ?? ""}
              onChange={(event) =>
                update({ exposure: (event.target.value || null) as ConnectorExposure | null })
              }
            >
              {EXPOSURES.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="connector-field">
          <span>Description (optional)</span>
          <input
            className="field-input"
            value={draft.description}
            maxLength={500}
            placeholder="What this server offers, in a sentence"
            onChange={(event) => update({ description: event.target.value })}
          />
        </label>
      </div>

      <div className="connector-editor-actions">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" type="submit" variant="primary" disabled={!ready || working}>
          {draft.id ? "Save" : "Add server"}
        </Button>
      </div>
    </form>
  );
}
