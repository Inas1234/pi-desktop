import {
  classifyFence,
  collectArtifacts,
  detectMessageArtifacts,
  detectToolArtifacts,
  latestPlan,
  MAX_ARTIFACTS,
  MAX_BLOCKS_PER_MESSAGE,
  MAX_PLAN_ITEMS,
  MAX_VERSIONS,
  parseFences,
  planFromTool,
} from "@/lib/artifacts";
import type { MessageItem, ToolItem } from "@/lib/types";

function message(text: string, overrides: Partial<MessageItem> = {}): MessageItem {
  return {
    id: overrides.id ?? `m-${Math.random()}`,
    type: "message",
    role: "assistant",
    text,
    reasoning: "",
    complete: true,
    ...overrides,
  };
}

function tool(name: string, args: unknown, overrides: Partial<ToolItem> = {}): ToolItem {
  return {
    id: overrides.id ?? `t-${Math.random()}`,
    type: "tool",
    name,
    args,
    output: "",
    status: "success",
    isError: false,
    details: null,
    detailsTruncated: false,
    argsTruncated: false,
    ...overrides,
  };
}

const page = "<!doctype html><html><head><title>Landing</title></head><body>Hi</body></html>";

describe("fence parsing", () => {
  it("handles backtick and tilde fences with matching lengths", () => {
    const fences = parseFences(
      ["```html", "<p>a</p>", "```", "~~~~mermaid", "graph TD", "```", "A-->B", "~~~~"].join("\n"),
    );
    expect(fences).toEqual([
      { info: "html", body: "<p>a</p>" },
      { info: "mermaid", body: "graph TD\n```\nA-->B" },
    ]);
  });

  it("ignores unterminated fences", () => {
    expect(parseFences("```html\n<p>never closed</p>")).toEqual([]);
  });

  it("classifies previewable languages only", () => {
    expect(classifyFence("html", page)).toBe("html");
    expect(classifyFence("xml", '<svg viewBox="0 0 1 1"></svg>')).toBe("svg");
    expect(classifyFence("html", "<svg></svg>")).toBe("svg");
    expect(classifyFence("svg", "not svg")).toBeNull();
    expect(classifyFence("mermaid", "graph TD; A-->B")).toBe("mermaid");
    expect(classifyFence("md", "# Notes")).toBe("markdown");
    expect(classifyFence("ts", "const a = 1")).toBeNull();
    expect(classifyFence("html", "   ")).toBeNull();
  });
});

describe("message detection", () => {
  it("never parses streaming or user messages", () => {
    const text = `\`\`\`html\n${page}\n\`\`\``;
    expect(detectMessageArtifacts(message(text, { complete: false }))).toEqual([]);
    expect(detectMessageArtifacts(message(text, { role: "user" }))).toEqual([]);
  });

  it("finds titled HTML, SVG, Mermaid and Markdown blocks", () => {
    const item = message(
      [
        "Here you go:",
        "```html",
        page,
        "```",
        "```svg",
        "<svg><title>Logo</title></svg>",
        "```",
        "```mermaid",
        "sequenceDiagram",
        "  A->>B: hi",
        "```",
        "```markdown",
        "# Release notes",
        "```",
      ].join("\n"),
      { id: "a1" },
    );
    const found = detectMessageArtifacts(item);
    expect(found.map((entry) => [entry.kind, entry.title])).toEqual([
      ["html", "Landing"],
      ["svg", "Logo"],
      ["mermaid", "Mermaid sequenceDiagram"],
      ["markdown", "Release notes"],
    ]);
    expect(found[0].key).toBe("html:title:landing");
    expect(found[2].key).toBe("mermaid:a1:2");
    expect(detectMessageArtifacts(item)).toBe(found);
  });

  it("uses an explicit file name from the info string", () => {
    const [found] = detectMessageArtifacts(
      message("```html site/index.html\n<p>hello world, a page</p>\n```"),
    );
    expect(found.key).toBe("file:site/index.html");
    expect(found.title).toBe("site/index.html");
  });

  it("caps blocks per message", () => {
    const block = "```md\n# Doc\n```\n";
    const found = detectMessageArtifacts(message(block.repeat(MAX_BLOCKS_PER_MESSAGE + 5)));
    expect(found).toHaveLength(MAX_BLOCKS_PER_MESSAGE);
  });
});

