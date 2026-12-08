/**
 * Pi Desktop built-in browser tools.
 *
 * Pi Desktop loads this extension (with `--extension`) into every Pi process it
 * spawns and passes a loopback address plus a random per-launch token in the
 * environment. The tools forward each call to the desktop app, which drives
 * the browser pane the user can see. Outside Pi Desktop no tools are
 * registered.
 *
 * Wire protocol: one JSON line per TCP connection, answered by one JSON line.
 */

import { connect } from "node:net";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const BRIDGE_STATE = Symbol.for("pi-desktop.browser-bridge");
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 75_000;

interface BridgeConfig {
  port: number;
  token: string;
  client: string | undefined;
}

interface BridgeResponse {
  ok?: boolean;
  result?: unknown;
  error?: string;
}

type Json = Record<string, unknown>;

/** Reads the bridge settings once per process and removes the token from the
 * environment so commands the agent runs do not inherit it. */
function bridgeConfig(): BridgeConfig | null {
  const store = globalThis as unknown as Record<symbol, BridgeConfig | null | undefined>;
  if (store[BRIDGE_STATE] === undefined) {
    const address = process.env.PI_DESKTOP_BROWSER_ADDR ?? "";
    const token = process.env.PI_DESKTOP_BROWSER_TOKEN ?? "";
    const client = process.env.PI_DESKTOP_BROWSER_CLIENT || undefined;
    delete process.env.PI_DESKTOP_BROWSER_ADDR;
    delete process.env.PI_DESKTOP_BROWSER_TOKEN;
    delete process.env.PI_DESKTOP_BROWSER_CLIENT;
    const match = /^127\.0\.0\.1:(\d{1,5})$/.exec(address);
    store[BRIDGE_STATE] =
      match && token.length >= 32 ? { port: Number(match[1]), token, client } : null;
  }
  return store[BRIDGE_STATE] ?? null;
}

function send(bridge: BridgeConfig, action: Json, signal: AbortSignal | undefined): Promise<Json> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: bridge.port });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error: Error | null, value?: Json) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      if (error) reject(error);
      else resolve(value ?? {});
    };
    const onAbort = () => finish(new Error("Browser action cancelled"));
    const timer = setTimeout(
      () => finish(new Error("Pi Desktop did not answer the browser request in time")),
      REQUEST_TIMEOUT_MS,
    );
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });

    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ token: bridge.token, client: bridge.client, action })}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        finish(new Error("The browser response was too large"));
        return;
      }
      chunks.push(chunk);
    });
    socket.on("end", () => {
      let response: BridgeResponse;
      try {
        response = JSON.parse(Buffer.concat(chunks).toString("utf8")) as BridgeResponse;
      } catch {
        finish(new Error("Pi Desktop returned an unreadable browser response"));
        return;
      }
      if (response.ok) finish(null, (response.result ?? {}) as Json);
      else finish(new Error(response.error || "The browser action failed"));
    });
    socket.on("error", (error: Error) =>
      finish(new Error(`The Pi Desktop browser is unavailable: ${error.message}`)),
    );
  });
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function pageLine(result: Json): string {
  const title = str(result.title);
  const url = str(result.url);
  return title ? `${title} — ${url}` : url;
}

function text(value: string, details: Json = {}) {
  return { content: [{ type: "text" as const, text: value }], details };
}

