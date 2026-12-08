#!/usr/bin/env node
// A trivial stdio MCP server used by tests and the README smoke check.
// Tools: echo (text), env_check (reports which secrets leaked), big (long text),
// fail (isError result), pixel (image content).
import { createInterface } from "node:readline";

const tools = [
  {
    name: "echo",
    description: "Echo the given text back, prefixed by ECHO_PREFIX.",
    inputSchema: {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
  },
  {
    name: "env_check",
    description: "Report which sensitive variables are visible to the server.",
    inputSchema: { type: "object", properties: {} },
  },
  { name: "big", description: "Return a large text result.", inputSchema: { type: "object" } },
  { name: "fail", description: "Always fails.", inputSchema: { type: "object" } },
  { name: "pixel", description: "Return a 1x1 PNG.", inputSchema: { type: "object" } },
];

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function call(name, args) {
  switch (name) {
    case "echo":
      return { content: [{ type: "text", text: `${process.env.ECHO_PREFIX ?? ""}${args.text}` }] };
    case "env_check": {
      const leaked = Object.keys(process.env).filter(
        (key) => key.startsWith("PI_DESKTOP_MCP_") || key.endsWith("_API_KEY"),
      );
      return { content: [{ type: "text", text: JSON.stringify({ leaked }) }] };
    }
    case "big":
      return { content: [{ type: "text", text: "x".repeat(200_000) }] };
    case "fail":
      return { content: [{ type: "text", text: "the fixture failed on purpose" }], isError: true };
    case "pixel":
      return { content: [{ type: "image", data: PNG, mimeType: "image/png" }] };
    default:
      return null;
  }
}

process.stderr.write("echo-server ready\n");
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    reply(message.id, {
      protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "echo-server", version: "1.0.0" },
    });
  } else if (message.method === "tools/list") {
    reply(message.id, { tools });
  } else if (message.method === "tools/call") {
    const result = call(message.params?.name, message.params?.arguments ?? {});
    if (result) reply(message.id, result);
    else {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Unknown tool" } })}\n`,
      );
    }
  } else {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } })}\n`,
    );
  }
});
lines.on("close", () => process.exit(0));
