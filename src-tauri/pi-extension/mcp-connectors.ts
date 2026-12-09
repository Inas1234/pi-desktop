/// <reference types="node" />
/**
 * Pi Desktop MCP connectors.
 *
 * Pi Desktop writes this file next to its config and loads it into every Pi
 * process with `--extension` while at least one connector is enabled. The app
 * passes a secret-free manifest path in PI_DESKTOP_MCP_CONFIG; environment and
 * header values reference PI_DESKTOP_MCP_SECRET_n variables that the app reads
 * from Windows Credential Manager.
 *
 * Pi 0.99 and newer ship MCP support: connectors are handed to it with
 * `pi.registerMcpServer()`. Older Pi releases (0.80.x, which Pi Desktop also
 * validates) get the small dependency-free client below: stdio and streamable
 * HTTP, tools only, namespaced as `mcp__<server>__<tool>` like Pi's own.
 *
 * Server processes are children of Pi, so they stay inside the Windows Job
 * Object that Pi Desktop assigns to the Pi process tree.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, extname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const STATUS_KEY = "pi-desktop.connectors";
export const SUMMARY_STATUS_KEY = "pi-desktop.mcp";
export const MANIFEST_ENV = "PI_DESKTOP_MCP_CONFIG";
export const SECRET_PREFIX = "PI_DESKTOP_MCP_SECRET_";
const CLIENT_VERSION = "1.0.0";
const PROTOCOL_VERSION = "2025-06-18";
export const MAX_RECORD_BYTES = 8 * 1024 * 1024;
export const MAX_RESULT_TEXT_BYTES = 50 * 1024;
const MAX_IMAGES = 4;
const MAX_IMAGE_BASE64_CHARS = 7 * 1024 * 1024;
const MAX_TOOLS_PER_SERVER = 200;
const MAX_TOOL_PAGES = 20;
const MAX_SCHEMA_CHARS = 64 * 1024;
const MAX_DESCRIPTION_CHARS = 2000;
const MAX_STDERR_LINES = 40;
const MAX_STDERR_LINE_CHARS = 500;
const MAX_STATUS_CHARS = 200 * 1024;
const MAX_TOOL_NAME_CHARS = 64;
const DEFAULT_TIMEOUT_MS = 60_000;
const INITIALIZE_TIMEOUT_MS = 120_000;
const FIRST_PROMPT_WAIT_MS = 10_000;
const CLOSE_GRACE_MS = 1_500;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

export interface ServerConfig {
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  timeout?: number;
  exposure?: string;
  description?: string;
}

export interface Manifest {
  servers: Map<string, ServerConfig>;
  missingSecrets: Map<string, string[]>;
}

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  content: ToolContent[];
  details?: unknown;
}

interface PiUi {
  setStatus?(key: string, text: string | undefined): void;
}

interface PiContext {
  cwd?: string;
  ui?: PiUi;
}

interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: PiContext,
  ): Promise<ToolResult>;
}

interface PiApi {
  registerTool(definition: PiToolDefinition): void;
  on(event: string, handler: (event: unknown, ctx: PiContext) => unknown): void;
  registerMcpServer?(name: string, config: Record<string, unknown>): void;
  getAllTools?(): Array<{ name: string; description?: string }>;
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
}

export interface ServerStatus {
  name: string;
  state: "connecting" | "connected" | "error" | "disabled" | "registered";
  error?: string;
  tools: Array<{ name: string; description?: string }>;
  toolCount: number;
}

// ---------------------------------------------------------------------------
// Manifest, secrets, and redaction
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") result[key] = entry;
  }
  return result;
}

export function parseManifest(text: string): Manifest {
  const value: unknown = JSON.parse(text);
  const servers = new Map<string, ServerConfig>();
  const missingSecrets = new Map<string, string[]>();
  if (!isRecord(value)) return { servers, missingSecrets };
  const entries = isRecord(value.mcpServers) ? value.mcpServers : {};
  for (const [name, raw] of Object.entries(entries)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || !isRecord(raw)) continue;
    const config: ServerConfig = {};
    if (typeof raw.command === "string") config.command = raw.command;
    if (Array.isArray(raw.args)) {
      config.args = raw.args.filter((arg): arg is string => typeof arg === "string");
    }
    if (typeof raw.cwd === "string") config.cwd = raw.cwd;
    if (typeof raw.url === "string") config.url = raw.url;
    config.env = stringMap(raw.env);
    config.headers = stringMap(raw.headers);
    if (typeof raw.timeout === "number" && raw.timeout > 0) config.timeout = raw.timeout;
    if (typeof raw.exposure === "string") config.exposure = raw.exposure;
    if (typeof raw.description === "string") config.description = raw.description;
    if (config.command || config.url) servers.set(name, config);
  }
  if (isRecord(value.missingSecrets)) {
    for (const [name, keys] of Object.entries(value.missingSecrets)) {
      if (Array.isArray(keys)) {
        missingSecrets.set(
          name,
          keys.filter((key): key is string => typeof key === "string"),
        );
      }
    }
  }
  return { servers, missingSecrets };
}

/** Moves PI_DESKTOP_MCP_SECRET_n values out of `env` into `secrets`. */
export function captureSecrets(
  env: NodeJS.ProcessEnv,
  secrets: Map<string, string>,
  removeFromEnvironment: boolean,
): void {
  for (const key of Object.keys(env)) {
    if (!key.startsWith(SECRET_PREFIX)) continue;
    const value = env[key];
    if (typeof value === "string") secrets.set(key, value);
    if (removeFromEnvironment) delete env[key];
  }
}

