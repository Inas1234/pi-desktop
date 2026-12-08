// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import piDesktopMcpConnectors, {
  assignToolNames,
  captureSecrets,
  expandPlaceholders,
  LineFramer,
  MANIFEST_ENV,
  MAX_RESULT_TEXT_BYTES,
  namespacedToolName,
  parseManifest,
  redact,
  resolveLaunch,
  SECRET_PREFIX,
  SseParser,
  STATUS_KEY,
  SUMMARY_STATUS_KEY,
  serverEnvironment,
  statusPayload,
  type ToolResult,
  toolParameters,
  toToolResult,
  truncateMiddle,
} from "./mcp-connectors";

const FIXTURE = resolve(__dirname, "fixtures", "echo-server.mjs");

interface RegisteredTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    id: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ): Promise<ToolResult>;
}

type Handler = Parameters<Parameters<typeof piDesktopMcpConnectors>[0]["on"]>[1];

function fakePi(withBuiltin = false) {
  const tools = new Map<string, RegisteredTool>();
  const handlers = new Map<string, Handler[]>();
  const statuses = new Map<string, string | undefined>();
  const registrations = new Map<string, Record<string, unknown>>();
  const ctx = {
    cwd: process.cwd(),
    ui: { setStatus: (key: string, text: string | undefined) => statuses.set(key, text) },
  };
  const api = {
    registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
    on: (event: string, handler: Handler) =>
      handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    ...(withBuiltin
      ? {
          registerMcpServer: (name: string, config: Record<string, unknown>) =>
            registrations.set(name, config),
          getAllTools: () => [{ name: "mcp__docs__search", description: "Search docs" }],
        }
      : {}),
  };
  return {
    api,
    tools,
    statuses,
    registrations,
    async emit(event: string) {
      for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
    },
    status() {
      const text = statuses.get(STATUS_KEY);
      return text ? JSON.parse(text) : null;
    },
  };
}

function resetSharedState() {
  const holder = globalThis as unknown as Record<symbol, unknown>;
  const state = holder[Symbol.for("pi-desktop.mcp-connectors")] as
    | { servers: Map<string, { close(): Promise<void> }> }
    | undefined;
  const closing = state ? [...state.servers.values()].map((server) => server.close()) : [];
  delete holder[Symbol.for("pi-desktop.mcp-connectors")];
  return Promise.all(closing);
}

function textOf(result: ToolResult) {
  return result.content.map((item) => (item.type === "text" ? item.text : "")).join("");
}

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "pi-desktop-mcp-test-"));
});

afterEach(async () => {
  await resetSharedState();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(SECRET_PREFIX)) delete process.env[key];
  }
  delete process.env[MANIFEST_ENV];
  delete process.env.FAKE_PROVIDER_API_KEY;
  rmSync(directory, { recursive: true, force: true });
});

function writeManifest(value: unknown) {
  const path = join(directory, "connectors.json");
  writeFileSync(path, JSON.stringify(value));
  process.env[MANIFEST_ENV] = path;
}

describe("connector manifest and secrets", () => {
  it("parses tolerant manifests and skips invalid entries", () => {
    const manifest = parseManifest(
      JSON.stringify({
        mcpServers: {
          ok: { command: "node", args: ["a", 1], env: { A: "x", B: 2 } },
          web: { url: "https://example.com/mcp", headers: { Authorization: `\${S}` } },
          "bad name": { command: "node" },
          empty: {},
        },
        missingSecrets: { ok: ["TOKEN", 3] },
      }),
    );
    expect([...manifest.servers.keys()]).toEqual(["ok", "web"]);
    expect(manifest.servers.get("ok")).toMatchObject({ args: ["a"], env: { A: "x" } });
    expect(manifest.missingSecrets.get("ok")).toEqual(["TOKEN"]);
  });

  it("moves secrets out of the environment and expands placeholders", () => {
    const env: NodeJS.ProcessEnv = { [`${SECRET_PREFIX}0`]: "s3cret-value", PATH: "p" };
    const secrets = new Map<string, string>();
    captureSecrets(env, secrets, true);
    expect(env).toEqual({ PATH: "p" });
    expect(
      expandPlaceholders(`Bearer \${PI_DESKTOP_MCP_SECRET_0}`, (name) => secrets.get(name)),
    ).toBe("Bearer s3cret-value");
    expect(expandPlaceholders(`\${UNKNOWN}x`, () => undefined)).toBe("x");
  });

  it("redacts secret values from diagnostics", () => {
    expect(redact("token s3cret-value failed (s3cret-value)", ["s3cret-value", "ab"])).toBe(
      "token [redacted] failed ([redacted])",
    );
  });

  it("gives servers only a minimal inherited environment", () => {
    const env = serverEnvironment(
      { PATH: "bin", ANTHROPIC_API_KEY: "k", PI_DESKTOP_MCP_SECRET_0: "s", TEMP: "t" },
      { TOKEN: "x" },
    );
    expect(env).toEqual({ PATH: "bin", TEMP: "t", TOKEN: "x" });
  });
});

