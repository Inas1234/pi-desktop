import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AccountsSettings } from "@/components/accounts-settings";
import { desktop } from "@/lib/bridge";
import type { AccountsState, AccountView } from "@/lib/types";
import {
  accountsStore,
  type LoginSession,
  newLoginSession,
  PI_DEFAULT_ACCOUNT_ID,
} from "@/stores/accounts-store";

const opener = vi.hoisted(() => ({ openUrl: vi.fn(() => Promise.resolve()) }));
vi.mock("@tauri-apps/plugin-opener", () => opener);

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
    status: "missing",
    statusDetail: null,
    lastModel: null,
    loginCommand: "/login anthropic",
  },
];

const data: AccountsState = {
  accounts,
  defaultAccountId: PI_DEFAULT_ACCOUNT_ID,
  projectAccounts: {},
  loginProviders: [
    { id: "anthropic", name: "Anthropic (Claude Pro/Max)" },
    { id: "github-copilot", name: "GitHub Copilot" },
  ],
  keyProviders: [],
};

function seed(signingIn: Record<string, LoginSession> = {}) {
  accountsStore._replaceForTest({ data, loading: false, switching: {}, signingIn });
}

function session(patch: Partial<LoginSession>): LoginSession {
  return { ...newLoginSession("anthropic"), ...patch };
}

describe("AccountsSettings sign-in", () => {
  beforeEach(() => {
    vi.spyOn(desktop, "listAccounts").mockResolvedValue(data);
    opener.openUrl.mockClear();
  });
  afterEach(() => vi.restoreAllMocks());

  it("asks for the pasted code, focuses the field and sends the answer", async () => {
    const answerLogin = vi.spyOn(accountsStore, "answerLogin").mockResolvedValue(undefined);
    seed({
      max: session({
        authUrl: "https://claude.ai/oauth/authorize",
        prompt: {
          type: "prompt",
          id: 1,
          kind: "manual_code",
          message: "Paste the code from the browser page",
          placeholder: "code#state",
          options: [],
        },
      }),
    });
    const user = userEvent.setup();
    render(<AccountsSettings />);

    const input = screen.getByLabelText("Paste the code from the browser page");
    expect(input).toHaveFocus();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await user.type(input, " abc#123 {Enter}");

    expect(answerLogin).toHaveBeenCalledWith("max", "abc#123");
  });

  it("reopens the sign-in page in the browser", async () => {
    seed({ max: session({ authUrl: "https://claude.ai/oauth/authorize" }) });
    const user = userEvent.setup();
    render(<AccountsSettings />);

    expect(screen.getByText(/Your browser opened to finish signing in/)).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Open the page again" }));

    expect(opener.openUrl).toHaveBeenCalledWith("https://claude.ai/oauth/authorize");
  });

  it("shows the device code and copies it", async () => {
    seed({
      max: session({
        deviceCode: { userCode: "ABCD-1234", verificationUri: "https://github.com/login/device" },
      }),
    });
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    render(<AccountsSettings />);

    expect(screen.getByText("ABCD-1234")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "github.com/login/device" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Copy code" }));

    expect(writeText).toHaveBeenCalledWith("ABCD-1234");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("answers a select prompt from the keyboard", async () => {
    const answerLogin = vi.spyOn(accountsStore, "answerLogin").mockResolvedValue(undefined);
    seed({
      max: session({
        prompt: {
          type: "prompt",
          id: 2,
          kind: "select",
          message: "Which plan do you use?",
          placeholder: null,
          options: [
            { id: "pro", label: "Claude Pro", description: "Personal subscription" },
            { id: "max", label: "Claude Max", description: null },
            { id: "team", label: "Team", description: "Billed to a workspace" },
          ],
        },
      }),
    });
    const user = userEvent.setup();
    render(<AccountsSettings />);

    const group = screen.getByRole("group", { name: "Which plan do you use?" });
    expect(within(group).getByRole("button", { name: /Claude Pro/ })).toHaveFocus();
    expect(within(group).getByText("Billed to a workspace")).toBeInTheDocument();
    await user.keyboard("{ArrowUp}");
    expect(within(group).getByRole("button", { name: /Team/ })).toHaveFocus();
    await user.keyboard("{Home}{ArrowDown}{Enter}");

    expect(answerLogin).toHaveBeenCalledWith("max", "max");
  });

  it("cancels the sign-in and keeps Escape inside the panel", async () => {
    const cancelLogin = vi.spyOn(accountsStore, "cancelLogin").mockResolvedValue(undefined);
    seed({ max: session({ message: "Waiting for the browser" }) });
    const outerEscape = vi.fn();
    document.addEventListener("keydown", outerEscape, { capture: true });
    const user = userEvent.setup();
    render(<AccountsSettings />);

    const panel = screen.getByRole("region", { name: "Sign in to Personal Max" });
    expect(within(panel).getByText("Waiting for the browser")).toBeInTheDocument();
    // The panel replaces the row's own buttons while the sign-in runs.
    expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
    const cancel = within(panel).getByRole("button", { name: "Cancel" });
    cancel.focus();
    await user.keyboard("{Escape}");
    document.removeEventListener("keydown", outerEscape, { capture: true });
    expect(outerEscape).not.toHaveBeenCalled();
    expect(cancelLogin).not.toHaveBeenCalled();

    await user.click(cancel);

    expect(cancelLogin).toHaveBeenCalledWith("max");
  });

  it("asks which provider the Pi default account signs in to", async () => {
    const signIn = vi.spyOn(accountsStore, "signIn").mockResolvedValue(undefined);
    seed();
    const user = userEvent.setup();
    render(<AccountsSettings />);

    await user.click(screen.getByRole("button", { name: "Pi login" }));
    expect(signIn).not.toHaveBeenCalled();
    const choice = screen.getByRole("group", { name: "Sign in to Pi with" });
    expect(within(choice).getByRole("button", { name: /Anthropic/ })).toHaveFocus();
    await user.click(within(choice).getByRole("button", { name: "GitHub Copilot" }));

    expect(signIn).toHaveBeenCalledWith(PI_DEFAULT_ACCOUNT_ID, "github-copilot");
    expect(screen.queryByRole("group", { name: "Sign in to Pi with" })).not.toBeInTheDocument();
  });

  it("signs a subscription account in without asking for a provider", async () => {
    const signIn = vi.spyOn(accountsStore, "signIn").mockResolvedValue(undefined);
    seed();
    const user = userEvent.setup();
    render(<AccountsSettings />);

    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(signIn).toHaveBeenCalledWith("max");
  });
});
