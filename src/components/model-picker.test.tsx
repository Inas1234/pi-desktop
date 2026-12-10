import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ModelPicker } from "@/components/model-picker";
import { ProviderIcon } from "@/components/provider-icon";
import { compactTokens, formatCost, modelDetails } from "@/lib/models";
import type { PiModel } from "@/lib/types";
import { accountsStore, PI_DEFAULT_ACCOUNT_ID } from "@/stores/accounts-store";
import { appStore } from "@/stores/app-store";

const opus: PiModel = {
  id: "claude-opus",
  name: "Claude Opus",
  provider: "anthropic",
  contextWindow: 200000,
  reasoning: true,
  input: ["text", "image"],
  maxTokens: 64000,
  cost: { input: 5, output: 25 },
};
const codex: PiModel = {
  id: "gpt-codex",
  name: "GPT Codex",
  provider: "openai",
  contextWindow: 400000,
  reasoning: true,
};
const mini: PiModel = {
  id: "small-model",
  name: "Small",
  provider: "deepseek",
  reasoning: false,
  // Pi's optional fields are not guaranteed to be well formed.
  input: "text",
  cost: "free",
  maxTokens: -1,
};

/** Renders the open menu and waits for it to settle on the search box. */
async function renderPicker(onOpenChange = vi.fn()) {
  render(
    <DropdownMenu.Root open>
      <DropdownMenu.Trigger>Model</DropdownMenu.Trigger>
      <ModelPicker
        projectId="project"
        models={[opus, codex, mini]}
        selected={opus}
        thinking="medium"
        onOpenChange={onOpenChange}
      />
    </DropdownMenu.Root>,
  );
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Search models" })).toHaveFocus());
  return onOpenChange;
}

