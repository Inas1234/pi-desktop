import type {
  ConnectorInput,
  ConnectorRecord,
  ConnectorRuntimeServer,
  ConnectorRuntimeStatus,
  ConnectorServerState,
} from "@/lib/types";

/** Status key published by `src-tauri/pi-extension/mcp-connectors.ts`. */
export const CONNECTOR_STATUS_KEY = "pi-desktop.connectors";

const MAX_SERVERS = 64;
const MAX_TOOLS = 200;
const STATES: ConnectorServerState[] = [
  "connecting",
  "connected",
  "error",
  "disabled",
  "registered",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, limit: number): string | null {
  return typeof value === "string" && value ? value.slice(0, limit) : null;
}

/** Parses the extension's status JSON tolerantly; Pi values are untrusted display data. */
export function parseConnectorStatus(text: unknown): ConnectorRuntimeStatus | null {
  if (typeof text !== "string" || !text) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || !Array.isArray(value.servers)) return null;
  const servers: ConnectorRuntimeServer[] = [];
  for (const entry of value.servers.slice(0, MAX_SERVERS)) {
    if (!isRecord(entry) || typeof entry.name !== "string") continue;
    const tools = (Array.isArray(entry.tools) ? entry.tools : [])
      .slice(0, MAX_TOOLS)
      .filter(isRecord)
      .filter((tool) => typeof tool.name === "string")
      .map((tool) => ({
        name: String(tool.name).slice(0, 128),
        description: boundedText(tool.description, 200),
      }));
    servers.push({
      name: entry.name.slice(0, 64),
      state: STATES.includes(entry.state as ConnectorServerState)
        ? (entry.state as ConnectorServerState)
        : "error",
      error: boundedText(entry.error, 2000),
      tools,
      toolCount:
        typeof entry.toolCount === "number" && Number.isFinite(entry.toolCount)
          ? Math.max(0, Math.floor(entry.toolCount))
          : tools.length,
    });
  }
  const warnings = (Array.isArray(value.warnings) ? value.warnings : [])
    .filter((warning): warning is string => typeof warning === "string")
    .slice(0, 16)
    .map((warning) => warning.slice(0, 500));
  return { mode: value.mode === "pi" ? "pi" : "client", servers, warnings };
}

export interface ConnectorDraftSecret {
  key: string;
  value: string;
  stored: boolean;
}

export interface ConnectorDraft {
  id: string | null;
  name: string;
  enabled: boolean;
  transport: ConnectorRecord["transport"];
  command: string;
  args: string;
  cwd: string;
  url: string;
  secrets: ConnectorDraftSecret[];
  timeoutSeconds: string;
  exposure: ConnectorRecord["exposure"];
  description: string;
}

export function emptyDraft(): ConnectorDraft {
  return {
    id: null,
    name: "",
    enabled: true,
    transport: "stdio",
    command: "",
    args: "",
    cwd: "",
    url: "",
    secrets: [],
    timeoutSeconds: "",
    exposure: null,
    description: "",
  };
}

export function draftFromRecord(record: ConnectorRecord): ConnectorDraft {
  const keys = record.transport === "http" ? record.headerKeys : record.envKeys;
  return {
    id: record.id,
    name: record.name,
    enabled: record.enabled,
    transport: record.transport,
    command: record.command ?? "",
    args: record.args.join("\n"),
    cwd: record.cwd ?? "",
    url: record.url ?? "",
    secrets: keys.map((key) => ({ key, value: "", stored: true })),
    timeoutSeconds: record.timeoutSeconds ? String(record.timeoutSeconds) : "",
    exposure: record.exposure,
    description: record.description ?? "",
  };
}

/** Builds the save payload; blank values for stored keys keep the stored secret. */
export function inputFromDraft(draft: ConnectorDraft): ConnectorInput {
  const secrets = draft.secrets
    .filter((secret) => secret.key.trim() || secret.value)
    .map((secret) => ({
      key: secret.key.trim(),
      value: secret.stored && secret.value === "" ? null : secret.value,
    }));
  const timeout = Number.parseInt(draft.timeoutSeconds, 10);
  const stdio = draft.transport === "stdio";
  return {
    id: draft.id,
    name: draft.name.trim(),
    enabled: draft.enabled,
    transport: draft.transport,
    command: stdio ? draft.command.trim() || null : null,
    args: stdio
      ? draft.args
          .split(/\r?\n/)
          .map((arg) => arg.trim())
          .filter(Boolean)
      : [],
    cwd: stdio ? draft.cwd.trim() || null : null,
    url: stdio ? null : draft.url.trim() || null,
    env: stdio ? secrets : [],
    headers: stdio ? [] : secrets,
    timeoutSeconds: Number.isFinite(timeout) && timeout > 0 ? timeout : null,
    exposure: draft.exposure,
    description: draft.description.trim() || null,
  };
}

export function connectorSummary(record: ConnectorRecord): string {
  if (record.transport === "http") return record.url ?? "";
  return [record.command ?? "", ...record.args].join(" ");
}
