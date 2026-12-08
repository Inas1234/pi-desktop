// Updates the installed Pi CLI to one exact version, without a console window.
//
// Pi's own `pi update --self` always moves to npm's newest release, which can be a release this
// app cannot drive yet. This asks Pi's own installer logic for the command that reinstalls Pi the
// way it was installed (npm, pnpm, yarn or bun) but pins the version Pi Desktop chose, then runs
// it with output piped back to Pi Desktop.
//
// argv: <pi package root> <exact version>
// exit: 0 updated, 2 this installation cannot update itself (instruction on stderr), 1 failed.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [piRoot, version] = process.argv.slice(2);

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

if (!piRoot || !version) fail("Usage: pi-update.mjs <pi package root> <version>");
// Exact release versions only: the value ends up on a package manager's command line.
if (!/^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(version)) fail(`Refusing unexpected version ${version}`);

const load = (relative) => import(pathToFileURL(join(piRoot, "dist", ...relative)).href);

let config;
let childProcess;
try {
  config = await load(["config.js"]);
  childProcess = await load(["utils", "child-process.js"]);
} catch (error) {
  fail(`This Pi installation cannot be updated from Pi Desktop: ${error?.message ?? error}`);
}

const packageName = config.PACKAGE_NAME;
// Pi honours a custom npm command from its global settings; so does this.
let npmCommand;
try {
  const settings = JSON.parse(readFileSync(config.getSettingsPath(), "utf8"));
  if (
    Array.isArray(settings?.npmCommand) &&
    settings.npmCommand.length > 0 &&
    settings.npmCommand.every((part) => typeof part === "string")
  ) {
    npmCommand = settings.npmCommand;
  }
} catch {
  // No settings file, or unreadable: Pi falls back to npm the same way.
}

const target = { packageName, installSpec: `${packageName}@${version}` };
const command = config.getSelfUpdateCommand(packageName, npmCommand, target);
if (!command) {
  const instruction = config.getSelfUpdateUnavailableInstruction?.(packageName, npmCommand, target);
  fail(instruction ?? "This Pi installation cannot update itself.", 2);
}

process.stdout.write(`Running ${command.display}\n`);
for (const step of command.steps ?? [command]) {
  const code = await new Promise((resolve, reject) => {
    const child = childProcess.spawnProcess(step.command, step.args, {
      stdio: ["ignore", "inherit", "inherit"],
      windowsHide: true,
    });
    child.on("error", reject);
    child.on("close", (exitCode) => resolve(exitCode));
  }).catch((error) => fail(`${step.display} could not start: ${error?.message ?? error}`));
  if (code !== 0) fail(`${step.display} exited with code ${code ?? "unknown"}`);
}
process.stdout.write(`Installed ${packageName}@${version}\n`);
