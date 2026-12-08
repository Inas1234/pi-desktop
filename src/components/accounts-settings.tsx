import { KeyRound, LoaderCircle, LogIn, Pencil, Plus, Star, Trash2, UserRound } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { accountStatusLabel } from "@/components/account-picker";
import { Button } from "@/components/ui/button";
import type { AccountView, NewAccountRequest } from "@/lib/types";
import {
  accountNeedsSignIn,
  accountsStore,
  PI_DEFAULT_ACCOUNT_ID,
  useAccounts,
} from "@/stores/accounts-store";

type Editing = { accountId: string; mode: "rename" | "key" } | null;

/** Settings → Accounts: add, rename, remove, sign in again, and choose the default account. */
export function AccountsSettings() {
  const data = useAccounts((snapshot) => snapshot.data);
  const signingIn = useAccounts((snapshot) => snapshot.signingIn);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Editing>(null);
  const [draft, setDraft] = useState("");
  const editInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) editInput.current?.focus();
  }, [editing]);

  useEffect(() => {
    void accountsStore.refresh();
    // Returning from the browser or Pi's sign-in window is the moment status changes.
    const refresh = () => void accountsStore.refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);

  function startEditing(accountId: string, mode: "rename" | "key", initial = "") {
    setEditing({ accountId, mode });
    setDraft(initial);
  }

  async function commitEdit(account: AccountView) {
    if (!editing || !draft.trim()) return;
    const value = draft;
    setDraft("");
    setEditing(null);
    if (editing.mode === "rename") await accountsStore.rename(account.id, value);
    else await accountsStore.setKey(account.id, value);
  }

  return (
    <section className="settings-section accounts-settings">
      <div className="settings-heading">
        <div>
          <h3>Accounts</h3>
          <p>
            Keep several keys and subscription logins, even for the same provider, and switch per
            chat with Ctrl+L. Subscription logins run through Pi's own sign-in.
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={() => setAdding((value) => !value)}>
          <Plus size={13} /> Add account
        </Button>
      </div>

      {adding && data && (
        <AddAccountForm
          loginProviders={data.loginProviders}
          keyProviders={data.keyProviders}
          onDone={() => setAdding(false)}
        />
      )}

      <div className="provider-list">
        {!data && <div className="picker-empty">Loading accounts…</div>}
        {data?.accounts.map((account) => {
          const isDefault = data.defaultAccountId === account.id;
          const editingThis = editing?.accountId === account.id;
          const pending = Boolean(signingIn[account.id]);
          return (
            <div className="provider-row account-settings-row" key={account.id}>
              <div className="provider-summary">
                <span className="provider-icon">
                  {account.kind === "api_key" ? <KeyRound size={13} /> : <UserRound size={13} />}
                </span>
                <span>
                  <strong>
                    {account.label}
                    {isDefault && <span className="account-default-badge">default</span>}
                  </strong>
                  <small>
                    {account.providerName ?? "Pi's own login and the provider keys below"}
                    {account.kind === "pi_login" && " · subscription"}
                    {account.kind === "api_key" && " · API key"}
                  </small>
                </span>
                <span
                  className="account-status"
                  data-status={account.status}
                  title={account.statusDetail ?? undefined}
                >
                  {pending ? "Signing in…" : accountStatusLabel(account)}
                </span>
              </div>
              {accountNeedsSignIn(account) && account.statusDetail && (
                <p className="account-attention">{account.statusDetail}</p>
              )}
              {editingThis && (
                <form
                  className="credential-editor"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void commitEdit(account);
                  }}
                >
                  <input
                    className="field-input"
                    ref={editInput}
                    aria-label={editing.mode === "rename" ? "Account name" : "New API key"}
                    type={editing.mode === "key" ? "password" : "text"}
                    autoComplete="off"
                    maxLength={editing.mode === "rename" ? 64 : undefined}
                    value={draft}
                    placeholder={editing.mode === "rename" ? "Account name" : "Paste API key"}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.stopPropagation();
                        setEditing(null);
                      }
                    }}
                  />
                  <div>
                    <Button size="sm" variant="primary" type="submit" disabled={!draft.trim()}>
                      Save
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      type="button"
                      onClick={() => setEditing(null)}
                    >
                      Cancel
                    </Button>
                  </div>
                </form>
              )}
              <div className="account-actions">
                {account.kind !== "api_key" && (
                  <Button
                    size="sm"
                    variant={accountNeedsSignIn(account) ? "primary" : "ghost"}
                    disabled={pending}
                    onClick={() => void accountsStore.signIn(account.id)}
                  >
                    {pending ? <LoaderCircle className="spin" size={13} /> : <LogIn size={13} />}
                    {account.kind === "pi_default"
                      ? "Pi login"
                      : account.status === "signed_in"
                        ? "Sign in again"
                        : "Sign in"}
                  </Button>
                )}
                {account.kind === "api_key" && (
                  <Button size="sm" variant="ghost" onClick={() => startEditing(account.id, "key")}>
                    <KeyRound size={13} /> Replace key
                  </Button>
                )}
                {account.id !== PI_DEFAULT_ACCOUNT_ID && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => startEditing(account.id, "rename", account.label)}
                  >
                    <Pencil size={13} /> Rename
                  </Button>
                )}
                {!isDefault && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void accountsStore.setDefault(account.id)}
                  >
                    <Star size={13} /> Make default
                  </Button>
                )}
                {account.id !== PI_DEFAULT_ACCOUNT_ID && (
                  <Button
                    className="danger-text"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      if (
                        confirm(
                          `Remove the account "${account.label}"? Its key or Pi login is removed from this computer (login files go to the Recycle Bin). Sessions are kept.`,
                        )
                      )
                        void accountsStore.remove(account.id);
                    }}
                  >
                    <Trash2 size={13} /> Remove
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function AddAccountForm({
  loginProviders,
  keyProviders,
  onDone,
}: {
  loginProviders: { id: string; name: string }[];
  keyProviders: { id: string; name: string }[];
  onDone: () => void;
}) {
  const [kind, setKind] = useState<NewAccountRequest["kind"]>("pi_login");
  const [provider, setProvider] = useState(loginProviders[0]?.id ?? "");
  const [label, setLabel] = useState("");
  const [secret, setSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const labelId = useId();
  const providerId = useId();
  const options = kind === "pi_login" ? loginProviders : keyProviders;

  function chooseKind(next: NewAccountRequest["kind"]) {
    setKind(next);
    const list = next === "pi_login" ? loginProviders : keyProviders;
    setProvider(list[0]?.id ?? "");
  }

  const canSave = label.trim() && provider && (kind === "pi_login" || secret.trim());

  return (
    <form
      className="credential-editor account-add-form"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!canSave || saving) return;
        setSaving(true);
        const added = await accountsStore.add(
          { label, provider, kind },
          kind === "api_key" ? secret : null,
        );
        setSecret("");
        setSaving(false);
        if (added) onDone();
      }}
    >
      <fieldset className="theme-segment account-kind" aria-label="Account type">
        <button
          type="button"
          data-active={kind === "pi_login"}
          onClick={() => chooseKind("pi_login")}
        >
          subscription
        </button>
        <button
          type="button"
          data-active={kind === "api_key"}
          onClick={() => chooseKind("api_key")}
        >
          api key
        </button>
      </fieldset>
      <label className="account-field" htmlFor={providerId}>
        <span>Provider</span>
        <select
          id={providerId}
          className="field-input"
          value={provider}
          onChange={(event) => setProvider(event.target.value)}
        >
          {options.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name}
            </option>
          ))}
        </select>
      </label>
      <label className="account-field" htmlFor={labelId}>
        <span>Name</span>
        <input
          id={labelId}
          className="field-input"
          maxLength={64}
          value={label}
          placeholder={kind === "pi_login" ? "e.g. Personal Max" : "e.g. Work key"}
          onChange={(event) => setLabel(event.target.value)}
        />
      </label>
      {kind === "api_key" ? (
        <input
          className="field-input"
          type="password"
          aria-label="API key"
          autoComplete="off"
          value={secret}
          placeholder="Paste API key"
          onChange={(event) => setSecret(event.target.value)}
        />
      ) : (
        <p>
          Pi opens in a new window. Type the <code>/login</code> command it shows, finish in your
          browser, then type <code>/quit</code>. Status updates when the window closes.
        </p>
      )}
      <div>
        <Button size="sm" variant="primary" type="submit" disabled={!canSave || saving}>
          {saving && <LoaderCircle className="spin" size={13} />}
          {kind === "pi_login" ? "Add and sign in" : "Save account"}
        </Button>
        <Button size="sm" variant="ghost" type="button" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
