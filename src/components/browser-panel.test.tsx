import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BrowserPanel } from "@/components/browser-panel";
import { desktop } from "@/lib/bridge";
import type { BrowserEvent } from "@/lib/types";
import { browserStore, resetBrowserStoreForTests } from "@/stores/browser-store";

class StubResizeObserver {
  observe() {}
  disconnect() {}
}

describe("BrowserPanel", () => {
  beforeEach(() => {
    resetBrowserStoreForTests();
    vi.stubGlobal("ResizeObserver", StubResizeObserver);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("navigates from the address bar and closes the pane", async () => {
    const command = vi
      .spyOn(desktop, "browserCommand")
      .mockResolvedValue({ tabs: [], activeTabId: null });
    browserStore.openPane();
    const user = userEvent.setup();
    render(<BrowserPanel />);

    expect(screen.getByText("Type an address or search above.")).toBeInTheDocument();
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ type: "set_bounds" }));

    await user.type(screen.getByRole("textbox", { name: "Address" }), "localhost:5173{Enter}");
    expect(command).toHaveBeenCalledWith({
      type: "navigate",
      url: "localhost:5173",
      tabId: null,
    });

    await user.click(screen.getByRole("button", { name: "Close browser" }));
    expect(command).toHaveBeenCalledWith({ type: "close_all" });
    expect(browserStore.getState().open).toBe(false);
  });

  it("shows when the agent is driving the browser", async () => {
    vi.spyOn(desktop, "browserCommand").mockResolvedValue({ tabs: [], activeTabId: null });
    let emit: ((event: BrowserEvent) => void) | undefined;
    vi.spyOn(desktop, "browserSubscribe").mockImplementation(async (handler) => {
      emit = handler;
      return { tabs: [], activeTabId: null };
    });
    await browserStore.connect();
    act(() =>
      emit?.({
        type: "agent",
        active: true,
        action: "navigate",
        detail: "https://example.com",
        client: null,
      }),
    );
    render(<BrowserPanel />);
    expect(screen.getByRole("status")).toHaveTextContent("Pi: navigate");
    expect(screen.getByRole("status")).toHaveTextContent("https://example.com");

    act(() =>
      emit?.({ type: "agent", active: false, action: "navigate", detail: null, client: null }),
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
