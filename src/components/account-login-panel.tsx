import { Check, Copy, LoaderCircle } from "lucide-react";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import type { LoginLink } from "@/lib/types";
import { accountsStore, type LoginPrompt, type LoginSession } from "@/stores/accounts-store";
import { appStore } from "@/stores/app-store";

/**
 * Keeps Escape inside `ref` from reaching the settings dialog. Radix listens for Escape on the
 * document in the capture phase, so a React `stopPropagation` runs too late; the window capture
 * phase is the only place ahead of it.
 */
export function useEscapeWithin(ref: RefObject<HTMLElement | null>, onEscape?: () => void) {
  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || !(event.target instanceof Node)) return;
      if (!ref.current?.contains(event.target)) return;
      event.stopPropagation();
      onEscape?.();
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [ref, onEscape]);
}

/** Pi's text is untrusted: only web addresses become links. */
function isWebUrl(url: string) {
  return /^https?:\/\//i.test(url);
}

function statusText(session: LoginSession) {
  if (session.message) return session.message;
  if (session.prompt) return "Pi is waiting for your answer.";
  if (session.deviceCode) return "Waiting for you to enter the code in your browser.";
  if (session.authUrl) return "Waiting for you to finish in your browser.";
  return "Starting sign-in…";
}

/** Settings → Accounts: one account's sign-in while Pi runs it in the background. */
export function AccountLoginPanel({
  accountId,
  accountLabel,
  session,
}: {
  accountId: string;
  accountLabel: string;
  session: LoginSession;
}) {
  const panel = useRef<HTMLElement>(null);
  const { prompt, deviceCode } = session;
  const authUrl = session.authUrl && isWebUrl(session.authUrl) ? session.authUrl : null;
  const links = session.links.filter((link) => isWebUrl(link.url));

  useEscapeWithin(panel);

  // The button that started the sign-in is replaced by this panel, and the panel by the row's
  // buttons when it ends. Carry keyboard focus across both swaps instead of dropping it.
  useLayoutEffect(() => {
    const node = panel.current;
    const row = node?.closest(".account-settings-row");
    const active = document.activeElement;
    if (node && (!active || active === document.body || row?.contains(active))) {
      if (!node.contains(active)) node.focus({ preventScroll: true });
    }
    return () => {
      if (!node?.contains(document.activeElement)) return;
      queueMicrotask(() => {
        row
          ?.querySelector<HTMLElement>(".account-attention button, .account-actions button")
          ?.focus({ preventScroll: true });
      });
    };
  }, []);

  return (
    <section
      className="account-login"
      ref={panel}
      tabIndex={-1}
      aria-label={`Sign in to ${accountLabel}`}
    >
      <div className="account-login-head">
        <p className="account-login-status" aria-live="polite">
          {!prompt && <LoaderCircle className="spin" size={12} aria-hidden="true" />}
          <span>
            {statusText(session)}
            {links.map((link) => (
              <LoginPageLink key={link.url} link={link} />
            ))}
          </span>
        </p>
        <Button size="sm" variant="ghost" onClick={() => void accountsStore.cancelLogin(accountId)}>
          Cancel
        </Button>
      </div>

      {authUrl && (
        <p className="account-login-note">
          Your browser opened to finish signing in.{" "}
          <LoginPageLink link={{ url: authUrl, label: "Open the page again" }} />
          {session.instructions && <span>{session.instructions}</span>}
        </p>
      )}

      {deviceCode && <DeviceCode {...deviceCode} />}

      {prompt &&
        (prompt.kind === "select" ? (
          <SelectPrompt key={prompt.id} accountId={accountId} prompt={prompt} />
        ) : (
          <InputPrompt key={prompt.id} accountId={accountId} prompt={prompt} />
        ))}
    </section>
  );
}

