import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { MarkdownBody } from "@/components/markdown-body";
import { appStore } from "@/stores/app-store";
import { terminalStore } from "@/stores/terminal-store";

vi.mock("@/lib/bridge", () => ({ desktop: {} }));

describe("Run in terminal", () => {
  it("is offered only on runnable code blocks and hands the code to the terminal", async () => {
    const run = vi.spyOn(terminalStore, "runSnippet").mockResolvedValue(undefined);
    vi.spyOn(appStore, "getSnapshot").mockReturnValue({
      ...appStore.getSnapshot(),
      activeProjectId: "project",
    });
    render(<MarkdownBody>{"```bash\nls -la\n```\n\n```json\n{}\n```"}</MarkdownBody>);

    const buttons = screen.getAllByRole("button", { name: "Run in terminal" });
    expect(buttons).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Copy code" })).toHaveLength(2);

    await userEvent.click(buttons[0]);
    expect(run).toHaveBeenCalledWith("project", "bash", "ls -la");
  });
});