export function expandPlaceholders(value: string, lookup: (name: string) => string | undefined) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => lookup(name) ?? "");
}

export function redact(text: string, secrets: Iterable<string>): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length >= 4) result = result.split(secret).join("[redacted]");
  }
  return result;
}

// ---------------------------------------------------------------------------
// Names, schemas, and results
// ---------------------------------------------------------------------------

function shortHash(value: string, length: number) {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

/** `mcp__<server>__<tool>` with every character other than [A-Za-z0-9_] replaced by `_`. */
export function namespacedToolName(server: string, tool: string): string {
  const name = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");
  if (name.length <= MAX_TOOL_NAME_CHARS) return name;
  return `${name.slice(0, MAX_TOOL_NAME_CHARS - 9)}_${shortHash(`${server}\0${tool}`, 8)}`;
}

/** Maps server tool names to unique Pi tool names, adding a hash suffix on collisions. */
export function assignToolNames(server: string, tools: McpTool[]): Map<string, McpTool> {
  const assigned = new Map<string, McpTool>();
  for (const tool of tools) {
    let name = namespacedToolName(server, tool.name);
    if (assigned.has(name)) {
      const suffix = `_${shortHash(tool.name, 6)}`;
      name = `${name.slice(0, MAX_TOOL_NAME_CHARS - suffix.length)}${suffix}`;
    }
    if (!assigned.has(name)) assigned.set(name, tool);
  }
  return assigned;
}

export function toolParameters(schema: unknown): Record<string, unknown> {
  const permissive = { type: "object", properties: {}, additionalProperties: true };
  if (!isRecord(schema)) return permissive;
  let size = 0;
  try {
    size = JSON.stringify(schema).length;
  } catch {
    return permissive;
  }
  if (size > MAX_SCHEMA_CHARS) return permissive;
  const { $schema: _ignored, ...rest } = schema;
  const result: Record<string, unknown> = { ...rest, type: "object" };
  if (!isRecord(result.properties)) result.properties = {};
  return result;
}

export function truncateMiddle(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= maxBytes) return { text, truncated: false };
  const keep = Math.floor(maxBytes / 2);
  const buffer = Buffer.from(text, "utf8");
  const head = buffer.subarray(0, keep).toString("utf8").replace(/�$/, "");
  const tail = buffer
    .subarray(buffer.length - keep)
    .toString("utf8")
    .replace(/^�/, "");
  const removed = text.length - head.length - tail.length;
  return { text: `${head}\n…${removed} chars truncated…\n${tail}`, truncated: true };
}

function saveFullText(text: string): string | undefined {
  try {
    const directory = join(tmpdir(), "pi-desktop-mcp");
    mkdirSync(directory, { recursive: true });
    const path = join(directory, `${randomUUID()}.txt`);
    writeFileSync(path, text, "utf8");
    return path;
  } catch {
    return undefined;
  }
}

/** Converts an MCP CallToolResult into bounded Pi tool content. */
export function toToolResult(
  raw: unknown,
  meta: { server: string; tool: string },
  persist: (text: string) => string | undefined = saveFullText,
): { result: ToolResult; isError: boolean } {
  const value = isRecord(raw) ? raw : {};
  const parts: string[] = [];
  const images: ToolContent[] = [];
  let omitted = 0;
  const content = Array.isArray(value.content) ? value.content : [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    } else if (
      item.type === "image" &&
      typeof item.data === "string" &&
      typeof item.mimeType === "string" &&
      images.length < MAX_IMAGES &&
      item.data.length <= MAX_IMAGE_BASE64_CHARS
    ) {
      images.push({ type: "image", data: item.data, mimeType: item.mimeType });
    } else if (item.type === "resource" && isRecord(item.resource)) {
      const resource = item.resource;
      const uri = typeof resource.uri === "string" ? resource.uri : "resource";
      if (typeof resource.text === "string") parts.push(`[${uri}]\n${resource.text}`);
      else parts.push(`[binary resource ${uri} omitted]`);
    } else if (item.type === "resource_link" && typeof item.uri === "string") {
      parts.push(
        `[resource link: ${typeof item.name === "string" ? `${item.name} ` : ""}${item.uri}]`,
      );
    } else {
      omitted += 1;
    }
  }
  if (parts.length === 0 && value.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(value.structuredContent, null, 2));
    } catch {
      parts.push("[structured content could not be serialized]");
    }
  }
  if (omitted > 0) parts.push(`[${omitted} unsupported or oversized content item(s) omitted]`);
  const full = parts.join("\n\n");
  const bounded = truncateMiddle(full, MAX_RESULT_TEXT_BYTES);
  let text = bounded.text;
  if (bounded.truncated) {
    const path = persist(full);
    if (path) text += `\n[Full output saved to: ${path}]`;
  }
  const result: ToolResult = {
    content: [
      ...(text || images.length === 0
        ? [{ type: "text" as const, text: text || "(no output)" }]
        : []),
      ...images,
    ],
    details: { server: meta.server, tool: meta.tool, truncated: bounded.truncated },
  };
  return { result, isError: value.isError === true };
}