describe("tool naming, schemas, and results", () => {
  it("namespaces tool names like Pi and bounds their length", () => {
    expect(namespacedToolName("my-server", "read.file")).toBe("mcp__my_server__read_file");
    const long = namespacedToolName("server", "x".repeat(100));
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long).not.toBe(namespacedToolName("server", `${"x".repeat(99)}y`));
    const names = [...assignToolNames("s", [{ name: "read-file" }, { name: "read_file" }]).keys()];
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
  });

  it("normalizes input schemas into object schemas", () => {
    expect(toolParameters(undefined)).toMatchObject({ type: "object", additionalProperties: true });
    expect(
      toolParameters({ $schema: "x", type: "object", properties: { a: { type: "string" } } }),
    ).toEqual({ type: "object", properties: { a: { type: "string" } } });
    expect(
      toolParameters({ properties: { a: { description: "y".repeat(70_000) } } }),
    ).toMatchObject({ additionalProperties: true });
  });

  it("truncates large text in the middle and keeps valid UTF-8", () => {
    const { text, truncated } = truncateMiddle(`${"é".repeat(40_000)}end`, 1000);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(text)).toBeLessThan(1100);
    expect(text).toContain("chars truncated");
    expect(text).not.toContain("\uFFFD");
  });

  it("bounds results, persists full text, and surfaces errors", () => {
    const persisted: string[] = [];
    const { result } = toToolResult(
      {
        content: [
          { type: "text", text: "a".repeat(MAX_RESULT_TEXT_BYTES * 2) },
          { type: "audio", data: "x" },
          { type: "resource_link", uri: "file:///x", name: "x" },
        ],
      },
      { server: "s", tool: "t" },
      (text) => {
        persisted.push(text);
        return "C:\\temp\\full.txt";
      },
    );
    expect(Buffer.byteLength(textOf(result))).toBeLessThan(MAX_RESULT_TEXT_BYTES + 200);
    expect(textOf(result)).toContain("Full output saved to: C:\\temp\\full.txt");
    expect(persisted[0]).toContain("unsupported or oversized");
    expect(
      toToolResult(
        { content: [{ type: "text", text: "no" }], isError: true },
        { server: "s", tool: "t" },
      ).isError,
    ).toBe(true);
    expect(
      textOf(toToolResult({ structuredContent: { a: 1 } }, { server: "s", tool: "t" }).result),
    ).toContain('"a": 1');
  });

  it("caps the status payload", () => {
    const servers = Array.from({ length: 30 }, (_, index) => ({
      name: `s${index}`,
      state: "connected" as const,
      toolCount: 200,
      tools: Array.from({ length: 200 }, (_, tool) => ({
        name: `t${tool}`,
        description: "d".repeat(150),
      })),
    }));
    expect(statusPayload("client", servers, []).length).toBeLessThanOrEqual(200 * 1024);
  });
});

describe("framing", () => {
  it("frames fragmented UTF-8 records on LF and strips CR", () => {
    const framer = new LineFramer(1024);
    const bytes = Buffer.from('{"a":"é"}\r\n{"b":"\u2028"}\n');
    const first = framer.push(bytes.subarray(0, 7));
    const second = framer.push(bytes.subarray(7));
    expect(first.lines).toEqual([]);
    expect(second.lines).toEqual(['{"a":"é"}', '{"b":"\u2028"}']);
  });

  it("drops oversized records and resumes at the next LF", () => {
    const framer = new LineFramer(8);
    const { lines, dropped } = framer.push(Buffer.from("0123456789abc\nok\n"));
    expect(dropped).toBe(1);
    expect(lines).toEqual(["ok"]);
  });

  it("parses server-sent events across chunks", () => {
    const parser = new SseParser(1024);
    expect(parser.push('event: message\ndata: {"a"')).toEqual([]);
    expect(parser.push(":1}\r\n\r\ndata: x\n")).toEqual(['{"a":1}']);
    expect(parser.push("data: y\n\n")).toEqual(["x\ny"]);
    expect(() => new SseParser(4).push("data: too long")).toThrow();
  });
});

