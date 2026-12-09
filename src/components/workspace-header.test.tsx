import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WorkspaceHeader } from "@/components/workspace-header";
import { appStore, createRuntime } from "@/stores/app-store";
import { dockStore, resetDockStoreForTests } from "@/stores/dock-store";

describe("WorkspaceHeader", () => {
  beforeEach(() => resetDockStoreForTests());
  afterEach(() => vi.restoreAllMocks());

  it("opens the Pi package manager from the main workspace", async () => {
    const runtime = createRuntime();
    runtime.connection = "connected";
    const openPackages = vi.spyOn(appStore, "setPackagesOpen").mockImplementation(() => undefined);
    const user = userEvent.setup();
    render(<WorkspaceHeader runtime={runtime} />);

    await user.click(screen.getByRole("button", { name: "Open Pi package manager" }));

    expect(openPackages).toHaveBeenCalledWith(true);
  });

  it("opens the dock on a tab, marks it as held, and closes it from the same button", async () => {
    const user = userEvent.setup();
    render(<WorkspaceHeader runtime={createRuntime()} />);

    await user.click(screen.getByRole("button", { name: "Show changes" }));
    expect(dockStore.getState()).toMatchObject({ open: true, tab: "changes" });
    expect(screen.getByRole("button", { name: "Hide changes" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await user.click(screen.getByRole("button", { name: "Show browser" }));
    expect(dockStore.getState()).toMatchObject({ open: true, tab: "browser" });
    expect(screen.getByRole("button", { name: "Show changes" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    await user.click(screen.getByRole("button", { name: "Show artifacts" }));
    expect(dockStore.getState().tab).toBe("artifacts");
    await user.click(screen.getByRole("button", { name: "Hide artifacts" }));
    expect(dockStore.getState().open).toBe(false);
  });
});