/** Opens in the system browser; following the link would navigate the app's own WebView. */
function LoginPageLink({ link }: { link: LoginLink }) {
  return (
    <a
      className="account-login-link"
      href={link.url}
      onClick={(event) => {
        event.preventDefault();
        accountsStore.openLoginPage(link.url);
      }}
    >
      {link.label ?? link.url.replace(/^https?:\/\//i, "")}
    </a>
  );
}

function DeviceCode({ userCode, verificationUri }: { userCode: string; verificationUri: string }) {
  // Holds the code that was copied, so the confirmation clears itself when Pi sends a new one.
  const [copied, setCopied] = useState<string | null>(null);
  const isCopied = copied === userCode;

  async function copy() {
    try {
      await navigator.clipboard.writeText(userCode);
      setCopied(userCode);
    } catch {
      appStore.showError("Could not copy to the clipboard.");
    }
  }

  return (
    <div className="account-login-device">
      <p className="account-login-note">
        Enter this code
        {isWebUrl(verificationUri) ? (
          <>
            {" at "}
            <LoginPageLink link={{ url: verificationUri, label: null }} />
          </>
        ) : (
          " on the page that opened in your browser"
        )}
        .
      </p>
      <div className="account-login-code">
        <code>{userCode}</code>
        <Button size="sm" variant="secondary" onClick={() => void copy()}>
          {isCopied ? (
            <Check size={12} aria-hidden="true" />
          ) : (
            <Copy size={12} aria-hidden="true" />
          )}
          {isCopied ? "Copied" : "Copy code"}
        </Button>
        <span className="sr-only" role="status">
          {isCopied ? "Code copied" : ""}
        </span>
      </div>
    </div>
  );
}

function InputPrompt({ accountId, prompt }: { accountId: string; prompt: LoginPrompt }) {
  const [value, setValue] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  // Pi asks some optional questions ("blank for github.com"), so plain text may be empty.
  const canSubmit = prompt.kind === "text" || Boolean(value.trim());

  useEffect(() => {
    input.current?.focus();
  }, []);

  return (
    <form
      className="account-login-prompt"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSubmit) return;
        const answer = prompt.kind === "manual_code" ? value.trim() : value;
        setValue("");
        void accountsStore.answerLogin(accountId, answer);
      }}
    >
      <label htmlFor={inputId}>{prompt.message}</label>
      <div className="account-login-answer">
        <input
          id={inputId}
          className="field-input"
          ref={input}
          type={prompt.kind === "secret" ? "password" : "text"}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          value={value}
          placeholder={prompt.placeholder ?? undefined}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button size="sm" variant="primary" type="submit" disabled={!canSubmit}>
          Continue
        </Button>
      </div>
    </form>
  );
}

function SelectPrompt({ accountId, prompt }: { accountId: string; prompt: LoginPrompt }) {
  const list = useRef<HTMLFieldSetElement>(null);
  const labelId = useId();

  useEffect(() => {
    list.current?.querySelector("button")?.focus();
  }, []);

  function moveFocus(event: KeyboardEvent<HTMLFieldSetElement>) {
    const options = [...(list.current?.querySelectorAll("button") ?? [])];
    const current = options.indexOf(document.activeElement as HTMLButtonElement);
    const last = options.length - 1;
    let next: number;
    if (event.key === "ArrowDown") next = current >= last ? 0 : current + 1;
    else if (event.key === "ArrowUp") next = current <= 0 ? last : current - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = last;
    else return;
    event.preventDefault();
    options[next]?.focus();
  }

  return (
    <div className="account-login-prompt">
      <p id={labelId}>{prompt.message}</p>
      <fieldset
        className="account-login-options"
        ref={list}
        aria-labelledby={labelId}
        onKeyDown={moveFocus}
      >
        {prompt.options.map((option) => (
          <button
            type="button"
            key={option.id}
            onClick={() => void accountsStore.answerLogin(accountId, option.id)}
          >
            <strong>{option.label}</strong>
            {option.description && <small>{option.description}</small>}
          </button>
        ))}
      </fieldset>
    </div>
  );
}
