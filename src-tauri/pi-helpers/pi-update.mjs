// Updates the installed Pi CLI to one exact version, without a console window.
//
// Pi's own `pi update --self` always moves to whatever pi.dev reports. This asks the installed Pi's
// own installer logic for the command that reinstalls Pi the way it was installed (npm or pnpm on
// Windows, or the user's own self-update command on Pi 1.5+) but pins the version Pi Desktop chose,
// then runs it with output piped back to Pi Desktop. A Pi whose installer logic is missing or does
// not pin the version (older releases) is told how to update itself instead.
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
const manualInstruction = () =>
  `Update ${packageName}@${version} the way you installed it, for example: npm install -g ${packageName}@${version}`;
if (typeof packageName !== "string" || typeof config.getSelfUpdateCommand !== "function") {
  fail(`This Pi cannot update itself from Pi Desktop. ${manualInstruction()}`, 2);
}
const stringArray = (value) =>
  Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string")
    ? value
    : undefined;
// Pi honours a custom npm command and (1.5+) a custom self-update command from its global
// settings; so does this.
let settings = {};
try {
  settings = JSON.parse(readFileSync(config.getSettingsPath(), "utf8")) ?? {};
} catch {
  // No settings file, or unreadable: Pi falls back to its defaults the same way.
}
const npmCommand = stringArray(settings.npmCommand);
const target = { packageName, installSpec: `${packageName}@${version}` };

// Pi 1.5+: `PI_SELF_UPDATE_COMMAND` or the `selfUpdateCommand` setting is explicit user intent and
// replaces install-method detection, as in `pi update`.
const configured =
  typeof config.getConfiguredSelfUpdateArgv === "function" &&
  typeof config.makeConfiguredSelfUpdateCommand === "function"
    ? config.getConfiguredSelfUpdateArgv(stringArray(settings.selfUpdateCommand))
    : undefined;

let command;
if (configured) {
  command = config.makeConfiguredSelfUpdateCommand(configured, { packageName, version });
} else {
  const method = config.detectInstallMethod?.();
  // Like `pi update`, update on Windows only npm and pnpm installs.
  if (process.platform === "win32" && method && method !== "npm" && method !== "pnpm") {
    fail(
      `Pi updates itself on Windows only for npm and pnpm installs (this one: ${method}). Update ${target.installSpec} the way you installed it.`,
      2,
    );
  }
  try {
    command = config.getSelfUpdateCommand(packageName, npmCommand, target);
  } catch (error) {
    fail(
      `This Pi cannot update itself from Pi Desktop (${error?.message ?? error}). ${manualInstruction()}`,
      2,
    );
  }
  if (!command) {
    const instruction = config.getSelfUpdateUnavailableInstruction?.(
      packageName,
      npmCommand,
      target,
    );
    fail(instruction ?? "This Pi installation cannot update itself.", 2);
  }
}

const steps = command.steps ?? [command];
// An older installer ignores the pinned target and would install whatever is newest. A configured
// command is the user's own choice and runs as written, as in `pi update`.
const pinned = steps.some(
  (step) => Array.isArray(step.args) && step.args.some((arg) => String(arg).includes(version)),
);
if (!configured && !pinned)
  fail(`This Pi cannot install a chosen version itself. ${manualInstruction()}`, 2);

process.stdout.write(`Running ${command.display}\n`);
for (const step of steps) {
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
