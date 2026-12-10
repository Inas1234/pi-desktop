import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MarkdownBody } from "@/components/markdown-body";
import { ToolCard } from "@/components/tool-card";
import { desktop } from "@/lib/bridge";
import type { ToolItem } from "@/lib/types";
import { appStore } from "@/stores/app-store";
import { filesStore } from "@/stores/files-store";

beforeEach(() => {
  const snapshot = appStore.getSnapshot();
  vi.spyOn(appStore, "getSnapshot").mockReturnValue({ ...snapshot, activeProjectId: "p1" });
  vi.spyOn(filesStore, "openFile").mockResolvedValue();
  vi.spyOn(desktop, "readProjectFile").mockResolvedValue({
    path: "src/a.ts",
    kind: "text",
    content: "",
    lineEnding: "lf",
    bom: false,
    bytes: 0,
    modifiedMs: 1,
    tooLarge: false,
  });
  vi.spyOn(desktop, "openChangedFile").mockResolvedValue();
});

afterEach(() => vi.restoreAllMocks());

describe("file paths in chat", () => {
  it("opens inline-code paths in the Files tab at their line", async () => {
    const user = userEvent.setup();
    render(<MarkdownBody>{"See `src/a.ts:3` and `obj.prop`."}</MarkdownBody>);
    expect(screen.queryByRole("button", { name: "obj.prop" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "src/a.ts:3" }));
    expect(filesStore.openFile).toHaveBeenCalledWith("p1", "src/a.ts", 3);
  });

  it("opens Markdown file links, and Ctrl+click opens the file externally", async () => {
    const user = userEvent.setup();
    render(<MarkdownBody>{"[the store](src/a.ts#L9)"}</MarkdownBody>);
    const link = screen.getByRole("link", { name: "the store" });
    await user.click(link);
    expect(filesStore.openFile).toHaveBeenCalledWith("p1", "src/a.ts", 9);

    await user.keyboard("{Control>}");
    await user.click(link);
    await user.keyboard("{/Control}");
    await vi.waitFor(() => expect(desktop.openChangedFile).toHaveBeenCalledWith("p1", "src/a.ts"));
  });

  it("opens the path of an edit tool card", async () => {
    const user = userEvent.setup();
    const tool: ToolItem = {
      id: "t1",
      type: "tool",
      name: "edit",
      args: { path: "src/a.ts" },
      output: "",
      status: "success",
      isError: false,
      details: null,
      detailsTruncated: false,
      argsTruncated: false,
    };
    render(<ToolCard tool={tool} />);
    await user.click(screen.getByRole("button", { name: "Open src/a.ts in Files" }));
    expect(filesStore.openFile).toHaveBeenCalledWith("p1", "src/a.ts", null);
  });
});
