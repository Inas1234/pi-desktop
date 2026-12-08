import {
  chatFileChanges,
  chatFilePatch,
  completedToolSignature,
  highlightLine,
  languageFor,
  MAX_CHAT_PATCH_CHARS,
  parsePatch,
  relativeToProject,
  toolPatch,
  toSplitRows,
} from "@/lib/changes";
import type { ToolItem, TranscriptItem } from "@/lib/types";

function tool(overrides: Partial<ToolItem>): ToolItem {
  return {
    id: "tool",
    type: "tool",
    name: "edit",
    args: {},
    output: "",
    status: "success",
    isError: false,
    details: null,
    detailsTruncated: false,
    argsTruncated: false,
    ...overrides,
  };
}

const gitPatch = [
  "@@ -1,3 +1,4 @@ fn main",
  " keep",
  "-old",
  "+new",
  "+extra",
  " tail",
  "@@ -20 +21 @@",
  "-last",
  "+final",
  "\\ No newline at end of file",
  "",
].join("\n");

describe("parsePatch", () => {
  it("numbers old and new lines across hunks", () => {
    const rows = parsePatch(gitPatch);
    expect(rows.map((row) => [row.kind, row.oldLine, row.newLine, row.text])).toEqual([
      ["hunk", null, null, "@@ -1,3 +1,4 @@ fn main"],
      ["context", 1, 1, "keep"],
      ["del", 2, null, "old"],
      ["add", null, 2, "new"],
      ["add", null, 3, "extra"],
      ["context", 3, 4, "tail"],
      ["hunk", null, null, "@@ -20 +21 @@"],
      ["del", 20, null, "last"],
      ["add", null, 21, "final"],
      ["note", null, null, "No newline at end of file"],
    ]);
  });

  it("skips file headers from Pi's unified patches and strips CR", () => {
    const rows = parsePatch("Index: a.ts\n===\n--- a.ts\n+++ a.ts\n@@ -1 +1 @@\r\n-a\r\n+b\r\n");
    expect(rows.map((row) => row.text)).toEqual(["@@ -1 +1 @@", "a", "b"]);
  });

  it("caps the number of rendered rows", () => {
    const patch = `@@ -0,0 +1,50 @@\n${Array.from({ length: 50 }, (_, i) => `+${i}`).join("\n")}`;
    expect(parsePatch(patch, 10)).toHaveLength(10);
  });
});

describe("toSplitRows", () => {
  it("pairs removed and added runs and mirrors context", () => {
    const split = toSplitRows(parsePatch(gitPatch));
    expect(
      split.map((row) =>
        row.kind === "pair" ? [row.left?.text ?? null, row.right?.text ?? null] : row.kind,
      ),
    ).toEqual([
      "hunk",
      ["keep", "keep"],
      ["old", "new"],
      [null, "extra"],
      ["tail", "tail"],
      "hunk",
      ["last", "final"],
      "note",
    ]);
  });
});

describe("chat attribution", () => {
  it("normalizes Pi tool paths relative to the project", () => {
    expect(relativeToProject("D:\\Work\\Repo\\src\\app.ts", "\\\\?\\D:\\Work\\Repo")).toEqual({
      path: "src/app.ts",
      external: false,
    });
    expect(relativeToProject("@./src//lib.ts", "D:\\Work\\Repo")).toEqual({
      path: "src/lib.ts",
      external: false,
    });
    expect(relativeToProject("d:/work/repo/README.md", "D:\\Work\\Repo").path).toBe("README.md");
    expect(relativeToProject("C:\\Other\\x.ts", "D:\\Work\\Repo")).toEqual({
      path: "C:/Other/x.ts",
      external: true,
    });
  });

  it("collects successful edit and write calls per file", () => {
    const messages: TranscriptItem[] = [
      tool({
        id: "1",
        args: { path: "src/app.ts", oldText: "a", newText: "b\nc" },
      }),
      tool({ id: "2", name: "write", args: { path: "./src/app.ts", content: "x\n" } }),
      tool({ id: "3", name: "write", args: { path: "new.md", content: "hello" } }),
      tool({ id: "4", status: "error", args: { path: "failed.ts", oldText: "a", newText: "b" } }),
      tool({ id: "5", name: "read", args: { path: "src/read.ts" } }),
    ];
    expect(chatFileChanges(messages, "D:\\Repo")).toEqual([
      { path: "new.md", external: false, toolIds: ["3"], added: 1, removed: 0 },
      { path: "src/app.ts", external: false, toolIds: ["1", "2"], added: 3, removed: 1 },
    ]);
  });

  it("prefers Pi's reported patch and falls back to edit arguments", () => {
    expect(
      toolPatch(
        tool({ details: { patch: "--- a.ts\n+++ a.ts\n@@ -2 +2 @@\n-x\n+y\n" }, args: {} }),
      ),
    ).toBe("@@ -2 +2 @@\n-x\n+y\n");
    expect(
      toolPatch(
        tool({ args: { edits: [{ oldText: "one\n", newText: "two" }, { newText: "three" }] } }),
      ),
    ).toBe("@@ edit 1 @@\n-one\n+two\n@@ edit 2 @@\n+three\n");
    expect(toolPatch(tool({ name: "write", args: { content: "a\nb\n" } }))).toBe(
      "@@ -0,0 +1,2 @@ write\n+a\n+b\n",
    );
  });

  it("bounds chat-derived patches", () => {
    const content = "x".repeat(MAX_CHAT_PATCH_CHARS + 10);
    const messages = [tool({ id: "big", name: "write", args: { path: "big.txt", content } })];
    const [change] = chatFileChanges(messages, "D:\\Repo");
    expect(chatFilePatch(messages, change)).toEqual({ patch: null, tooLarge: true });
  });

  it("changes the refresh signature only when a mutating tool finishes", () => {
    const running = [tool({ id: "a", status: "running", name: "bash" })];
    const read = [...running, tool({ id: "r", name: "read" })];
    const done = [tool({ id: "a", name: "bash" }), tool({ id: "r", name: "read" })];
    expect(completedToolSignature(running)).toBe(completedToolSignature(read));
    expect(completedToolSignature(done)).not.toBe(completedToolSignature(read));
  });
});

describe("highlightLine", () => {
  it("marks keywords, strings, numbers, and comments without changing text", () => {
    const tokens = highlightLine('const value = "x" + 42; // note', "c");
    expect(tokens.map((token) => token.text).join("")).toBe('const value = "x" + 42; // note');
    expect(tokens.filter((token) => token.kind).map((token) => [token.kind, token.text])).toEqual([
      ["keyword", "const"],
      ["string", '"x"'],
      ["number", "42"],
      ["comment", "// note"],
    ]);
  });

  it("chooses a light language by extension", () => {
    expect(languageFor("src/app.tsx")).toBe("c");
    expect(languageFor("scripts/run.py")).toBe("hash");
    expect(languageFor("Dockerfile")).toBe("hash");
    expect(languageFor("README.md")).toBe("plain");
    expect(highlightLine("# title", "plain")).toEqual([{ text: "# title", kind: null }]);
  });
});