export default function desktopBrowser(pi: ExtensionAPI) {
  const bridge = bridgeConfig();
  if (!bridge) return;
  const call = (action: Json, signal: AbortSignal | undefined) => send(bridge, action, signal);

  pi.registerTool({
    name: "browser_navigate",
    label: "Browser: navigate",
    description:
      "Open an absolute http(s) URL in the Pi Desktop browser pane, which the user can see, and wait for it to load. Works for public sites and local dev servers such as http://localhost:5173. Use newTab to keep the current page open.",
    promptSnippet: "Open web pages and local dev servers in the Pi Desktop browser pane",
    promptGuidelines: [
      "Use browser_navigate, then browser_read or browser_screenshot, to inspect web pages or preview local dev servers in Pi Desktop's visible browser pane.",
      "Use browser_click and browser_type with CSS selectors found through browser_read; re-read the page after interacting.",
    ],
    parameters: Type.Object({
      url: Type.String({ description: "Absolute http or https URL" }),
      newTab: Type.Optional(Type.Boolean({ description: "Open in a new tab" })),
    }),
    async execute(_id, params, signal) {
      const result = await call(
        { type: "navigate", url: params.url, newTab: params.newTab ?? false },
        signal,
      );
      const note = result.loaded === false ? " (still loading)" : "";
      return text(`Opened ${pageLine(result)} in ${str(result.tabId)}${note}`, result);
    },
  });

  pi.registerTool({
    name: "browser_read",
    label: "Browser: read page",
    description:
      "Return the visible text of the active browser tab (or of the first element matching a CSS selector), plus up to 40 links. Text defaults to 20000 characters and is capped at 50000.",
    parameters: Type.Object({
      selector: Type.Optional(
        Type.String({ description: "CSS selector to read instead of the whole page" }),
      ),
      maxChars: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 50_000, description: "Maximum characters of text" }),
      ),
    }),
    async execute(_id, params, signal) {
      const result = await call(
        { type: "read", selector: params.selector ?? null, maxChars: params.maxChars ?? null },
        signal,
      );
      const lines = [`# ${pageLine(result)}`, "", str(result.text) || "(no visible text)"];
      if (result.truncated) {
        lines.push(
          "",
          `[Text truncated at ${str(result.text).length} of ${String(result.total)} characters. Pass maxChars or a selector to read more.]`,
        );
      }
      const links = Array.isArray(result.links) ? (result.links as Json[]) : [];
      if (links.length > 0) {
        lines.push("", "Links:");
        for (const link of links)
          lines.push(`- ${str(link.text) || "(no text)"}: ${str(link.href)}`);
      }
      return text(lines.join("\n"), {
        url: result.url,
        title: result.title,
        truncated: result.truncated,
        total: result.total,
      });
    },
  });

  pi.registerTool({
    name: "browser_screenshot",
    label: "Browser: screenshot",
    description:
      "Capture the visible part of the active browser tab as a JPEG image (at most 1280 pixels on the longest side).",
    parameters: Type.Object({}),
    async execute(_id, _params, signal) {
      const result = await call({ type: "screenshot" }, signal);
      const data = str(result.data);
      if (!data) throw new Error("The browser returned no image");
      const summary = `Screenshot of ${pageLine(result)} (${String(result.width)}×${String(result.height)})`;
      return {
        content: [
          { type: "image" as const, data, mimeType: str(result.mimeType) || "image/jpeg" },
          { type: "text" as const, text: summary },
        ],
        details: {
          url: result.url,
          title: result.title,
          width: result.width,
          height: result.height,
        },
      };
    },
  });

  pi.registerTool({
    name: "browser_click",
    label: "Browser: click",
    description:
      "Click the first element matching a CSS selector in the active browser tab, then wait briefly for any navigation it starts.",
    parameters: Type.Object({
      selector: Type.String({ description: "CSS selector of the element to click" }),
    }),
    async execute(_id, params, signal) {
      const result = await call({ type: "click", selector: params.selector }, signal);
      const clicked = (result.clicked ?? {}) as Json;
      const label = str(clicked.text) ? ` "${str(clicked.text)}"` : "";
      return text(`Clicked <${str(clicked.tag)}>${label}. Now at ${pageLine(result)}`, result);
    },
  });

  pi.registerTool({
    name: "browser_type",
    label: "Browser: type",
    description:
      "Focus the element matching a CSS selector in the active browser tab and type text into it. Set clear to replace existing text and submit to press Enter afterwards.",
    parameters: Type.Object({
      selector: Type.String({
        description: "CSS selector of an input, textarea, or editable element",
      }),
      text: Type.String({ description: "Text to type (up to 10000 characters)" }),
      clear: Type.Optional(Type.Boolean({ description: "Replace the existing value" })),
      submit: Type.Optional(Type.Boolean({ description: "Press Enter after typing" })),
    }),
    async execute(_id, params, signal) {
      const result = await call(
        {
          type: "type",
          selector: params.selector,
          text: params.text,
          clear: params.clear ?? false,
          submit: params.submit ?? false,
        },
        signal,
      );
      const submitted = result.submitted ? " and pressed Enter" : "";
      return text(
        `Typed ${String(result.typedChars)} characters into <${str(result.tag)}>${submitted}. Now at ${pageLine(result)}`,
        result,
      );
    },
  });

  pi.registerTool({
    name: "browser_tabs",
    label: "Browser: tabs",
    description:
      "List, open, select, or close tabs in the Pi Desktop browser pane (at most 6 tabs). select and close need tabId; new accepts an optional url.",
    parameters: Type.Object({
      action: StringEnum(["list", "new", "select", "close"] as const),
      tabId: Type.Optional(Type.String()),
      url: Type.Optional(Type.String({ description: "URL for a new tab" })),
    }),
    async execute(_id, params, signal) {
      const result = await call(
        { type: "tabs", op: params.action, tabId: params.tabId ?? null, url: params.url ?? null },
        signal,
      );
      const tabs = Array.isArray(result.tabs) ? (result.tabs as Json[]) : [];
      const lines = tabs.map(
        (tab) =>
          `${tab.id === result.activeTabId ? "*" : " "} ${str(tab.id)}: ${pageLine(tab)}${tab.loading ? " (loading)" : ""}`,
      );
      return text(lines.length > 0 ? lines.join("\n") : "No browser tabs are open.", result);
    },
  });
}
