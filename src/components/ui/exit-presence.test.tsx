import { fireEvent, render, screen } from "@testing-library/react";

import { ExitPresence } from "@/components/ui/exit-presence";

/**
 * jsdom's style object advertises only the prefixed animation properties, so React
 * subscribes to the prefixed event there. Fire both; the handler is idempotent.
 */
function endAnimation(element: HTMLElement) {
  fireEvent.animationEnd(element);
  fireEvent(element, new Event("webkitAnimationEnd", { bubbles: true }));
}

function Panel({ open }: { open: boolean }) {
  return (
    <ExitPresence open={open}>
      <div data-testid="panel" data-state={open ? "open" : "closed"}>
        <span data-testid="inner">content</span>
      </div>
    </ExitPresence>
  );
}

describe("ExitPresence", () => {
  it("renders nothing until first opened", () => {
    render(<Panel open={false} />);
    expect(screen.queryByTestId("panel")).toBeNull();
  });

  it("keeps a closing subtree mounted until its exit animation ends", () => {
    const { rerender } = render(<Panel open={true} />);
    rerender(<Panel open={false} />);

    const panel = screen.getByTestId("panel");
    expect(panel).toHaveAttribute("data-state", "closed");

    // Animations inside the closing subtree are not the exit animation.
    endAnimation(screen.getByTestId("inner"));
    expect(screen.getByTestId("panel")).toBeInTheDocument();

    endAnimation(panel);
    expect(screen.queryByTestId("panel")).toBeNull();
  });

  it("stays mounted when reopened before the exit animation ends", () => {
    const { rerender } = render(<Panel open={true} />);
    rerender(<Panel open={false} />);
    rerender(<Panel open={true} />);

    endAnimation(screen.getByTestId("panel"));
    expect(screen.getByTestId("panel")).toHaveAttribute("data-state", "open");
  });
});
