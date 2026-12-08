import { KeyRound, LoaderCircle, LogIn, Plus, TriangleAlert, UserRound } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { AccountLoginPanel, useEscapeWithin } from "@/components/account-login-panel";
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
  const editForm = useRef<HTMLFormElement>(null);
  const editInputId = useId();
  // The Pi default account can sign in to any provider, so it asks which one first.
  const [choosingProvider, setChoosingProvider] = useState(false);
  const providerChoice = useRef<HTMLFieldSetElement>(null);
  const piLoginButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (editing) editInput.current?.focus();
  }, [editing]);

  useEffect(() => {
    if (choosingProvider) providerChoice.current?.querySelector("button")?.focus();
  }, [choosingProvider]);

  const closeEditor = useCallback(() => setEditing(null), []);
  const closeProviderChoice = useCallback(() => {
    setChoosingProvider(false);
    piLoginButton.current?.focus();
  }, []);
  useEscapeWithin(editForm, closeEditor);
  useEscapeWithin(providerChoice, closeProviderChoice);

  useEffect(() => {
    void accountsStore.refresh();
    // Returning from the browser is the moment status changes.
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
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={adding}
          onClick={() => setAdding((value) => !value)}
        >
          <Plus size={13} aria-hidden="true" /> Add account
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
          const session = signingIn[account.id];
          const pending = Boolean(session);
          const isPiDefault = account.id === PI_DEFAULT_ACCOUNT_ID;
          const needsSignIn = accountNeedsSignIn(account);
          const isKey = account.kind === "api_key";
          return (
            <div
              className="provider-row account-settings-row"
              data-default={isDefault}
              data-attention={needsSignIn}
              key={account.id}
            >
              <div className="provider-summary">
                <span className="provider-icon" aria-hidden="true">
                  {isKey ? <KeyRound size={13} /> : <UserRound size={13} />}
                </span>
                <span>
                  <strong>
                    <span className="account-name">{account.label}</span>
                    {isDefault && <span className="account-default-badge">default</span>}
                  </strong>
                  <small>
                    {account.providerName ?? "Pi's own login and the provider keys below"}
                    {account.kind === "pi_login" && ", subscription"}
                    {isKey && ", API key"}
                  </small>
                </span>
                <span
                  className="account-status"
                  data-status={pending ? "pending" : account.status}
                  title={account.statusDetail ?? undefined}
                >
                  {pending ? "Signing in…" : accountStatusLabel(account)}
                </span>
              </div>
              {session && (
                <AccountLoginPanel
                  accountId={account.id}
                  accountLabel={account.label}
                  session={session}
                />
              )}
              {needsSignIn && !pending && (
                <div className="account-attention">
                  <p>
                    <TriangleAlert size={12} aria-hidden="true" />
                    <span>{account.statusDetail ?? attentionFallback(account)}</span>
                  </p>
                  {isKey ? (
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => startEditing(account.id, "key")}
                    >
                      <KeyRound size={13} aria-hidden="true" /> Add key
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => void accountsStore.signIn(account.id)}
                    >
                      <LogIn size={13} aria-hidden="true" /> Sign in
                    </Button>
                  )}
                </div>
              )}
              {editingThis && (
                <form
                  className="account-inline-editor"
                  ref={editForm}
                  onSubmit={(event) => {
                    event.preventDefault();
                    void commitEdit(account);
                  }}
                >
                  <label htmlFor={editInputId}>
                    {editing.mode === "rename" ? "Name" : "New API key"}
                  </label>
                  <input
                    id={editInputId}
                    className="field-input"
                    ref={editInput}
                    type={editing.mode === "key" ? "password" : "text"}
                    autoComplete="off"
                    maxLength={editing.mode === "rename" ? 64 : undefined}
                    value={draft}
                    placeholder={editing.mode === "rename" ? "Account name" : "Paste API key"}
                    onChange={(event) => setDraft(event.target.value)}
                  />
                  <div>
                    <Button size="sm" variant="primary" type="submit" disabled={!draft.trim()}>
                      Save
                    </Button>
                    <Button size="sm" variant="ghost" type="button" onClick={closeEditor}>
                      Cancel
                    </Button>
                  </div>
                </form>
              )}
              {isPiDefault && choosingProvider && !pending && (
                <fieldset
                  className="account-provider-choice"
                  ref={providerChoice}
                  aria-label="Sign in to Pi with"
                >
                  <span aria-hidden="true">Sign in to Pi with</span>
                  {data.loginProviders.length === 0 && <span>No providers are available.</span>}
                  {data.loginProviders.map((provider) => (
                    <Button
                      key={provider.id}
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setChoosingProvider(false);
                        void accountsStore.signIn(PI_DEFAULT_ACCOUNT_ID, provider.id);
                      }}
                    >
                      {provider.name}
                    </Button>
                  ))}
                  <Button size="sm" variant="ghost" onClick={closeProviderChoice}>
                    Cancel
                  </Button>
                </fieldset>
              )}
              {!pending && (
                <div className="account-actions">
                  {!isKey && !needsSignIn && isPiDefault && (
                    <Button
                      size="sm"
                      variant="ghost"
                      ref={piLoginButton}
                      aria-expanded={choosingProvider}
                      onClick={() => setChoosingProvider((value) => !value)}
                    >
                      Pi login
                    </Button>
                  )}
                  {!isKey && !needsSignIn && !isPiDefault && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void accountsStore.signIn(account.id)}
                    >
                      {account.status === "signed_in" ? "Sign in again" : "Sign in"}
                    </Button>
                  )}
                  {isKey && !needsSignIn && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => startEditing(account.id, "key")}
                    >
                      Replace key
                    </Button>
                  )}
                  {account.id !== PI_DEFAULT_ACCOUNT_ID && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => startEditing(account.id, "rename", account.label)}
                    >
                      Rename
                    </Button>
                  )}
                  {!isDefault && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void accountsStore.setDefault(account.id)}
                    >
                      Make default
                    </Button>
                  )}
                  {account.id !== PI_DEFAULT_ACCOUNT_ID && (
                    <Button
                      className="account-remove"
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
                      Remove
                    </Button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function attentionFallback(account: AccountView): string {
  if (account.kind === "api_key") return "No key is stored for this account.";
  if (account.status === "expired") return "This login has expired. Sign in again to use it.";
  return "Not signed in yet.";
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
  const secretId = useId();
  const options = kind === "pi_login" ? loginProviders : keyProviders;

  function chooseKind(next: NewAccountRequest["kind"]) {
    setKind(next);
    const list = next === "pi_login" ? loginProviders : keyProviders;
    setProvider(list[0]?.id ?? "");
  }

  const canSave = label.trim() && provider && (kind === "pi_login" || secret.trim());

  return (
    <form
      className="account-add-form"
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
      <div className="account-field">
        <span aria-hidden="true">Type</span>
        <fieldset className="theme-segment account-kind" aria-label="Account type">
          <button
            type="button"
            data-active={kind === "pi_login"}
            aria-pressed={kind === "pi_login"}
            onClick={() => chooseKind("pi_login")}
          >
            Subscription
          </button>
          <button
            type="button"
            data-active={kind === "api_key"}
            aria-pressed={kind === "api_key"}
            onClick={() => chooseKind("api_key")}
          >
            API key
          </button>
        </fieldset>
      </div>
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
        <label className="account-field" htmlFor={secretId}>
          <span>API key</span>
          <input
            id={secretId}
            className="field-input"
            type="password"
            autoComplete="off"
            value={secret}
            placeholder="Paste API key"
            onChange={(event) => setSecret(event.target.value)}
          />
        </label>
      ) : (
        <p className="account-form-hint">
          You sign in on the provider's page in your browser. If Pi needs a code from you, it asks
          for it here.
        </p>
      )}
      <div className="account-form-actions">
        <Button size="sm" variant="ghost" type="button" onClick={onDone}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" type="submit" disabled={!canSave || saving}>
          {saving && <LoaderCircle className="spin" size={13} aria-hidden="true" />}
          {kind === "pi_login" ? "Add and sign in" : "Save account"}
        </Button>
      </div>
    </form>
  );
}