// ---------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------

/** Splits a byte stream on LF, strips one trailing CR, and drops oversized records. */
export class LineFramer {
  private chunks: Buffer[] = [];
  private size = 0;
  private discarding = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): { lines: string[]; dropped: number } {
    const lines: string[] = [];
    let dropped = 0;
    let start = 0;
    for (;;) {
      const index = chunk.indexOf(0x0a, start);
      const end = index === -1 ? chunk.length : index;
      if (!this.discarding) {
        const piece = chunk.subarray(start, end);
        if (this.size + piece.length > this.limit) {
          this.discarding = true;
          this.chunks = [];
          this.size = 0;
        } else if (piece.length > 0) {
          this.chunks.push(Buffer.from(piece));
          this.size += piece.length;
        }
      }
      if (index === -1) break;
      if (this.discarding) {
        dropped += 1;
        this.discarding = false;
      } else {
        let line = Buffer.concat(this.chunks, this.size);
        if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, -1);
        if (line.length > 0) lines.push(line.toString("utf8"));
      }
      this.chunks = [];
      this.size = 0;
      start = index + 1;
    }
    return { lines, dropped };
  }
}

/** Incremental text/event-stream parser that yields each event's data. */
export class SseParser {
  private buffer = "";
  private data: string[] = [];

  constructor(private readonly limit: number) {}

  push(text: string): string[] {
    this.buffer += text;
    if (this.buffer.length > this.limit) throw new Error("The server sent an oversized event");
    const events: string[] = [];
    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      if (!match) break;
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      if (line === "") {
        if (this.data.length > 0) events.push(this.data.join("\n"));
        this.data = [];
      } else if (line.startsWith("data:")) {
        this.data.push(line.slice(line[5] === " " ? 6 : 5));
      }
    }
    return events;
  }
}

// ---------------------------------------------------------------------------
// Process launch helpers
// ---------------------------------------------------------------------------

const DEFAULT_INHERITED_ENV =
  process.platform === "win32"
    ? [
        "APPDATA",
        "HOMEDRIVE",
        "HOMEPATH",
        "LOCALAPPDATA",
        "PATH",
        "PATHEXT",
        "PROCESSOR_ARCHITECTURE",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "SYSTEMDRIVE",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "USERNAME",
        "USERPROFILE",
        "COMSPEC",
        "WINDIR",
      ]
    : ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER", "TMPDIR", "LANG"];

/**
 * Like the MCP SDK, servers inherit only a small default environment plus
 * their own configured variables, never provider keys or other secrets.
 */
export function serverEnvironment(
  base: NodeJS.ProcessEnv,
  configured: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  const allowed = new Set(DEFAULT_INHERITED_ENV.map((key) => key.toUpperCase()));
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === "string" && allowed.has(key.toUpperCase()) && !value.startsWith("()")) {
      result[key] = value;
    }
  }
  return { ...result, ...configured };
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

function escapeCmdArgument(argument: string): string {
  let value = argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  value = `"${value}"`;
  return value.replace(CMD_META, "^$1").replace(CMD_META, "^$1");
}

function lookupPath(env: Record<string, string>): string {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  return key ? env[key] : "";
}

