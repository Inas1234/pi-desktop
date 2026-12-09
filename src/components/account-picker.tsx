import { Check, LoaderCircle, Settings2 } from "lucide-react";
import { useEffect } from "react";

import type { AccountView, PiModel } from "@/lib/types";
import {
  accountForProject,
  accountNeedsSignIn,
  accountsStore,
  useAccounts,
} from "@/stores/accounts-store";
import { useAppStore } from "@/stores/app-store";

export function accountStatusLabel(account: AccountView): string {
  if (account.kind === "pi_default") return "Pi";
  if (account.kind === "api_key") return account.status === "ready" ? "Key" : "No key";
  if (account.status === "signed_in") return "Signed in";
  if (account.status === "expired") return "Sign in again";
  return "Not signed in";
}

/** Composer label: `account · model`, with the account omitted for Pi's default. */
export function AccountModelLabel({ projectId, model }: { projectId: string; model?: PiModel }) {
  const account = useAccounts((snapshot) => accountForProject(snapshot.data, projectId));
  const switching = useAccounts((snapshot) => Boolean(snapshot.switching[projectId]));
  useEffect(() => {
    void accountsStore.ensureLoaded();
  }, []);
  const modelName = model?.name ?? model?.id ?? "Model";
  const attention = Boolean(account && accountNeedsSignIn(account));
  return (
    <span className="account-model-label">
      {switching && <LoaderCircle className="spin" size={11} aria-hidden="true" />}
      {account && account.kind !== "pi_default" && (
        <span className="account-model-account" data-attention={attention}>
          {account.label}
        </span>
      )}
      {attention && <span className="sr-only">(sign in again)</span>}
      <span className="account-model-name">{modelName}</span>
    </span>
  );
}

/** Account rows shown at the top of the model picker. */
export function AccountSwitcher({
  projectId,
  onManage,
}: {
  projectId: string;
  onManage: () => void;
}) {
  const data = useAccounts((snapshot) => snapshot.data);
  const switchingTo = useAccounts((snapshot) => snapshot.switching[projectId]);
  const active = accountForProject(data, projectId);
  const busy = useBusy(projectId);

  useEffect(() => {
    void accountsStore.ensureLoaded();
  }, []);

  if (!data) return null;
  return (
    <section className="account-switcher" aria-label="Account">
      <h3>
        <span>Account</span>
        <button type="button" className="account-manage" onClick={onManage}>
          <Settings2 size={11} aria-hidden="true" /> Manage accounts
        </button>
      </h3>
      <div className="account-switcher-list">
        {data.accounts.map((account) => {
          const selected = active?.id === account.id;
          const pending = switchingTo === account.id;
          return (
            <button
              type="button"
              className="account-row"
              data-active={selected}
              data-pending={pending}
              aria-pressed={selected}
              disabled={Boolean(switchingTo) || (busy && !selected)}
              key={account.id}
              title={
                busy && !selected
                  ? "Wait for Pi to finish before switching accounts"
                  : (account.statusDetail ?? undefined)
              }
              onClick={() => {
                if (!selected) void accountsStore.switchAccount(projectId, account.id);
              }}
            >
              <span className="account-row-mark" aria-hidden="true">
                {pending ? (
                  <LoaderCircle className="spin" size={12} />
                ) : (
                  selected && <Check size={12} />
                )}
              </span>
              <span className="account-row-text">
                <strong>{account.label}</strong>
                <small>{account.providerName ?? "All configured providers"}</small>
              </span>
              <span className="account-status" data-status={account.status}>
                {accountStatusLabel(account)}
              </span>
            </button>
          );
        })}
      </div>
      {busy && !switchingTo && data.accounts.length > 1 && (
        <p className="account-switcher-note">
          Pi is working. You can switch accounts when it finishes.
        </p>
      )}
    </section>
  );
}

function useBusy(projectId: string) {
  return useAppStore((snapshot) => {
    const runtime = snapshot.runtimes[projectId];
    return Boolean(runtime && (runtime.isStreaming || !runtime.isSettled));
  });
}
