import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { KeyboardEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BrowserPanel } from "@/components/browser-panel";
import { desktop } from "@/lib/bridge";
import type { BrowserEvent } from "@/lib/types";
import { browserStore, resetBrowserStoreForTests } from "@/stores/browser-store";
import { dockStore, resetDockStoreForTests } from "@/stores/dock-store";

class StubResizeObserver {
  observe() {}
  disconnect() {}
}

describe("BrowserPanel", () => {
  beforeEach(() => {
    resetDockStoreForTests();
    resetBrowserStoreForTests();
    vi.stubGlobal("ResizeObserver", StubResizeObserver);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("navigates from the address bar and hides the page when it leaves the screen", async () => {
    const command = vi
      .spyOn(desktop, "browserCommand")
      .mockResolvedValue({ tabs: [], activeTabId: null });
    dockStore.show("browser");
    const user = userEvent.setup();
    const { container, unmount } = render(<BrowserPanel />);
    // jsdom has no layout; give the page area a rectangle so the webview counts as shown.
    const viewport = container.querySelector(".browser-viewport") as HTMLElement;
    viewport.getBoundingClientRect = () => new DOMRect(600, 72, 520, 700);
    act(() => void window.dispatchEvent(new Event("resize")));

    expect(screen.getByText("Type an address or search above.")).toBeInTheDocument();
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ type: "set_bounds" }));

    await user.type(screen.getByRole("textbox", { name: "Address" }), "localhost:5173{Enter}");
    expect(command).toHaveBeenCalledWith({
      type: "navigate",
      url: "localhost:5173",
      tabId: null,
    });

    unmount();
    expect(command).toHaveBeenLastCalledWith({
      type: "set_bounds",
      bounds: { x: 600, y: 72, width: 520, height: 700 },
      visible: false,
    });
  });

  it("reverts a half-typed address on Escape before the dock sees the key", async () => {
    vi.spyOn(desktop, "browserCommand").mockResolvedValue({ tabs: [], activeTabId: null });
    const user = userEvent.setup();
    const onKeyDown = vi.fn((event: KeyboardEvent) => event.defaultPrevented);
    render(
      // biome-ignore lint/a11y/noStaticElementInteractions: stands in for the dock's key handler
      <div onKeyDown={onKeyDown}>
        <BrowserPanel />
      </div>,
    );
    const address = screen.getByRole("textbox", { name: "Address" });

    await user.type(address, "exam{Escape}");
    expect(address).toHaveValue("");
    expect(onKeyDown).toHaveLastReturnedWith(true);

    await user.keyboard("{Escape}");
    expect(onKeyDown).toHaveLastReturnedWith(false);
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