function isFile(path: string) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Resolves a command like Windows would, wrapping .cmd/.bat shims (npx, uvx) in cmd.exe. */
export function resolveLaunch(
  command: string,
  args: string[],
  env: Record<string, string>,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  fileExists: (path: string) => boolean = isFile,
): { file: string; args: string[]; verbatim: boolean } {
  if (platform !== "win32") return { file: command, args, verbatim: false };
  const pathExt = (env.PATHEXT ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter(Boolean);
  const candidates = extname(command) ? [""] : [];
  candidates.push(...pathExt);
  const hasDirectory = /[\\/]/.test(command) || isAbsolute(command);
  const directories = hasDirectory
    ? [""]
    : [cwd, ...lookupPath(env).split(delimiter).filter(Boolean)];
  let found: string | undefined;
  outer: for (const directory of directories) {
    const base = hasDirectory ? resolve(cwd, command) : join(directory, command);
    for (const extension of candidates) {
      if (fileExists(base + extension)) {
        found = base + extension;
        break outer;
      }
    }
  }
  if (!found) return { file: command, args, verbatim: false };
  if (!/\.(cmd|bat)$/i.test(found)) return { file: found, args, verbatim: false };
  const line = [found.replace(CMD_META, "^$1"), ...args.map(escapeCmdArgument)].join(" ");
  return {
    file: env.ComSpec ?? env.COMSPEC ?? process.env.ComSpec ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    verbatim: true,
  };
}

// ---------------------------------------------------------------------------
// JSON-RPC transports
// ---------------------------------------------------------------------------

interface Handlers {
  onNotification(method: string, params: unknown): void;
  onRequest(method: string, params: unknown): Promise<Json>;
  onClose(error: Error): void;
}

interface Transport {
  request(
    method: string,
    params: Json | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown>;
  notify(method: string, params?: Json): Promise<void>;
  close(): Promise<void>;
  diagnostics(): string;
}

class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

function rpcFailure(error: unknown): Error {
  if (isRecord(error)) {
    const message = typeof error.message === "string" ? error.message : "MCP request failed";
    return new RpcError(message, typeof error.code === "number" ? error.code : undefined);
  }
  return new RpcError("MCP request failed");
}

function abortError(signal?: AbortSignal) {
  return signal?.reason instanceof Error ? signal.reason : new Error("Cancelled");
}

class StdioTransport implements Transport {
  private child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  private nextId = 1;
  private readonly stderr: string[] = [];
  private stderrPartial = "";
  private exited = false;

  constructor(
    config: ServerConfig,
    cwd: string,
    env: Record<string, string>,
    private readonly handlers: Handlers,
  ) {
    const launch = resolveLaunch(config.command ?? "", config.args ?? [], env, cwd);
    this.child = spawn(launch.file, launch.args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: launch.verbatim,
    });
    const framer = new LineFramer(MAX_RECORD_BYTES);
    this.child.stdout.on("data", (chunk: Buffer) => {
      const { lines, dropped } = framer.push(chunk);
      if (dropped > 0) this.noteStderr(`[pi-desktop] dropped ${dropped} oversized message(s)`);
      for (const line of lines) this.receive(line);
    });
    this.child.stderr.on("data", (chunk: Buffer) => this.captureStderr(chunk.toString("utf8")));
    this.child.stdin.on("error", () => {});
    this.child.on("error", (error) => this.finish(error));
    this.child.on("exit", (code, signal) =>
      this.finish(new Error(`The server exited (${signal ?? `code ${code ?? "unknown"}`})`)),
    );
  }

  diagnostics() {
    const partial = this.stderrPartial ? [this.stderrPartial] : [];
    return [...this.stderr, ...partial].join("\n");
  }

  private captureStderr(text: string) {
    const lines = (this.stderrPartial + text).split(/\r?\n/);
    this.stderrPartial = (lines.pop() ?? "").slice(-MAX_STDERR_LINE_CHARS);
    for (const line of lines) if (line.trim()) this.noteStderr(line);
  }

  private noteStderr(line: string) {
    this.stderr.push(line.slice(0, MAX_STDERR_LINE_CHARS));
    if (this.stderr.length > MAX_STDERR_LINES) this.stderr.shift();
  }

  private finish(error: Error) {
    if (this.exited) return;
    this.exited = true;
    const tail = this.diagnostics().split("\n").slice(-5).join("\n").trim();
    const failure = new Error(tail ? `${error.message}: ${tail}` : error.message);
    for (const entry of this.pending.values()) entry.reject(failure);
    this.pending.clear();
    this.handlers.onClose(failure);
  }

  private receive(line: string) {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.noteStderr(`[stdout] ${line}`);
      return;
    }
    if (!isRecord(message)) return;
    if (typeof message.method === "string") {
      if (message.id !== undefined && message.id !== null) {
        const id = message.id as Json;
        void this.handlers
          .onRequest(message.method, message.params)
          .then((result) => this.write({ jsonrpc: "2.0", id, result }))
          .catch((error: unknown) =>
            this.write({
              jsonrpc: "2.0",
              id,
              error: {
                code: error instanceof RpcError && error.code ? error.code : -32603,
                message: error instanceof Error ? error.message : "Request failed",
              },
            }),
          );
      } else {
        this.handlers.onNotification(message.method, message.params);
      }
      return;
    }
    const id = typeof message.id === "number" ? message.id : Number(message.id);
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (message.error !== undefined) entry.reject(rpcFailure(message.error));
    else entry.resolve(message.result);
  }

  private write(message: JsonObject) {
    if (this.exited) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method: string, params: Json | undefined, timeoutMs: number, signal?: AbortSignal) {
    if (this.exited) return Promise.reject(new Error("The server is not running"));
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const id = this.nextId++;
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };
      const cancel = (error: Error) => {
        cleanup();
        this.write({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: id, reason: error.message },
        });
        rejectPromise(error);
      };
      const onAbort = () => cancel(abortError(signal));
      const timer = setTimeout(
        () => cancel(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`)),
        timeoutMs,
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolvePromise(value);
        },
        reject: (error) => {
          cleanup();
          rejectPromise(error);
        },
      });
      const payload: JsonObject = { jsonrpc: "2.0", id, method };
      if (params !== undefined) payload.params = params;
      this.write(payload);
    });
  }

  async notify(method: string, params?: Json) {
    const payload: JsonObject = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    this.write(payload);
  }

  async close() {
    if (this.exited) return;
    this.child.stdin.end();
    await new Promise<void>((done) => {
      const timer = setTimeout(() => {
        killTree(this.child);
        done();
      }, CLOSE_GRACE_MS);
      this.child.once("exit", () => {
        clearTimeout(timer);
        done();
      });
    });
  }
}

function killTree(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    killer.on("error", () => child.kill());
  } else {
    child.kill("SIGTERM");
  }
}

async function readBounded(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error("The server response exceeded the size limit");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

class HttpTransport implements Transport {
  private nextId = 1;
  private sessionId: string | undefined;
  protocolVersion: string | undefined;
  private lastError = "";

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly handlers: Handlers,
  ) {}

  diagnostics() {
    return this.lastError;
  }

  private requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    if (this.protocolVersion) headers["mcp-protocol-version"] = this.protocolVersion;
    return headers;
  }

  private async post(body: JsonObject, signal: AbortSignal): Promise<Response> {
    const response = await fetch(this.url, {
      method: "POST",
      headers: this.requestHeaders(),
      body: JSON.stringify(body),
      signal,
      redirect: "error",
    });
    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    if (!response.ok) {
      let detail = "";
      try {
        detail = (await readBounded(response, 64 * 1024)).trim().slice(0, 300);
      } catch {}
      if (response.status === 404 && this.sessionId) this.sessionId = undefined;
      const hint =
        response.status === 401 || response.status === 403
          ? " (check the connector's authorization header)"
          : "";
      this.lastError = `HTTP ${response.status}${hint}${detail ? `: ${detail}` : ""}`;
      const error = new Error(this.lastError);
      if (response.status === 404) this.handlers.onClose(error);
      throw error;
    }
    return response;
  }

  private dispatch(message: unknown, id: number): { done: boolean; value?: unknown } {
    if (Array.isArray(message)) {
      for (const item of message) {
        const result = this.dispatch(item, id);
        if (result.done) return result;
      }
      return { done: false };
    }
    if (!isRecord(message)) return { done: false };
    if (typeof message.method === "string") {
      if (message.id !== undefined && message.id !== null) {
        const requestId = message.id as Json;
        void this.handlers
          .onRequest(message.method, message.params)
          .then((result) => ({ jsonrpc: "2.0", id: requestId, result }) as JsonObject)
          .catch(
            (error: unknown) =>
              ({
                jsonrpc: "2.0",
                id: requestId,
                error: {
                  code: -32603,
                  message: error instanceof Error ? error.message : "Request failed",
                },
              }) as JsonObject,
          )
          .then((reply) => this.post(reply, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)))
          .then((response) => response.body?.cancel())
          .catch(() => {});
      } else {
        this.handlers.onNotification(message.method, message.params);
      }
      return { done: false };
    }
    if (Number(message.id) !== id) return { done: false };
    if (message.error !== undefined) throw rpcFailure(message.error);
    return { done: true, value: message.result };
  }

  async request(method: string, params: Json | undefined, timeoutMs: number, signal?: AbortSignal) {
    const id = this.nextId++;
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        controller.abort(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`)),
      timeoutMs,
    );
    const onAbort = () => controller.abort(abortError(signal));
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const payload: JsonObject = { jsonrpc: "2.0", id, method };
      if (params !== undefined) payload.params = params;
      const response = await this.post(payload, controller.signal);
      const type = response.headers.get("content-type") ?? "";
      if (type.includes("text/event-stream")) {
        if (!response.body) throw new Error("The server sent an empty event stream");
        const parser = new SseParser(MAX_RECORD_BYTES);
        const decoder = new TextDecoder();
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const data of parser.push(decoder.decode(value, { stream: true }))) {
            let message: unknown;
            try {
              message = JSON.parse(data);
            } catch {
              continue;
            }
            const result = this.dispatch(message, id);
            if (result.done) {
              await reader.cancel().catch(() => {});
              return result.value;
            }
          }
        }
        throw new Error(`The server closed the stream without answering ${method}`);
      }
      const text = await readBounded(response, MAX_RECORD_BYTES);
      const result = this.dispatch(JSON.parse(text), id);
      if (!result.done) throw new Error(`The server did not answer ${method}`);
      return result.value;
    } catch (error) {
      if (controller.signal.aborted) {
        if (method !== "initialize")
          void this.notify("notifications/cancelled", { requestId: id }).catch(() => {});
        throw abortError(controller.signal);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async notify(method: string, params?: Json) {
    const payload: JsonObject = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    const response = await this.post(payload, AbortSignal.timeout(DEFAULT_TIMEOUT_MS));
    await response.body?.cancel().catch(() => {});
  }

  async close() {
    if (!this.sessionId) return;
    try {
      const response = await fetch(this.url, {
        method: "DELETE",
        headers: this.requestHeaders(),
        signal: AbortSignal.timeout(2_000),
      });
      await response.body?.cancel().catch(() => {});
    } catch {}
    this.sessionId = undefined;
  }
}

// ---------------------------------------------------------------------------
// Servers
// ---------------------------------------------------------------------------

class McpServer {
  state: ServerStatus["state"] = "connecting";
  error: string | undefined;
  tools = new Map<string, McpTool>();
  private transport: Transport | undefined;
  private connecting: Promise<void> | undefined;
  private refreshing = false;
  readonly listeners = new Set<() => void>();

  constructor(
    readonly name: string,
    readonly config: ServerConfig,
    readonly fingerprint: string,
    private readonly secrets: Map<string, string>,
  ) {}

  private get timeoutMs() {
    return this.config.timeout ? this.config.timeout * 1000 : DEFAULT_TIMEOUT_MS;
  }

  private lookup = (name: string) => this.secrets.get(name) ?? process.env[name];

  private changed() {
    for (const listener of this.listeners) listener();
  }

  /** Resolves when an in-progress connection attempt finishes. */
  settled(): Promise<void> {
    return this.connecting ?? Promise.resolve();
  }

  connect(cwd: string): Promise<void> {
    if (this.state === "connected") return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.state = "connecting";
    this.error = undefined;
    this.changed();
    this.connecting = this.open(cwd)
      .then(() => {
        this.state = "connected";
      })
      .catch((error: unknown) => {
        this.state = "error";
        const detail = this.transport?.diagnostics().split("\n").slice(-3).join("\n").trim();
        const message = error instanceof Error ? error.message : String(error);
        this.error = redact(
          detail && !message.includes(detail) ? `${message}\n${detail}` : message,
          this.secrets.values(),
        ).slice(0, 2000);
        void this.transport?.close();
        this.transport = undefined;
      })
      .finally(() => {
        this.connecting = undefined;
        this.changed();
      });
    return this.connecting;
  }

  private async open(cwd: string) {
    const handlers: Handlers = {
      onNotification: (method) => {
        if (method === "notifications/tools/list_changed") void this.refreshTools();
      },
      onRequest: async (method): Promise<Json> => {
        if (method === "ping") return {};
        if (method === "roots/list") {
          return { roots: [{ uri: pathToFileURL(cwd).href, name: "workspace" }] };
        }
        throw new RpcError(`Pi Desktop does not support ${method}`, -32601);
      },
      onClose: (error) => {
        if (this.state === "connected") {
          this.state = "error";
          this.error = redact(error.message, this.secrets.values()).slice(0, 2000);
          this.transport = undefined;
          this.changed();
        }
      },
    };
    const expand = (values: Record<string, string> | undefined) =>
      Object.fromEntries(
        Object.entries(values ?? {}).map(([key, value]) => [
          key,
          expandPlaceholders(value, this.lookup),
        ]),
      );
    if (this.config.url) {
      this.transport = new HttpTransport(this.config.url, expand(this.config.headers), handlers);
    } else {
      const workingDirectory = this.config.cwd ? resolve(cwd, this.config.cwd) : cwd;
      if (!existsSync(workingDirectory))
        throw new Error(`Working directory not found: ${workingDirectory}`);
      const env = serverEnvironment(process.env, expand(this.config.env));
      this.transport = new StdioTransport(this.config, workingDirectory, env, handlers);
    }
    const initialized = await this.transport.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { roots: { listChanged: false } },
        clientInfo: { name: "pi-desktop", version: CLIENT_VERSION },
      },
      Math.max(this.timeoutMs, INITIALIZE_TIMEOUT_MS),
    );
    if (this.transport instanceof HttpTransport && isRecord(initialized)) {
      this.transport.protocolVersion =
        typeof initialized.protocolVersion === "string"
          ? initialized.protocolVersion
          : PROTOCOL_VERSION;
    }
    await this.transport.notify("notifications/initialized");
    this.tools = await this.listTools();
  }

  private async listTools(): Promise<Map<string, McpTool>> {
    const transport = this.transport;
    if (!transport) return new Map();
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES && tools.length < MAX_TOOLS_PER_SERVER; page += 1) {
      const result = await transport.request(
        "tools/list",
        cursor ? { cursor } : undefined,
        this.timeoutMs,
      );
      if (!isRecord(result)) break;
      for (const tool of Array.isArray(result.tools) ? result.tools : []) {
        if (isRecord(tool) && typeof tool.name === "string" && tool.name.length <= 256) {
          tools.push({
            name: tool.name,
            title: typeof tool.title === "string" ? tool.title : undefined,
            description: typeof tool.description === "string" ? tool.description : undefined,
            inputSchema: tool.inputSchema,
          });
        }
      }
      cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    return assignToolNames(this.name, tools.slice(0, MAX_TOOLS_PER_SERVER));
  }

  private async refreshTools() {
    if (this.refreshing || this.state !== "connected") return;
    this.refreshing = true;
    try {
      this.tools = await this.listTools();
      this.changed();
    } catch {
      // Keep the previous list; calls report failures directly.
    } finally {
      this.refreshing = false;
    }
  }

  async call(tool: McpTool, args: unknown, signal: AbortSignal | undefined, cwd: string) {
    if (this.state !== "connected") await this.connect(cwd);
    const transport = this.transport;
    if (this.state !== "connected" || !transport) {
      throw new Error(
        `MCP server ${this.name} is unavailable${this.error ? `: ${this.error}` : ""}`,
      );
    }
    const params = isRecord(args) ? (args as JsonObject) : {};
    return transport.request(
      "tools/call",
      { name: tool.name, arguments: params },
      this.timeoutMs,
      signal,
    );
  }

  async close() {
    const transport = this.transport;
    this.transport = undefined;
    this.state = "disabled";
    await transport?.close();
  }
}

