import type { PiEnvironmentReport } from "@/lib/types";

/** Display name of the detected agent runtime. */
export function runtimeName(environment: PiEnvironmentReport | null | undefined): string {
  return environment?.runtime === "oh-my-pi" ? "oh-my-pi" : "Pi";
}

/** Settings → Pi runtime headline: which runtime and version is in use, or why none is. */
export function runtimeHeadline(environment: PiEnvironmentReport | null | undefined): string {
  if (!environment || environment.status === "missing") return "Pi not found";
  const name = runtimeName(environment);
  const version = environment.version ? `${name} ${environment.version}` : name;
  if (environment.compatible) return environment.validated ? version : `${version} (not validated)`;
  if (environment.status === "incompatible_runtime") return `${version} (not supported)`;
  return `${version} needs attention`;
}

/** Heading of the blocking setup screen shown when no usable runtime is available. */
export function setupHeadline(environment: PiEnvironmentReport | null | undefined): string {
  if (environment?.status === "incompatible_runtime") return "unsupported runtime: oh-my-pi";
  if (environment?.path) return "pi runtime needs attention";
  return "pi runtime not found";
}
