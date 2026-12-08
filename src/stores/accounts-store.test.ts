import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { desktop } from "@/lib/bridge";
import type { AccountsState, AccountView, AppStoreState, LoginEvent, PiModel } from "@/lib/types";
import {
  accountForProject,
  accountsStore,
  modelsForAccount,
  newLoginSession,
  PI_DEFAULT_ACCOUNT_ID,
  pickModelForAccount,
  reduceLogin,
} from "@/stores/accounts-store";
import { appStore, createRuntime } from "@/stores/app-store";

const opener = vi.hoisted(() => ({ openUrl: vi.fn(() => Promise.resolve()) }));
vi.mock("@tauri-apps/plugin-opener", () => opener);

const piDefault: AccountView = {
  id: PI_DEFAULT_ACCOUNT_ID,
  label: "Pi default",
  provider: null,
  providerName: null,
  kind: "pi_default",
  status: "ready",
  statusDetail: null,
  lastModel: null,
  loginCommand: null,
};
const workKey: AccountView = {
  id: "work",
  label: "Work key",
  provider: "anthropic",
  providerName: "Anthropic",
  kind: "api_key",
  status: "ready",
  statusDetail: null,
  lastModel: "claude-sonnet",
  loginCommand: null,
};
const max: AccountView = {
  id: "max",
  label: "Personal Max",
  provider: "anthropic",
  providerName: "Anthropic (Claude Pro/Max)",
  kind: "pi_login",
  status: "signed_in",
  statusDetail: null,
  lastModel: null,
  loginCommand: "/login anthropic",
};
const codex: AccountView = {
  ...max,
  id: "codex",
  label: "ChatGPT",
  provider: "openai-codex",
  providerName: "OpenAI (ChatGPT Plus/Pro)",
  loginCommand: "/login openai-codex",
};

const models: PiModel[] = [
  { id: "gpt-5", provider: "openai-codex" },
  { id: "claude-opus", provider: "anthropic" },
  { id: "claude-sonnet", provider: "anthropic" },
];

function accountsState(overrides: Partial<AccountsState> = {}): AccountsState {
  return {
    accounts: [piDefault, workKey, max, codex],
    defaultAccountId: PI_DEFAULT_ACCOUNT_ID,
    projectAccounts: {},
    loginProviders: [],
    keyProviders: [],
    ...overrides,
  };
}

function appState(): AppStoreState {
  const runtime = createRuntime();
  runtime.connection = "connected";
  runtime.isSettled = true;
  runtime.state = { model: { id: "gpt-5", provider: "openai-codex" } };
  return {
    bootstrapped: true,
    loading: false,
    error: null,
    settings: {
      theme: "system",
      idleTimeoutMinutes: 10,
      sidebarCollapsed: false,
      piPath: null,
      activeProjectId: "project",
      showReasoning: true,
    },
    projects: [],
    activeProjectId: "project",
    environment: null,
    providers: [],
    dismissedNotificationKeys: [],
    runtimes: { project: runtime },
    sidebarOpen: true,
    settingsOpen: false,
    commandPaletteOpen: false,
    packagesOpen: false,
    lastEventSeq: 0,
  };
}

