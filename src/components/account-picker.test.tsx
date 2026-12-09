import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AccountModelLabel, AccountSwitcher } from "@/components/account-picker";
import type { AccountView } from "@/lib/types";
import { accountsStore, PI_DEFAULT_ACCOUNT_ID } from "@/stores/accounts-store";
import { appStore, createRuntime } from "@/stores/app-store";

const accounts: AccountView[] = [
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
  {
    id: "max",
    label: "Personal Max",
    provider: "anthropic",
    providerName: "Anthropic (Claude Pro/Max)",
    kind: "pi_login",
    status: "expired",
    statusDetail: "Unused for 40 days. Sign in again.",
    lastModel: null,
    loginCommand: "/login anthropic",
  },
];

function seed(projectAccount?: string, streaming = false) {
  const runtime = createRuntime();
  runtime.isSettled = !streaming;
  runtime.isStreaming = streaming;
  appStore._replaceForTest({
    ...appStore.getSnapshot(),
    runtimes: { project: runtime },
  });
  accountsStore._replaceForTest({
    data: {
      accounts,
      defaultAccountId: PI_DEFAULT_ACCOUNT_ID,
      projectAccounts: projectAccount ? { project: projectAccount } : {},
      loginProviders: [],
      keyProviders: [],
    },
    loading: false,
    switching: {},
    signingIn: {},
  });
}

describe("AccountSwitcher", () => {
  beforeEach(() => seed());
  afterEach(() => vi.restoreAllMocks());

  it("lists accounts with status and switches on click", async () => {
    const switchAccount = vi.spyOn(accountsStore, "switchAccount").mockResolvedValue(true);
    const user = userEvent.setup();
    render(<AccountSwitcher projectId="project" onManage={() => undefined} />);

    expect(screen.getByRole("button", { name: /Pi default/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByText("Sign in again")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Personal Max/ }));

    expect(switchAccount).toHaveBeenCalledWith("project", "max");
  });

  it("disables other accounts while Pi is working", () => {
    seed(undefined, true);
    render(<AccountSwitcher projectId="project" onManage={() => undefined} />);

    expect(screen.getByRole("button", { name: /Personal Max/ })).toBeDisabled();
  });

  it("opens account management", async () => {
    const onManage = vi.fn();
    const user = userEvent.setup();
    render(<AccountSwitcher projectId="project" onManage={onManage} />);

    await user.click(screen.getByRole("button", { name: /Manage/ }));

    expect(onManage).toHaveBeenCalled();
  });
});

describe("AccountModelLabel", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows only the model for Pi's default account", () => {
    seed();
    render(<AccountModelLabel projectId="project" model={{ id: "gpt-5", provider: "openai" }} />);
    expect(screen.getByText("gpt-5")).toBeInTheDocument();
    expect(screen.queryByText("Pi default")).not.toBeInTheDocument();
  });

  it("prefixes the selected account and flags one that needs sign-in", () => {
    seed("max");
    render(
      <AccountModelLabel
        projectId="project"
        model={{ id: "claude-opus", name: "Claude Opus", provider: "anthropic" }}
      />,
    );
    expect(screen.getByText("Personal Max")).toHaveAttribute("data-attention", "true");
    expect(screen.getByText("Claude Opus")).toBeInTheDocument();
  });
});
