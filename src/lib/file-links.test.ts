import { describe, expect, it } from "vitest";

import { looksLikeFilePath, parseFileTarget } from "@/lib/file-links";

describe("parseFileTarget", () => {
  it("parses relative paths with and without a line", () => {
    expect(parseFileTarget("src/a.ts")).toEqual({ path: "src/a.ts", line: null });
    expect(parseFileTarget("src/a.ts:42")).toEqual({ path: "src/a.ts", line: 42 });
    expect(parseFileTarget("src/a.ts:42:7")).toEqual({ path: "src/a.ts", line: 42 });
    expect(parseFileTarget("./a.ts")).toEqual({ path: "./a.ts", line: null });
  });

  it("accepts #L anchors", () => {
    expect(parseFileTarget("src/a.ts#L12")).toEqual({ path: "src/a.ts", line: 12 });
    expect(parseFileTarget("src/a.ts#L12-L20")).toEqual({ path: "src/a.ts", line: 12 });
  });

  it("parses windows absolute paths with line", () => {
    expect(parseFileTarget("D:\\repo\\src\\a.ts:12")).toEqual({
      path: "D:\\repo\\src\\a.ts",
      line: 12,
    });
    expect(parseFileTarget("file:///D:/repo/a.ts#L3")).toEqual({ path: "D:/repo/a.ts", line: 3 });
  });

  it("accepts known extensionless names", () => {
    expect(parseFileTarget("Dockerfile")).toEqual({ path: "Dockerfile", line: null });
    expect(parseFileTarget("config/.env.local")).toEqual({
      path: "config/.env.local",
      line: null,
    });
  });

  it("rejects urls and prose", () => {
    for (const value of [
      "https://x.y/a.ts",
      "mailto:a@b.c",
      "hello world.ts",
      "src/folder",
      "",
      `${"a/".repeat(140)}a.ts`,
    ]) {
      expect(parseFileTarget(value), value).toBeNull();
    }
  });
});

describe("looksLikeFilePath", () => {
  it("accepts paths and bare file names", () => {
    expect(looksLikeFilePath("src/app.tsx")).toBe(true);
    expect(looksLikeFilePath("src/app.tsx:42")).toBe(true);
    expect(looksLikeFilePath("README.md")).toBe(true);
    expect(looksLikeFilePath("src\\lib\\types.ts")).toBe(true);
  });

  it("rejects code that only resembles a name", () => {
    for (const value of ["v1.2", "e.g.", "foo.bar()", "obj.prop", "1.5", "a.b.c", "x = 1.ts"]) {
      expect(looksLikeFilePath(value), value).toBe(false);
    }
  });

  it("does not throw on a file URL with a stray percent sign", () => {
    expect(() => parseFileTarget("file:///C:/100%.txt")).not.toThrow();
    expect(parseFileTarget("file:///C:/100%.txt")).toBeNull();
  });
});