describe("account model selection", () => {
  it("resolves the project's account, falling back to the default", () => {
    const data = accountsState({ defaultAccountId: "max", projectAccounts: { pinned: "work" } });
    expect(accountForProject(data, "pinned")?.id).toBe("work");
    expect(accountForProject(data, "other")?.id).toBe("max");
    expect(accountForProject(accountsState({ defaultAccountId: "gone" }), "x")?.id).toBe(
      PI_DEFAULT_ACCOUNT_ID,
    );
    expect(accountForProject(null, "x")).toBeUndefined();
  });

  it("keeps a current model that already belongs to the account's provider", () => {
    expect(pickModelForAccount(models, max, models[1])).toBeUndefined();
  });

  it("prefers the account's last model, then the provider's first model", () => {
    expect(pickModelForAccount(models, workKey, models[0])?.id).toBe("claude-sonnet");
    expect(pickModelForAccount(models, max, models[0])?.id).toBe("claude-opus");
    expect(pickModelForAccount(models, codex, models[2])?.id).toBe("gpt-5");
  });

  it("leaves the model alone for Pi's default account or a provider without models", () => {
    expect(pickModelForAccount(models, piDefault, models[0])).toBeUndefined();
    expect(
      pickModelForAccount(models, { ...max, provider: "github-copilot" }, models[0]),
    ).toBeUndefined();
  });

  it("scopes the picker to the account's provider unless all providers are requested", () => {
    expect(modelsForAccount(models, max, false).map((model) => model.id)).toEqual([
      "claude-opus",
      "claude-sonnet",
    ]);
    expect(modelsForAccount(models, max, true)).toHaveLength(3);
    expect(modelsForAccount(models, piDefault, false)).toHaveLength(3);
  });
});

