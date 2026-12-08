import { useSyncExternalStore } from "react";

import { desktop } from "@/lib/bridge";
import type { AccountsState, AccountView, NewAccountRequest, PiModel } from "@/lib/types";
import { appStore } from "@/stores/app-store";

/**
 * Account profiles live in their own small external store so the busy app store stays focused on
 * Pi event reduction. Rust owns the data; this only caches the latest `AccountsState` plus the
 * transient "switching" and "signing in" flags the picker and settings render.
 */
export interface AccountsStoreState {
  data: AccountsState | null;
  loading: boolean;
  /** projectId → account id being switched to. */
  switching: Record<string, string>;
  /** account id → a Pi sign-in window is open. */
  signingIn: Record<string, boolean>;
}

export const PI_DEFAULT_ACCOUNT_ID = "pi-default";

const initialState: AccountsStoreState = {
  data: null,
  loading: false,
  switching: {},
  signingIn: {},
};

let state = initialState;
const listeners = new Set<() => void>();

function publish(next: AccountsStoreState) {
  state = next;
  for (const listener of listeners) listener();
}

function patch(partial: Partial<AccountsStoreState>) {
  publish({ ...state, ...partial });
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _removed, ...rest } = record;
  return rest;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function apply(operation: () => Promise<AccountsState>): Promise<AccountsState | undefined> {
  try {
    const data = await operation();
    patch({ data });
    return data;
  } catch (error) {
    appStore.showError(errorMessage(error));
    return undefined;
  }
}

export function accountForProject(
  data: AccountsState | null,
  projectId: string,
): AccountView | undefined {
  if (!data) return undefined;
  const id = data.projectAccounts[projectId] ?? data.defaultAccountId;
  return (
    data.accounts.find((account) => account.id === id) ??
    data.accounts.find((account) => account.id === PI_DEFAULT_ACCOUNT_ID)
  );
}

/**
 * The model to select after switching to `account`, or undefined to keep the current one.
 * Prefers the current model when it already belongs to the account's provider, then the model
 * last used with the account, then the first model Pi offers for that provider.
 */
export function pickModelForAccount(
  models: PiModel[],
  account: AccountView | undefined,
  current: PiModel | undefined,
): PiModel | undefined {
  if (!account?.provider || account.kind === "pi_default") return undefined;
  const candidates = models.filter((model) => model.provider === account.provider);
  if (!candidates.length) return undefined;
  if (
    current &&
    candidates.some((model) => model.id === current.id && model.provider === current.provider)
  ) {
    return undefined;
  }
  return candidates.find((model) => model.id === account.lastModel) ?? candidates[0];
}

/** Models offered in the picker: an account's own provider unless the user asks for all. */
export function modelsForAccount(
  models: PiModel[],
  account: AccountView | undefined,
  showAll: boolean,
): PiModel[] {
  if (showAll || !account?.provider || account.kind === "pi_default") return models;
  return models.filter((model) => model.provider === account.provider);
}

export function accountNeedsSignIn(account: AccountView): boolean {
  return (
    account.kind !== "pi_default" && (account.status === "missing" || account.status === "expired")
  );
}

export const accountsStore = {
  getSnapshot: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  /** Loads once; failures stay quiet because the picker works without account data. */
  async ensureLoaded() {
    if (state.data || state.loading) return;
    patch({ loading: true });
    try {
      patch({ data: await desktop.listAccounts(), loading: false });
    } catch {
      patch({ loading: false });
    }
  },
  refresh() {
    return apply(() => desktop.listAccounts());
  },
  async add(request: NewAccountRequest, secret: string | null) {
    const before = new Set(state.data?.accounts.map((account) => account.id));
    const data = await apply(() => desktop.addAccount(request, secret));
    const added = data?.accounts.find((account) => !before.has(account.id));
    if (added?.kind === "pi_login") void this.signIn(added.id);
    return added;
  },
  rename(accountId: string, label: string) {
    return apply(() => desktop.renameAccount(accountId, label));
  },
  remove(accountId: string) {
    return apply(() => desktop.removeAccount(accountId));
  },
  setKey(accountId: string, secret: string) {
    return apply(() => desktop.setAccountKey(accountId, secret));
  },
  setDefault(accountId: string) {
    return apply(() => desktop.setDefaultAccount(accountId));
  },
  /** Opens Pi's own sign-in window; status refreshes when the window closes. */
  async signIn(accountId: string) {
    if (state.signingIn[accountId]) return;
    patch({ signingIn: { ...state.signingIn, [accountId]: true } });
    try {
      await apply(() => desktop.startAccountLogin(accountId));
    } finally {
      patch({ signingIn: withoutKey(state.signingIn, accountId) });
    }
  },
  /**
   * Switches the project's account. Rust refuses while Pi is working and otherwise restarts Pi on
   * the same session file, so the transcript stays. Afterwards a model from the account's
   * provider is selected when the current one does not belong to it.
   */
  async switchAccount(projectId: string, accountId: string) {
    const runtime = appStore.getSnapshot().runtimes[projectId];
    if (runtime && (!runtime.isSettled || runtime.isStreaming)) {
      appStore.showError("Wait for Pi to finish the current run before switching accounts");
      return false;
    }
    if (state.switching[projectId]) return false;
    patch({ switching: { ...state.switching, [projectId]: accountId } });
    try {
      const data = await apply(() => desktop.setProjectAccount(projectId, accountId));
      if (!data) return false;
      const account = accountForProject(data, projectId);
      if (!account || account.kind === "pi_default") return true;
      let models: PiModel[];
      try {
        models = await desktop.listModels(projectId);
      } catch {
        return true;
      }
      const current = appStore.getSnapshot().runtimes[projectId]?.state.model;
      const next = pickModelForAccount(models, account, current);
      if (next) await appStore.setModel(projectId, next.provider, next.id);
      return true;
    } finally {
      patch({ switching: withoutKey(state.switching, projectId) });
    }
  },
  _replaceForTest(next: AccountsStoreState) {
    publish(next);
  },
};

export function useAccounts<T>(selector: (snapshot: AccountsStoreState) => T): T {
  const snapshot = useSyncExternalStore(
    accountsStore.subscribe,
    accountsStore.getSnapshot,
    accountsStore.getSnapshot,
  );
  return selector(snapshot);
}
