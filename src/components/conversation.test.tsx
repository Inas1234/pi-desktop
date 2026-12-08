import { fireEvent, render, screen } from "@testing-library/react";

import { Conversation } from "@/components/conversation";
import type { ProjectRecord, ProjectRuntime, TranscriptItem } from "@/lib/types";
import { createRuntime } from "@/stores/app-store";

const project: ProjectRecord = {
  id: "alpha",
  name: "Alpha",
  path: "D:\\Work\\Alpha",
  trusted: true,
  activeSession: "D:\\sessions\\alpha.jsonl",
  createdAt: "2026-07-18T10:00:00Z",
  lastOpenedAt: "2026-07-18T12:00:00Z",
};

function notice(id: string): TranscriptItem {
  return { id, type: "notice", tone: "info", text: `Notice ${id}` };
}

function runtimeWith(messages: TranscriptItem[]): ProjectRuntime {
  const runtime = createRuntime();
  runtime.messages = messages;
  return runtime;
}

/** jsdom has no layout, so the scroll geometry is supplied by the test. */
function scrollerWith(container: HTMLElement, geometry: { height: number; viewport: number }) {
  const scroll = container.querySelector<HTMLElement>(".conversation-scroll");
  if (!scroll) throw new Error("missing transcript scroller");
  let scrollHeight = geometry.height;
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, get: () => scrollHeight },
    clientHeight: { configurable: true, value: geometry.viewport },
    scrollTop: { configurable: true, value: geometry.height - geometry.viewport, writable: true },
  });
  return {
    scroll,
    scrollTo(top: number) {
      scroll.scrollTop = top;
      fireEvent.scroll(scroll);
    },
    grow(height: number) {
      scrollHeight = height;
      fireEvent.scroll(scroll);
    },
  };
}

describe("Conversation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("anchors the jump-to-latest control outside the scrolling transcript", () => {
    const { container } = render(
      <Conversation project={project} runtime={runtimeWith([notice("1")])} showReasoning={true} />,
    );
    const { scroll, scrollTo } = scrollerWith(container, { height: 1_000, viewport: 200 });

    scrollTo(800);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();

    scrollTo(100);
    const jump = screen.getByRole("button", { name: "Jump to latest" });
    expect(jump.parentElement).toHaveClass("conversation-region");
    expect(scroll).not.toContainElement(jump);
  });

  it("stays pinned while the transcript grows underneath the reader", () => {
    const { container } = render(
      <Conversation project={project} runtime={runtimeWith([notice("1")])} showReasoning={true} />,
    );
    const { scrollTo, grow } = scrollerWith(container, { height: 1_000, viewport: 200 });

    scrollTo(800);
    grow(1_400);

    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("releases the pin on a small upward scroll and restores it at the tail", () => {
    const { container } = render(
      <Conversation project={project} runtime={runtimeWith([notice("1")])} showReasoning={true} />,
    );
    const { scroll, scrollTo } = scrollerWith(container, { height: 1_000, viewport: 200 });

    scrollTo(800);
    scrollTo(790);
    const jump = screen.getByRole("button", { name: "Jump to latest" });

    fireEvent.click(jump);

    expect(scroll.scrollTop).toBe(1_000);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("shows a labelled skeleton instead of a blank pane while a session opens", () => {
    const runtime = runtimeWith([]);
    runtime.sessionSwitchingTo = "D:\\sessions\\beta.jsonl";

    const { container } = render(
      <Conversation project={project} runtime={runtime} showReasoning={true} />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("Opening session");
    expect(container.querySelectorAll(".skeleton-line").length).toBeGreaterThan(0);
    expect(container.querySelector(".conversation-empty")).toBeNull();
  });

  it("animates only rows appended to a live transcript", () => {
    // Give the virtualizer a viewport; jsdom reports every element as 0 x 0.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
    const first = [notice("1"), notice("2")];
    const { container, rerender } = render(
      <Conversation project={project} runtime={runtimeWith(first)} showReasoning={true} />,
    );
    expect(container.querySelectorAll(".conversation-row").length).toBeGreaterThan(0);
    expect(container.querySelector('.conversation-row[data-enter="true"]')).toBeNull();

    rerender(
      <Conversation
        project={project}
        runtime={runtimeWith([...first, notice("3")])}
        showReasoning={true}
      />,
    );
    const entering = container.querySelectorAll('.conversation-row[data-enter="true"]');
    expect(entering).toHaveLength(1);
    expect(entering[0]).toHaveTextContent("Notice 3");

    rerender(
      <Conversation
        project={project}
        runtime={runtimeWith([notice("0"), ...first, notice("3")])}
        showReasoning={true}
      />,
    );
    expect(container.querySelector('.conversation-row[data-enter="true"]')).toBeNull();
  });
});
