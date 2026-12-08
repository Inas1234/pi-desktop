import { render, screen } from "@testing-library/react";
import { domAnimation, LazyMotion } from "motion/react";

import { MessageItem } from "@/components/message-item";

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
});