describe("windows launch resolution", () => {
  it("wraps cmd shims in cmd.exe with escaped arguments", () => {
    const launch = resolveLaunch(
      "npx",
      ["-y", "pkg & calc", 'say "hi"'],
      { PATH: "C:\\node", PATHEXT: ".EXE;.CMD", ComSpec: "C:\\Windows\\cmd.exe" },
      "D:\\project",
      "win32",
      (path) => path === "C:\\node\\npx.CMD",
    );
    expect(launch.file).toBe("C:\\Windows\\cmd.exe");
    expect(launch.verbatim).toBe(true);
    expect(launch.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(launch.args[3]).toContain("^&");
    expect(launch.args[3]).not.toMatch(/[^^]&/);
  });

  it("runs executables directly and leaves other platforms alone", () => {
    expect(
      resolveLaunch("node", ["x"], { PATH: "C:\\n" }, "D:\\", "win32", (path) =>
        path.toUpperCase().endsWith("NODE.EXE"),
      ),
    ).toMatchObject({ args: ["x"], verbatim: false });
    expect(resolveLaunch("npx", ["x"], {}, "/", "linux")).toEqual({
      file: "npx",
      args: ["x"],
      verbatim: false,
    });
  });
});

describe("stdio connectors", () => {
  it("connects, registers namespaced tools, and calls them with bounded results", async () => {
    process.env[`${SECRET_PREFIX}0`] = "prefix-secret: ";
    process.env.FAKE_PROVIDER_API_KEY = "provider";
    writeManifest({
      version: 1,
      mcpServers: {
        "echo-fixture": {
          command: process.execPath,
          args: [FIXTURE],
          env: { ECHO_PREFIX: `\${${SECRET_PREFIX}0}` },
        },
      },
    });
    const pi = fakePi();
    piDesktopMcpConnectors(pi.api);
    expect(process.env[`${SECRET_PREFIX}0`]).toBeUndefined();

    await pi.emit("session_start");
    await pi.emit("before_agent_start");

    expect([...pi.tools.keys()].sort()).toEqual([
      "mcp__echo_fixture__big",
      "mcp__echo_fixture__echo",
      "mcp__echo_fixture__env_check",
      "mcp__echo_fixture__fail",
      "mcp__echo_fixture__pixel",
    ]);
    const echo = pi.tools.get("mcp__echo_fixture__echo");
    expect(echo?.parameters).toMatchObject({ required: ["text"] });
    expect(textOf(await (echo as RegisteredTool).execute("1", { text: "hi" }))).toBe(
      "prefix-secret: hi",
    );

    const leaked = await pi.tools.get("mcp__echo_fixture__env_check")?.execute("2", {});
    expect(JSON.parse(textOf(leaked as ToolResult))).toEqual({ leaked: [] });

    const big = await pi.tools.get("mcp__echo_fixture__big")?.execute("3", {});
    const bigText = textOf(big as ToolResult);
    expect(Buffer.byteLength(bigText)).toBeLessThan(MAX_RESULT_TEXT_BYTES + 400);
    const saved = /Full output saved to: (.+)\]$/.exec(bigText)?.[1];
    expect(saved && readFileSync(saved, "utf8").length).toBe(200_000);
    if (saved) rmSync(saved, { force: true });

    await expect(pi.tools.get("mcp__echo_fixture__fail")?.execute("4", {})).rejects.toThrow(
      "failed on purpose",
    );
    const pixel = await pi.tools.get("mcp__echo_fixture__pixel")?.execute("5", {});
    expect(pixel?.content[0]).toMatchObject({ type: "image", mimeType: "image/png" });

    expect(pi.status()).toMatchObject({
      mode: "client",
      servers: [{ name: "echo-fixture", state: "connected", toolCount: 5 }],
    });
    expect(pi.statuses.get(SUMMARY_STATUS_KEY)).toBe("mcp 1/1");
  }, 30_000);

  it("reports startup failures without leaking secrets", async () => {
    process.env[`${SECRET_PREFIX}0`] = "super-secret-token";
    writeManifest({
      mcpServers: {
        broken: {
          command: process.execPath,
          args: ["-e", "console.error('bad token super-secret-token'); process.exit(3)"],
          env: { TOKEN: `\${${SECRET_PREFIX}0}` },
        },
      },
    });
    const pi = fakePi();
    piDesktopMcpConnectors(pi.api);
    await pi.emit("session_start");
    await pi.emit("before_agent_start");
    const status = pi.status();
    expect(status.servers[0].state).toBe("error");
    expect(status.servers[0].error).toContain("code 3");
    expect(JSON.stringify(status)).not.toContain("super-secret-token");
    expect(pi.statuses.get(SUMMARY_STATUS_KEY)).toBe("mcp 0/1 !");
  }, 30_000);
});