// ---------------------------------------------------------------------------
// Shared state across extension reloads in one Pi process
// ---------------------------------------------------------------------------

interface SharedState {
  secrets: Map<string, string>;
  servers: Map<string, McpServer>;
}

const STATE_KEY = Symbol.for("pi-desktop.mcp-connectors");

function sharedState(): SharedState {
  const holder = globalThis as unknown as Record<symbol, SharedState | undefined>;
  let state = holder[STATE_KEY];
  if (!state) {
    state = { secrets: new Map(), servers: new Map() };
    holder[STATE_KEY] = state;
  }
  return state;
}

function fingerprint(config: ServerConfig, secrets: Map<string, string>) {
  return createHash("sha256")
    .update(JSON.stringify(config))
    .update(JSON.stringify([...secrets.entries()].sort()))
    .digest("hex");
}

export function statusPayload(mode: "client" | "pi", servers: ServerStatus[], warnings: string[]) {
  const payload = { version: 1, mode, servers, warnings };
  let text = JSON.stringify(payload);
  if (text.length <= MAX_STATUS_CHARS) return text;
  const compact = servers.map((server) => ({
    ...server,
    tools: server.tools.map((tool) => ({ name: tool.name })),
  }));
  text = JSON.stringify({ ...payload, servers: compact });
  if (text.length <= MAX_STATUS_CHARS) return text;
  return JSON.stringify({
    ...payload,
    servers: compact.map((server) => ({ ...server, tools: [] })),
  });
}

