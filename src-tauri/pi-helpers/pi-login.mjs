// Pi Desktop sign-in helper.
//
// Runs Pi's own provider login (`ModelRuntime.login`, the same flow as `/login`) from the user's
// installed Pi package, without a console window. Pi performs the OAuth exchange and writes its
// own auth.json; this script only relays Pi's prompts and events to Pi Desktop as JSON lines.
//
// argv: <pi package root> <provider id> <agent dir>
// stdout: {"type":"event","event":AuthEvent} | {"type":"prompt","id":n,"prompt":{...}}
//         | {"type":"prompt_cancelled","id":n} | {"type":"done"} | {"type":"error","message":s}
// stdin:  {"type":"answer","id":n,"value":s} | {"type":"cancel"}

import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const MAX_TEXT = 4_000;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function bounded(value) {
  const text = typeof value === "string" ? value : String(value ?? "");
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
}

const [piRoot, providerId, agentDir] = process.argv.slice(2);
if (!piRoot || !providerId || !agentDir) {
  send({ type: "error", message: "The sign-in helper was started without its arguments." });
  process.exit(2);
}

const abort = new AbortController();
const pending = new Map();
let nextPromptId = 1;

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message?.type === "cancel") {
    abort.abort();
    for (const { reject } of pending.values()) reject(new Error("Sign-in was cancelled."));
    pending.clear();
    return;
  }
  if (message?.type === "answer" && pending.has(message.id)) {
    const { resolve } = pending.get(message.id);
    pending.delete(message.id);
    resolve(typeof message.value === "string" ? message.value : "");
  }
});
// Pi Desktop closing stdin means it went away: stop instead of waiting forever.
input.on("close", () => abort.abort());

const interaction = {
  signal: abort.signal,
  prompt(prompt) {
    const id = nextPromptId++;
    const options = Array.isArray(prompt.options)
      ? prompt.options.slice(0, 50).map((option) => ({
          id: bounded(option.id),
          label: bounded(option.label),
          description: option.description === undefined ? undefined : bounded(option.description),
        }))
      : undefined;
    send({
      type: "prompt",
      id,
      prompt: {
        type: prompt.type,
        message: bounded(prompt.message),
        placeholder: prompt.placeholder === undefined ? undefined : bounded(prompt.placeholder),
        options,
      },
    });
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      const cancel = () => {
        if (!pending.has(id)) return;
        pending.delete(id);
        send({ type: "prompt_cancelled", id });
        reject(new Error("Prompt cancelled"));
      };
      prompt.signal?.addEventListener("abort", cancel, { once: true });
      abort.signal.addEventListener("abort", cancel, { once: true });
    });
  },
  notify(event) {
    send({ type: "event", event });
  },
};

try {
  const { ModelRuntime } = await import(pathToFileURL(join(piRoot, "dist", "index.js")).href);
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    allowModelNetwork: false,
  });
  const provider = runtime.getProvider(providerId);
  if (!provider?.auth?.oauth?.login) {
    throw new Error(`Pi has no subscription sign-in for "${providerId}".`);
  }
  await runtime.login(providerId, "oauth", interaction);
  send({ type: "done" });
  process.exit(0);
} catch (error) {
  send({
    type: "error",
    message: abort.signal.aborted
      ? "Sign-in was cancelled."
      : bounded(error instanceof Error ? error.message : error),
  });
  process.exit(1);
}
