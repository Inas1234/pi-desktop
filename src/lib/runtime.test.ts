import { describe, expect, it } from "vitest";

import { runtimeHeadline, runtimeName, setupHeadline } from "@/lib/runtime";
import type { PiEnvironmentReport } from "@/lib/types";

const report = (overrides: Partial<PiEnvironmentReport>): PiEnvironmentReport => ({
  status: "ready",
  runtime: "pi",
  path: "C:/Users/me/AppData/Roaming/npm/pi.cmd",
  version: "0.80.10",
  compatible: true,
  validated: true,
  nodePath: null,
  message: "Pi is ready.",
  ...overrides,
});

describe("runtime labels", () => {
  it("names the runtime and version in use", () => {
    expect(runtimeHeadline(report({}))).toBe("Pi 0.80.10");
    expect(runtimeName(report({ runtime: undefined }))).toBe("Pi");
    expect(setupHeadline(report({}))).toBe("pi runtime needs attention");
  });

  it("marks a Pi outside the validated releases without blocking it", () => {
    const newer = report({ version: "1.9.0", validated: false });
    expect(runtimeHeadline(newer)).toBe("Pi 1.9.0 (not validated)");
  });

  it("explains an unsupported oh-my-pi install", () => {
    const omp = report({
      status: "incompatible_runtime",
      runtime: "oh-my-pi",
      version: "19.4.9",
      compatible: false,
    });
    expect(runtimeName(omp)).toBe("oh-my-pi");
    expect(runtimeHeadline(omp)).toBe("oh-my-pi 19.4.9 (not supported)");
    expect(setupHeadline(omp)).toBe("unsupported runtime: oh-my-pi");
  });

  it("handles a missing or outdated Pi", () => {
    const missing = report({ status: "missing", path: null, version: null, compatible: false });
    expect(runtimeHeadline(missing)).toBe("Pi not found");
    expect(setupHeadline(missing)).toBe("pi runtime not found");
    expect(
      runtimeHeadline(report({ version: "0.15.0", compatible: false, validated: false })),
    ).toBe("Pi 0.15.0 needs attention");
  });
});