function summary(servers: ServerStatus[]) {
  if (servers.length === 0) return undefined;
  const active = servers.filter((server) => server.state !== "disabled");
  const ready = active.filter(
    (server) => server.state === "connected" || server.state === "registered",
  );
  const failed = active.some((server) => server.state === "error");
  return `mcp ${ready.length}/${active.length}${failed ? " !" : ""}`;
}

function toolStatus(tools: Map<string, McpTool>) {
  return [...tools.entries()].map(([name, tool]) => ({
    name,
    description: (tool.title ?? tool.description ?? "").split("\n")[0].slice(0, 160) || undefined,
  }));
}

function closeAll(state: SharedState) {
  for (const server of state.servers.values()) void server.close();
  state.servers.clear();
}

export default function piDesktopMcpConnectors(pi: PiApi) {
  const state = sharedState();
  const builtin = typeof pi.registerMcpServer === "function";
  captureSecrets(process.env, state.secrets, !builtin);
  const warnings: string[] = [];
  let manifest: Manifest = { servers: new Map(), missingSecrets: new Map() };
  const manifestPath = process.env[MANIFEST_ENV];
  try {
    if (manifestPath) manifest = parseManifest(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    warnings.push(
      `Unable to read the connector manifest: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  for (const [name, keys] of manifest.missingSecrets) {
    warnings.push(`${name}: ${keys.join(", ")} missing from Credential Manager`);
  }

  let context: PiContext | undefined;
  const publish = (servers: ServerStatus[]) => {
    try {
      context?.ui?.setStatus?.(
        STATUS_KEY,
        statusPayload(builtin ? "pi" : "client", servers, warnings),
      );
      context?.ui?.setStatus?.(SUMMARY_STATUS_KEY, summary(servers));
    } catch {
      // The session may already be shutting down.
    }
  };

  if (builtin) {
    const errors = new Map<string, string>();
    for (const [name, config] of manifest.servers) {
      const entry: Record<string, unknown> = config.url
        ? { url: config.url, headers: config.headers ?? {} }
        : { command: config.command, args: config.args ?? [], env: config.env ?? {} };
      if (config.cwd) entry.cwd = config.cwd;
      if (config.timeout) entry.timeout = config.timeout;
      if (config.exposure) entry.exposure = config.exposure;
      if (config.description) entry.description = config.description;
      try {
        pi.registerMcpServer?.(name, entry);
      } catch (error) {
        errors.set(name, error instanceof Error ? error.message : String(error));
      }
    }
    const report = () => {
      const tools = pi.getAllTools?.() ?? [];
      publish(
        [...manifest.servers.keys()].map((name) => {
          const prefix = `mcp__${name.replace(/[^A-Za-z0-9_]/g, "_")}__`;
          const owned = tools
            .filter((tool) => tool.name.startsWith(prefix))
            .slice(0, MAX_TOOLS_PER_SERVER)
            .map((tool) => ({
              name: tool.name,
              description: tool.description?.split("\n")[0].slice(0, 160),
            }));
          return {
            name,
            state: errors.has(name) ? "error" : "registered",
            error: errors.get(name),
            tools: owned,
            toolCount: owned.length,
          };
        }),
      );
    };
    for (const event of ["session_start", "agent_end"]) {
      pi.on(event, (_event, ctx) => {
        context = ctx;
        report();
      });
    }
    pi.on("session_shutdown", () => {
      context = undefined;
    });
    return;
  }

  // Reconcile the process-wide pool with the manifest; unchanged servers survive
  // session switches and extension reloads.
  for (const [name, server] of state.servers) {
    const config = manifest.servers.get(name);
    if (!config || fingerprint(config, state.secrets) !== server.fingerprint) {
      void server.close();
      state.servers.delete(name);
    }
  }
  const servers: McpServer[] = [];
  for (const [name, config] of manifest.servers) {
    let server = state.servers.get(name);
    if (!server) {
      server = new McpServer(name, config, fingerprint(config, state.secrets), state.secrets);
      state.servers.set(name, server);
    }
    servers.push(server);
  }
  if (!(globalThis as unknown as Record<symbol, boolean>)[Symbol.for("pi-desktop.mcp-exit")]) {
    (globalThis as unknown as Record<symbol, boolean>)[Symbol.for("pi-desktop.mcp-exit")] = true;
    process.once("exit", () => closeAll(state));
  }

  let active = true;
  const registered = new Set<string>();
  const cwd = () => context?.cwd ?? process.cwd();

  const register = (server: McpServer) => {
    if (!active || server.config.exposure === "hidden") return;
    for (const [toolName, tool] of server.tools) {
      if (registered.has(toolName)) continue;
      registered.add(toolName);
      pi.registerTool({
        name: toolName,
        label: `${server.name}/${tool.title ?? tool.name}`,
        description: `${(tool.description ?? tool.title ?? tool.name).slice(0, MAX_DESCRIPTION_CHARS)}\n\n(MCP tool ${tool.name} from the ${server.name} connector.)`,
        parameters: toolParameters(tool.inputSchema),
        execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
          const current = state.servers.get(server.name) ?? server;
          const target = [...current.tools.values()].find((entry) => entry.name === tool.name);
          if (!target) throw new Error(`${server.name} no longer offers ${tool.name}`);
          let raw: unknown;
          try {
            raw = await current.call(target, params, signal, ctx?.cwd ?? cwd());
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(redact(message, state.secrets.values()).slice(0, 4000));
          }
          const { result, isError } = toToolResult(raw, { server: server.name, tool: tool.name });
          if (isError) {
            const text = result.content
              .map((item) => (item.type === "text" ? item.text : ""))
              .join("\n")
              .trim();
            throw new Error(text || `${tool.name} reported an error`);
          }
          return result;
        },
      });
    }
  };

  const snapshot = (): ServerStatus[] =>
    servers.map((server) => ({
      name: server.name,
      state: server.config.exposure === "hidden" ? "disabled" : server.state,
      error: server.error,
      tools: toolStatus(server.tools).slice(0, MAX_TOOLS_PER_SERVER),
      toolCount: server.tools.size,
    }));

  const listener = () => {
    if (!active) return;
    for (const server of servers) if (server.state === "connected") register(server);
    publish(snapshot());
  };
  for (const server of servers) server.listeners.add(listener);

  const connectAll = () =>
    Promise.all(
      servers
        .filter((server) => server.config.exposure !== "hidden")
        .map((server) => server.connect(cwd()).then(() => register(server))),
    );

  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    listener();
    void connectAll();
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    context = ctx;
    const pending = Promise.all(servers.map((server) => server.settled()));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      pending,
      new Promise<void>((done) => {
        timer = setTimeout(done, FIRST_PROMPT_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  });

  pi.on("session_shutdown", () => {
    active = false;
    context = undefined;
    for (const server of servers) server.listeners.delete(listener);
  });
}