describe("ModelPicker", () => {
  beforeEach(() => {
    accountsStore._replaceForTest({
      data: {
        accounts: [
          {
            id: PI_DEFAULT_ACCOUNT_ID,
            label: "Pi default",
            provider: null,
            providerName: null,
            kind: "pi_default",
            status: "ready",
            statusDetail: null,
            lastModel: null,
            loginCommand: null,
          },
        ],
        defaultAccountId: PI_DEFAULT_ACCOUNT_ID,
        projectAccounts: {},
        loginProviders: [],
        keyProviders: [],
      },
      loading: false,
      switching: {},
      signingIn: {},
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("groups models by provider with capability hints and marks the current one", async () => {
    await renderPicker();

    expect(screen.getByText("Anthropic")).toBeInTheDocument();
    expect(screen.getByText("OpenAI")).toBeInTheDocument();
    const current = screen.getByRole("menuitem", { name: /Claude Opus/ });
    expect(current).toHaveAttribute("data-active", "true");
    expect(current).toHaveAccessibleName(
      "Claude Opus, thinking, image input, 200k context, current model",
    );
    expect(within(current).getByText("200k")).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Small/ })).toHaveAccessibleName("Small");
  });

  it("selects a model and sets thinking from the model's submenu", async () => {
    const order: string[] = [];
    const setModel = vi.spyOn(appStore, "setModel").mockImplementation(async () => {
      order.push("model");
    });
    const setThinking = vi.spyOn(appStore, "setThinking").mockImplementation(async () => {
      order.push("thinking");
    });
    const user = userEvent.setup();
    await renderPicker();

    screen.getByRole("menuitem", { name: /GPT Codex/ }).focus();
    await user.keyboard("{ArrowRight}");
    const submenu = await screen.findByRole("menu", { name: /^GPT Codex/ });
    expect(within(submenu).getByText("gpt-codex")).toBeInTheDocument();
    expect(within(submenu).getByText("400,000 tokens")).toBeInTheDocument();
    await user.click(within(submenu).getByRole("menuitemradio", { name: "High" }));

    await waitFor(() => expect(setThinking).toHaveBeenCalledWith("project", "high"));
    expect(setModel).toHaveBeenCalledWith("project", "openai", "gpt-codex");
    expect(order).toEqual(["model", "thinking"]);
  });

  it("only changes thinking when the submenu belongs to the current model", async () => {
    const setModel = vi.spyOn(appStore, "setModel").mockResolvedValue(undefined);
    const setThinking = vi.spyOn(appStore, "setThinking").mockResolvedValue(undefined);
    const user = userEvent.setup();
    await renderPicker();

    screen.getByRole("menuitem", { name: /Claude Opus/ }).focus();
    await user.keyboard("{ArrowRight}");
    const submenu = await screen.findByRole("menu", { name: /^Claude Opus/ });
    expect(within(submenu).getByRole("menuitemradio", { name: "Medium" })).toBeChecked();
    expect(within(submenu).getByText("$5 in, $25 out")).toBeInTheDocument();
    await user.click(within(submenu).getByRole("menuitemradio", { name: "Extra high" }));

    await waitFor(() => expect(setThinking).toHaveBeenCalledWith("project", "xhigh"));
    expect(setModel).not.toHaveBeenCalled();
  });

  it("offers details but no thinking levels for a model that cannot reason", async () => {
    const user = userEvent.setup();
    await renderPicker();

    screen.getByRole("menuitem", { name: /Small/ }).focus();
    await user.keyboard("{ArrowRight}");
    const submenu = await screen.findByRole("menu", { name: "Small" });

    expect(within(submenu).queryByRole("menuitemradio")).not.toBeInTheDocument();
    expect(within(submenu).getByText("small-model")).toBeInTheDocument();
    expect(within(submenu).queryByText("Max output")).not.toBeInTheDocument();
    expect(within(submenu).queryByText("Cost per 1M")).not.toBeInTheDocument();
  });

  it("picks a model on click and with Enter, then closes", async () => {
    const setModel = vi.spyOn(appStore, "setModel").mockResolvedValue(undefined);
    const user = userEvent.setup();
    const onOpenChange = await renderPicker();

    await user.click(screen.getByRole("menuitem", { name: /GPT Codex/ }));
    expect(setModel).toHaveBeenCalledWith("project", "openai", "gpt-codex");
    expect(onOpenChange).toHaveBeenCalledWith(false);

    screen.getByRole("menuitem", { name: /Small/ }).focus();
    await user.keyboard("{Enter}");
    expect(setModel).toHaveBeenLastCalledWith("project", "deepseek", "small-model");
  });

  it("filters from the search box without triggering menu typeahead", async () => {
    const setModel = vi.spyOn(appStore, "setModel").mockResolvedValue(undefined);
    const user = userEvent.setup();
    await renderPicker();

    const search = screen.getByRole("textbox", { name: "Search models" });
    await user.click(search);
    await user.keyboard("codex");
    expect(search).toHaveFocus();
    expect(screen.queryByRole("menuitem", { name: /Claude Opus/ })).not.toBeInTheDocument();

    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: /GPT Codex/ })).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(search).toHaveFocus();

    await user.keyboard("{Enter}");
    expect(setModel).toHaveBeenCalledWith("project", "openai", "gpt-codex");
  });

  it("explains an empty search", async () => {
    const user = userEvent.setup();
    await renderPicker();

    await user.click(screen.getByRole("textbox", { name: "Search models" }));
    await user.keyboard("nothing-like-this");

    expect(screen.getByText("No models match “nothing-like-this”.")).toBeInTheDocument();
  });
});

describe("model helpers", () => {
  it("reads optional model fields defensively", () => {
    expect(modelDetails(mini)).toEqual({
      contextWindow: null,
      maxTokens: null,
      input: [],
      costInput: null,
      costOutput: null,
    });
    expect(modelDetails(opus)).toMatchObject({ maxTokens: 64000, costInput: 5, costOutput: 25 });
  });

  it("formats context sizes and prices", () => {
    expect(compactTokens(200000)).toBe("200k");
    expect(compactTokens(1048576)).toBe("1M");
    expect(compactTokens(1500000)).toBe("1.5M");
    expect(formatCost(0.25)).toBe("$0.25");
    expect(formatCost(0)).toBe("Free");
  });

  it("draws a mark for known providers and a monogram for the rest", () => {
    const { container } = render(
      <>
        <ProviderIcon provider="anthropic" />
        <ProviderIcon provider="some-new-provider" />
      </>,
    );
    const [known, unknown] = container.querySelectorAll("svg");
    expect(known).toHaveAttribute("data-provider-mark", "anthropic");
    expect(unknown).toHaveAttribute("data-provider-mark", "monogram");
    expect(unknown).toHaveTextContent("S");
  });
});