describe("tool detection", () => {
  it("takes inline content from completed write calls", () => {
    const [found] = detectToolArtifacts(
      tool("write", { path: "docs\\Page.html", content: page }, { id: "w1" }),
    );
    expect(found).toMatchObject({
      kind: "html",
      key: "file:docs/page.html",
      title: "Page.html",
      content: page,
      path: "docs\\Page.html",
    });
  });

  it("reads truncated writes and edits from disk instead", () => {
    const truncated = detectToolArtifacts(
      tool("write", { path: "a.svg", content: "<svg…" }, { argsTruncated: true }),
    );
    expect(truncated[0].content).toBeNull();
    const edited = detectToolArtifacts(
      tool("edit", { path: "flow.mmd", oldText: "a", newText: "b" }),
    );
    expect(edited[0]).toMatchObject({ kind: "mermaid", content: null, path: "flow.mmd" });
  });

  it("ignores running, failed, read-only and non-previewable tools", () => {
    expect(detectToolArtifacts(tool("write", { path: "a.html" }, { status: "running" }))).toEqual(
      [],
    );
    expect(detectToolArtifacts(tool("write", { path: "a.html" }, { status: "error" }))).toEqual([]);
    expect(detectToolArtifacts(tool("read", { path: "a.html" }))).toEqual([]);
    expect(detectToolArtifacts(tool("write", { path: "a.ts", content: "x" }))).toEqual([]);
  });
});

describe("artifact collection", () => {
  it("groups repeated writes of one file into versions", () => {
    const items = [
      tool("write", { path: "index.html", content: "<p>v1 content</p>" }, { id: "1" }),
      message("```html\n<title>Other</title><p>x</p>\n```", { id: "2" }),
      tool("edit", { path: "./index.html" }, { id: "3" }),
    ];
    const artifacts = collectArtifacts(items);
    expect(artifacts.map((artifact) => artifact.key)).toEqual([
      "file:index.html",
      "html:title:other",
    ]);
    expect(artifacts[0].versions.map((version) => version.sourceId)).toEqual(["1", "3"]);
    expect(collectArtifacts(items)).toBe(artifacts);
  });

  it("bounds artifacts and versions", () => {
    const many = Array.from({ length: MAX_ARTIFACTS + 10 }, (_, index) =>
      tool("write", { path: `p${index}.md`, content: "# x" }),
    );
    const artifacts = collectArtifacts(many);
    expect(artifacts).toHaveLength(MAX_ARTIFACTS);
    expect(artifacts[0].key).toBe(`file:p${MAX_ARTIFACTS + 9}.md`);

    const versions = Array.from({ length: MAX_VERSIONS + 5 }, (_, index) =>
      tool("write", { path: "same.md", content: `# v${index}` }, { id: `v${index}` }),
    );
    const [artifact] = collectArtifacts(versions);
    expect(artifact.versions).toHaveLength(MAX_VERSIONS);
    expect(artifact.versions.at(-1)?.sourceId).toBe(`v${MAX_VERSIONS + 4}`);
  });
});

describe("plans", () => {
  it("reads todo_write lists", () => {
    const plan = planFromTool(
      tool(
        "todo_write",
        {
          todos: [
            { content: "Read code", status: "completed" },
            { content: "Write fix", status: "in_progress" },
            { content: "Test", status: "pending" },
          ],
        },
        { status: "running" },
      ),
    );
    expect(plan?.updating).toBe(true);
    expect(plan?.items.map((item) => item.status)).toEqual(["completed", "in_progress", "pending"]);
  });

  it("prefers result details and tolerates other conventions", () => {
    const fromDetails = planFromTool(
      tool(
        "todo",
        { action: "toggle", id: 1 },
        { details: { todos: [{ id: 1, text: "Ship", done: true }] } },
      ),
    );
    expect(fromDetails?.items).toEqual([{ text: "Ship", status: "completed" }]);
    const codex = planFromTool(
      tool("update_plan", { plan: [{ step: "Investigate", status: "in-progress" }] }),
    );
    expect(codex?.items).toEqual([{ text: "Investigate", status: "in_progress" }]);
    expect(planFromTool(tool("bash", { todos: [] }))).toBeNull();
  });

  it("bounds plan items and returns the latest plan", () => {
    const big = tool("todo_write", {
      todos: Array.from({ length: MAX_PLAN_ITEMS + 20 }, (_, index) => ({
        content: `step ${index}`,
        status: "pending",
      })),
    });
    expect(planFromTool(big)?.items).toHaveLength(MAX_PLAN_ITEMS);
    const latest = tool("todo_write", { todos: [{ content: "only", status: "pending" }] });
    expect(latestPlan([big, message("done"), latest])?.toolId).toBe(latest.id);
  });
});
