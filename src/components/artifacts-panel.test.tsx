import { fireEvent, render, screen } from "@testing-library/react";

import { ArtifactPreviewButtons } from "@/components/artifacts-host";
import { ArtifactFrame, ArtifactsPanel, PlanView } from "@/components/artifacts-panel";
import { collectArtifacts } from "@/lib/artifacts";
import type { MessageItem, ProjectRecord, ToolItem } from "@/lib/types";
import { createRuntime } from "@/stores/app-store";
import { artifactPanel } from "@/stores/artifact-panel";
import { dockStore, resetDockStoreForTests } from "@/stores/dock-store";

const project: ProjectRecord = {
  id: "p1",
  name: "demo",
  path: "C:/demo",
  trusted: false,
  activeSession: null,
  createdAt: "",
  lastOpenedAt: "",
};

function write(id: string, content: string): ToolItem {
  return {
    id,
    type: "tool",
    name: "write",
    args: { path: "README.md", content },
    output: "",
    status: "success",
    isError: false,
    details: null,
    detailsTruncated: false,
    argsTruncated: false,
  };
}

beforeEach(() => {
  artifactPanel.reset();
  resetDockStoreForTests();
});

describe("ArtifactFrame", () => {
  it("is sandboxed to scripts only with an opaque origin", () => {
    render(<ArtifactFrame src="http://pi-artifact.localhost/abc" title="Page preview" />);
    const frame = screen.getByTitle("Page preview");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(frame).not.toHaveAttribute("srcdoc");
  });
});

describe("ArtifactsPanel", () => {
  it("renders Markdown artifacts and switches versions", async () => {
    const runtime = {
      ...createRuntime(),
      messages: [write("a", "# First"), write("b", "# Second")],
    };
    const artifacts = collectArtifacts(runtime.messages);
    artifactPanel.show();
    const { rerender } = render(
      <ArtifactsPanel project={project} runtime={runtime} artifacts={artifacts} />,
    );
    expect(
      await screen.findByRole("heading", { name: "Second" }, { timeout: 10_000 }),
    ).toBeInTheDocument();
    expect(screen.getByText("v2/2")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Previous version" }));
    expect(artifactPanel.getState().selectedVersionId).toBe("a#0");
    rerender(<ArtifactsPanel project={project} runtime={runtime} artifacts={artifacts} />);
    expect(
      await screen.findByRole("heading", { name: "First" }, { timeout: 10_000 }),
    ).toBeInTheDocument();
    expect(screen.getByText("v1/2")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show source" }));
    expect(screen.getByText("# First")).toBeInTheDocument();
  }, 20_000);

  it("explains the empty state and switches between previews and the plan", () => {
    artifactPanel.show();
    render(<ArtifactsPanel project={project} runtime={createRuntime()} artifacts={[]} />);
    expect(screen.getByText("No previews yet.")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Previews" })).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(screen.getByRole("tab", { name: "Previews" }), { key: "ArrowRight" });
    expect(artifactPanel.getState().tab).toBe("plan");
  });
});

describe("PlanView", () => {
  it("renders a checklist with accessible statuses", () => {
    render(
      <PlanView
        projectId="p1"
        plan={{
          toolId: "t",
          toolName: "todo_write",
          updating: true,
          items: [
            { text: "Inspect", status: "completed" },
            { text: "Implement", status: "in_progress" },
            { text: "Verify", status: "pending" },
          ],
        }}
      />,
    );
    expect(screen.getByText("1/3 completed")).toBeInTheDocument();
    expect(screen.getByText("updating")).toBeInTheDocument();
    const items = screen.getAllByRole("listitem");
    expect(items.map((item) => item.dataset.status)).toEqual([
      "completed",
      "in_progress",
      "pending",
    ]);
    expect(items[1]).toHaveTextContent("Implement, in progress");
  });
});

describe("ArtifactPreviewButtons", () => {
  it("opens the panel at the detected artifact", () => {
    const message: MessageItem = {
      id: "m1",
      type: "message",
      role: "assistant",
      text: "```mermaid\ngraph TD\nA-->B\n```",
      reasoning: "",
      complete: true,
    };
    render(<ArtifactPreviewButtons item={message} />);
    fireEvent.click(screen.getByRole("button", { name: /Open preview of Mermaid graph/ }));
    expect(artifactPanel.getState()).toMatchObject({
      tab: "artifacts",
      selectedVersionId: "m1#0",
    });
    expect(dockStore.getState()).toMatchObject({ open: true, tab: "artifacts" });
  });

  it("renders nothing while a message is streaming", () => {
    const { container } = render(
      <ArtifactPreviewButtons
        item={{
          id: "m2",
          type: "message",
          role: "assistant",
          text: "```html\n<p>partial page here</p>\n```",
          reasoning: "",
          complete: false,
        }}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
