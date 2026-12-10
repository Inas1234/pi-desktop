import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { domAnimation, LazyMotion } from "motion/react";

import { MessageItem } from "@/components/message-item";
import { appStore } from "@/stores/app-store";
import { filesStore } from "@/stores/files-store";

describe("MessageItem", () => {
  it("renders completed Markdown without executing raw HTML", async () => {
    const { container } = render(
      <LazyMotion features={domAnimation}>
        <MessageItem
          showReasoning
          message={{
            id: "assistant",
            type: "message",
            role: "assistant",
            text: "**Safe**\n\n<script>alert('unsafe')</script>",
            reasoning: "",
            complete: true,
          }}
        />
      </LazyMotion>,
    );

    expect(await screen.findByText("Safe", {}, { timeout: 5_000 })).toBeVisible();
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).not.toContain("unsafe");
  });

  it("keeps streaming content as pre-wrapped plain text", () => {
    render(
      <LazyMotion features={domAnimation}>
        <MessageItem
          showReasoning
          message={{
            id: "assistant",
            type: "message",
            role: "assistant",
            text: "**not parsed yet**",
            reasoning: "",
            complete: false,
          }}
        />
      </LazyMotion>,
    );
    expect(screen.getByText("**not parsed yet**")).toHaveClass("streaming-text");
  });

  it("shows a failed turn's error as plain text with its recovery hint", () => {
    const { container } = render(
      <LazyMotion features={domAnimation}>
        <MessageItem
          showReasoning
          message={{
            id: "assistant",
            type: "message",
            role: "assistant",
            text: "",
            reasoning: "",
            complete: true,
            error: "OAuth refresh failed <b>for</b> openai-codex",
            errorHint: "Run /login to sign in to this provider again, then retry.",
          }}
        />
      </LazyMotion>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("the turn failed");
    expect(screen.getByText("OAuth refresh failed <b>for</b> openai-codex")).toBeInTheDocument();
    expect(screen.getByText(/Run \/login/)).toBeInTheDocument();
    expect(container.querySelector("b")).toBeNull();
    expect(container.querySelector(".message-body")).toBeNull();
  });

  it("shows a user message's attachments as chips that open project files", async () => {
    const user = userEvent.setup();
    const snapshot = appStore.getSnapshot();
    vi.spyOn(appStore, "getSnapshot").mockReturnValue({
      ...snapshot,
      activeProjectId: "p1",
      projects: [
        {
          id: "p1",
          name: "Repo",
          path: "D:\\repo",
          trusted: true,
          activeSession: null,
          createdAt: "2026-01-01T00:00:00Z",
          lastOpenedAt: "2026-01-01T00:00:00Z",
        },
      ],
    });
    const open = vi.spyOn(filesStore, "openFile").mockResolvedValue();
    render(
      <LazyMotion features={domAnimation}>
        <MessageItem
          showReasoning
          message={{
            id: "user",
            type: "message",
            role: "user",
            text: "summarise",
            reasoning: "",
            complete: true,
            attachments: [{ name: "D:\\repo\\docs\\spec.md" }, { name: "C:\\Temp\\shot.png" }],
          }}
        />
      </LazyMotion>,
    );
    await user.click(screen.getByRole("button", { name: "Open spec.md" }));
    expect(open).toHaveBeenCalledWith("p1", "D:\\repo\\docs\\spec.md", null);
    expect(screen.getByText("shot.png")).toHaveAttribute("title", "C:\\Temp\\shot.png");
    expect(screen.queryByRole("button", { name: "Open shot.png" })).not.toBeInTheDocument();
    vi.restoreAllMocks();
  });
});