describe("account switching", () => {
  beforeEach(() => {
    appStore._replaceForTest(appState());
    accountsStore._replaceForTest({
      data: accountsState(),
      loading: false,
      switching: {},
      signingIn: {},
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("switches the project's account and selects a model for that provider", async () => {
    let resolveSwitch: (value: AccountsState) => void = () => undefined;
    const setProjectAccount = vi
      .spyOn(desktop, "setProjectAccount")
      .mockReturnValue(new Promise((resolve) => (resolveSwitch = resolve)));
    vi.spyOn(desktop, "listModels").mockResolvedValue(models);
    const setModel = vi.spyOn(appStore, "setModel").mockResolvedValue(undefined);

    const switching = accountsStore.switchAccount("project", "max");
    expect(accountsStore.getSnapshot().switching).toEqual({ project: "max" });
    resolveSwitch(accountsState({ projectAccounts: { project: "max" } }));

    await expect(switching).resolves.toBe(true);
    expect(setProjectAccount).toHaveBeenCalledWith("project", "max");
    expect(setModel).toHaveBeenCalledWith("project", "anthropic", "claude-opus");
    expect(accountsStore.getSnapshot().switching).toEqual({});
    expect(accountForProject(accountsStore.getSnapshot().data, "project")?.id).toBe("max");
  });

  it("refuses to switch while Pi is working", async () => {
    const busy = appState();
    busy.runtimes.project.isStreaming = true;
    busy.runtimes.project.isSettled = false;
    appStore._replaceForTest(busy);
    const setProjectAccount = vi.spyOn(desktop, "setProjectAccount");
    const showError = vi.spyOn(appStore, "showError").mockImplementation(() => undefined);

    await expect(accountsStore.switchAccount("project", "max")).resolves.toBe(false);

    expect(setProjectAccount).not.toHaveBeenCalled();
    expect(showError).toHaveBeenCalledWith(expect.stringContaining("finish the current run"));
  });

  it("surfaces Rust errors and clears the switching flag", async () => {
    vi.spyOn(desktop, "setProjectAccount").mockRejectedValue(
      new Error("Add an API key to the account"),
    );
    const showError = vi.spyOn(appStore, "showError").mockImplementation(() => undefined);
    const listModels = vi.spyOn(desktop, "listModels");

    await expect(accountsStore.switchAccount("project", "work")).resolves.toBe(false);

    expect(showError).toHaveBeenCalledWith("Add an API key to the account");
    expect(listModels).not.toHaveBeenCalled();
    expect(accountsStore.getSnapshot().switching).toEqual({});
  });

  it("starts Pi sign-in right after adding a subscription account", async () => {
    const added: AccountView = { ...max, id: "new-max", status: "missing" };
    vi.spyOn(desktop, "addAccount").mockResolvedValue(
      accountsState({ accounts: [piDefault, workKey, max, codex, added] }),
    );
    let finishLogin: (value: AccountsState) => void = () => undefined;
    const login = vi
      .spyOn(desktop, "startAccountLogin")
      .mockReturnValue(new Promise((resolve) => (finishLogin = resolve)));

    const result = await accountsStore.add(
      { label: "Personal Max", provider: "anthropic", kind: "pi_login" },
      null,
    );

    expect(result?.id).toBe("new-max");
    expect(login).toHaveBeenCalledWith("new-max", null, expect.any(Function));
    expect(Object.keys(accountsStore.getSnapshot().signingIn)).toEqual(["new-max"]);
    finishLogin(accountsState({ accounts: [piDefault, { ...added, status: "signed_in" }] }));
    await vi.waitFor(() => expect(accountsStore.getSnapshot().signingIn).toEqual({}));
    expect(accountsStore.getSnapshot().data?.accounts[1].status).toBe("signed_in");
  });

  it("opens Pi's sign-in page, relays answers, and hides the error after a cancel", async () => {
    let emit: (event: LoginEvent) => void = () => undefined;
    let fail: (error: Error) => void = () => undefined;
    vi.spyOn(desktop, "startAccountLogin").mockImplementation((_id, _provider, onEvent) => {
      emit = onEvent;
      return new Promise((_resolve, reject) => (fail = reject));
    });
    const answer = vi.spyOn(desktop, "answerAccountLogin").mockResolvedValue(undefined);
    const cancel = vi.spyOn(desktop, "cancelAccountLogin").mockResolvedValue(undefined);
    vi.spyOn(desktop, "listAccounts").mockResolvedValue(accountsState());
    const showError = vi.spyOn(appStore, "showError").mockImplementation(() => undefined);
    opener.openUrl.mockClear();

    const done = accountsStore.signIn(PI_DEFAULT_ACCOUNT_ID, "anthropic");
    emit({ type: "auth_url", url: "https://claude.ai/oauth/authorize?x=1", instructions: null });
    emit({ type: "auth_url", url: "https://claude.ai/oauth/authorize?x=1", instructions: null });
    expect(opener.openUrl).toHaveBeenCalledTimes(1);

    emit({
      type: "prompt",
      id: 7,
      kind: "manual_code",
      message: "Paste the code",
      placeholder: null,
      options: [],
    });
    expect(accountsStore.getSnapshot().signingIn[PI_DEFAULT_ACCOUNT_ID]?.prompt?.id).toBe(7);
    await accountsStore.answerLogin(PI_DEFAULT_ACCOUNT_ID, "abc#def");
    expect(answer).toHaveBeenCalledWith(PI_DEFAULT_ACCOUNT_ID, 7, "abc#def");
    expect(accountsStore.getSnapshot().signingIn[PI_DEFAULT_ACCOUNT_ID]?.prompt).toBeNull();

    await accountsStore.cancelLogin(PI_DEFAULT_ACCOUNT_ID);
    expect(cancel).toHaveBeenCalledWith(PI_DEFAULT_ACCOUNT_ID);
    fail(new Error("Sign-in was cancelled"));
    await done;
    expect(showError).not.toHaveBeenCalled();
    expect(accountsStore.getSnapshot().signingIn).toEqual({});
  });
});

describe("reduceLogin", () => {
  it("keeps the latest message and drops only the prompt that was withdrawn", () => {
    let session = newLoginSession("openai-codex");
    session = reduceLogin(session, { type: "progress", message: "Waiting for the browser" });
    session = reduceLogin(session, {
      type: "device_code",
      userCode: "ABCD-1234",
      verificationUri: "https://github.com/login/device",
    });
    session = reduceLogin(session, {
      type: "prompt",
      id: 2,
      kind: "select",
      message: "Choose",
      placeholder: null,
      options: [{ id: "a", label: "A", description: null }],
    });
    const unchanged = reduceLogin(session, { type: "prompt_cancelled", id: 1 });
    expect(unchanged).toBe(session);
    session = reduceLogin(session, { type: "prompt_cancelled", id: 2 });
    expect(session).toMatchObject({
      provider: "openai-codex",
      message: "Waiting for the browser",
      deviceCode: { userCode: "ABCD-1234" },
      prompt: null,
    });
  });
});