describe("streamable HTTP connectors", () => {
  let server: Server;
  let url: string;
  const seen: Array<{ method: string; auth?: string; session?: string }> = [];

  beforeEach(async () => {
    seen.length = 0;
    server = createServer((request: IncomingMessage, response) => {
      if (request.method === "DELETE") {
        response.writeHead(204).end();
        return;
      }
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const message = JSON.parse(body);
        seen.push({
          method: message.method,
          auth: request.headers.authorization,
          session: request.headers["mcp-session-id"] as string | undefined,
        });
        if (request.headers.authorization !== "Bearer http-secret") {
          response.writeHead(401, { "content-type": "text/plain" }).end("denied");
          return;
        }
        if (message.id === undefined) {
          response.writeHead(202).end();
          return;
        }
        if (message.method === "initialize") {
          response.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "abc" });
          response.write(
            `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: {} })}\n\n`,
          );
          response.end(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: {} } })}\n\n`,
          );
          return;
        }
        const result =
          message.method === "tools/list"
            ? { tools: [{ name: "search", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: `found ${message.params.arguments.q}` }] };
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });

  afterEach(async () => {
    await resetSharedState();
    await new Promise<void>((done) => server.close(() => done()));
  });

  it("negotiates a session over SSE and calls tools", async () => {
    process.env[`${SECRET_PREFIX}0`] = "Bearer http-secret";
    writeManifest({
      mcpServers: { docs: { url, headers: { Authorization: `\${${SECRET_PREFIX}0}` } } },
    });
    const pi = fakePi();
    piDesktopMcpConnectors(pi.api);
    await pi.emit("session_start");
    await pi.emit("before_agent_start");
    const tool = pi.tools.get("mcp__docs__search");
    expect(textOf(await (tool as RegisteredTool).execute("1", { q: "mcp" }))).toBe("found mcp");
    expect(seen.map((entry) => entry.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/call",
    ]);
    expect(seen[0].session).toBeUndefined();
    expect(seen.slice(1).every((entry) => entry.session === "abc")).toBe(true);
  }, 30_000);

  it("reports authorization failures without the header value", async () => {
    process.env[`${SECRET_PREFIX}0`] = "Bearer wrong-secret";
    writeManifest({
      mcpServers: { docs: { url, headers: { Authorization: `\${${SECRET_PREFIX}0}` } } },
    });
    const pi = fakePi();
    piDesktopMcpConnectors(pi.api);
    await pi.emit("session_start");
    await pi.emit("before_agent_start");
    const status = pi.status();
    expect(status.servers[0]).toMatchObject({ state: "error" });
    expect(status.servers[0].error).toContain("HTTP 401");
    expect(JSON.stringify(status)).not.toContain("wrong-secret");
  }, 30_000);
});

describe("Pi built-in MCP delegation", () => {
  it("registers servers with Pi and keeps placeholders instead of secret values", async () => {
    process.env[`${SECRET_PREFIX}0`] = "Bearer builtin-secret";
    writeManifest({
      mcpServers: {
        docs: {
          url: "https://example.com/mcp",
          headers: { Authorization: `\${${SECRET_PREFIX}0}` },
        },
        local: { command: "node", args: ["server.js"], exposure: "direct" },
      },
    });
    const pi = fakePi(true);
    piDesktopMcpConnectors(pi.api);
    expect(pi.registrations.get("docs")).toEqual({
      url: "https://example.com/mcp",
      headers: { Authorization: `\${${SECRET_PREFIX}0}` },
    });
    expect(pi.registrations.get("local")).toMatchObject({ command: "node", exposure: "direct" });
    expect(process.env[`${SECRET_PREFIX}0`]).toBe("Bearer builtin-secret");
    await pi.emit("session_start");
    expect(pi.status()).toMatchObject({
      mode: "pi",
      servers: [
        { name: "docs", state: "registered", toolCount: 1 },
        { name: "local", state: "registered", toolCount: 0 },
      ],
    });
  });
});
