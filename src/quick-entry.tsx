import { invoke } from "@tauri-apps/api/core";
import { ArrowUp } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { qolDesktop } from "@/lib/qol-bridge";
import type { AppSettings } from "@/lib/types";
import { errorMessage } from "@/lib/utils";

function applyTheme(theme: AppSettings["theme"]) {
  const dark =
    theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
}

/**
 * The small always-on-top prompt box opened by the global quick-entry hotkey.
 * It is a separate, short-lived window: it never loads the main app store and
 * is destroyed as soon as it is submitted, dismissed, or loses focus.
 */
export function QuickEntry() {
  const [text, setText] = useState("");
  const [newChat, setNewChat] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    void invoke<AppSettings>("get_settings")
      .then((settings) => applyTheme(settings.theme))
      .catch(() => applyTheme("system"));
    input.current?.focus();
    const dismissOnBlur = () => void qolDesktop.quickEntryDismiss().catch(() => undefined);
    window.addEventListener("blur", dismissOnBlur);
    return () => window.removeEventListener("blur", dismissOnBlur);
  }, []);

  async function submit(forceNewChat = newChat) {
    if (!text.trim() || sending) return;
    setSending(true);
    try {
      await qolDesktop.quickEntrySubmit(text, forceNewChat);
    } catch (reason) {
      setError(errorMessage(reason));
      setSending(false);
    }
  }

  return (
    <div className="quick-entry">
      <div className="quick-entry-box">
        <span className="quick-entry-prompt" aria-hidden>
          π&gt;
        </span>
        <textarea
          ref={input}
          aria-label="Quick message to Pi"
          placeholder="Ask Pi…"
          value={text}
          rows={2}
          onChange={(event) => {
            setText(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              void qolDesktop.quickEntryDismiss();
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void submit(event.ctrlKey ? true : newChat);
            }
          }}
        />
        <button
          type="button"
          className="quick-entry-send"
          aria-label="Send to Pi"
          disabled={!text.trim() || sending}
          onClick={() => void submit()}
        >
          <ArrowUp size={15} />
        </button>
      </div>
      <div className="quick-entry-footer">
        <label>
          <input
            type="checkbox"
            checked={newChat}
            onChange={(event) => setNewChat(event.target.checked)}
          />
          New chat
        </label>
        {error ? (
          <span className="quick-entry-error" role="alert">
            <span aria-hidden>!</span> {error}
          </span>
        ) : (
          <span className="quick-entry-keys">
            <span>
              <kbd>Enter</kbd> send
            </span>
            <span>
              <kbd>Ctrl+Enter</kbd> new chat
            </span>
            <span>
              <kbd>Esc</kbd> close
            </span>
          </span>
        )}
      </div>
    </div>
  );
}
