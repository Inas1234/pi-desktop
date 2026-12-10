import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import {
  ArrowUp,
  Check,
  ChevronDown,
  CircleStop,
  File as FileIcon,
  Folder,
  ImagePlus,
  Lightbulb,
  Paperclip,
  X,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";

import { AccountModelLabel } from "@/components/account-picker";
import { ProviderIcon } from "@/components/provider-icon";
import { requestSettingsPane } from "@/components/settings/pane-request";
import { Button } from "@/components/ui/button";
import { ExitPresence } from "@/components/ui/exit-presence";
import {
  draftKey,
  loadDraft,
  loadHistory,
  rememberPrompt,
  saveDraft,
  stepHistory,
} from "@/lib/composer-memory";
import {
  type ActiveMention,
  activeMention,
  appendMentions,
  applyMention,
  isImagePath,
} from "@/lib/mentions";
import { supportsThinking, THINKING_LEVELS, thinkingLabel } from "@/lib/models";
import { qolDesktop } from "@/lib/qol-bridge";
import {
  desktopSlashCommand,
  interactiveSlashCommand,
  matchingSlashCommands,
} from "@/lib/slash-commands";
import type { FileMention, ProjectRecord, ProjectRuntime, ThinkingLevel } from "@/lib/types";
import { compactNumber, fileName } from "@/lib/utils";
import { appStore } from "@/stores/app-store";
import { dockStore } from "@/stores/dock-store";

const MAX_IMAGES_PER_PROMPT = 8;
const MAX_PASTED_IMAGE_BYTES = 20 * 1024 * 1024;

const ModelPicker = lazy(() =>
  import("@/components/model-picker").then((module) => ({ default: module.ModelPicker })),
);

function contextPercent(runtime: ProjectRuntime): number | null {
  const usage = runtime.stats.contextUsage as Record<string, unknown> | undefined;
  if (typeof usage?.percent === "number") return Math.round(usage.percent);
  const tokens = runtime.stats.tokens as Record<string, unknown> | undefined;
  const total = typeof tokens?.total === "number" ? tokens.total : 0;
  const window = runtime.state.model?.contextWindow;
  return total && window ? Math.min(100, Math.round((total / window) * 100)) : null;
}

/** Project-relative `/` path for files inside the project, absolute otherwise. */
function mentionPath(projectPath: string, path: string): string {
  const normalize = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/, "");
  const root = normalize(projectPath);
  const target = normalize(path);
  if (target.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
    return target.slice(root.length + 1);
  }
  return path;
}

export function Composer({
  project,
  runtime,
}: {
  project: ProjectRecord;
  runtime: ProjectRuntime;
}) {
  const key = draftKey(project.id, runtime.state.sessionFile);
  const [text, setText] = useState(() => loadDraft(key));
  const [images, setImages] = useState<string[]>([]);
  const [modelOpen, setModelOpen] = useState(false);
  const [activeCommand, setActiveCommand] = useState(0);
  const [suggestionsDismissed, setSuggestionsDismissed] = useState(false);
  const [history, setHistory] = useState(() => loadHistory(project.id));
  const [historyPosition, setHistoryPosition] = useState<number | null>(null);
  const [mention, setMention] = useState<ActiveMention | null>(null);
  const [mentionResults, setMentionResults] = useState<FileMention[]>([]);
  const [activeMentionIndex, setActiveMentionIndex] = useState(0);
  const [dragging, setDragging] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  // Set when the model menu was opened from the keyboard shortcut or a slash command.
  const modelOpenedFromEditor = useRef(false);
  const loadedKey = useRef(key);
  const prefilled = useRef(false);
  const mentionRequest = useRef(0);
  const model = runtime.state.model;
  const sessionChanging = Boolean(runtime.sessionSwitchingTo || runtime.sessionTransitionPending);
  const sessionChangeLabel = runtime.sessionTransitionPending
    ? runtime.sessionTransitionPending.kind === "new"
      ? "Opening new session..."
      : "Opening session..."
    : "Opening session...";
  const thinking = runtime.state.thinkingLevel ?? "off";
  const canThink = supportsThinking(model);
  const pending = runtime.state.pendingMessageCount ?? 0;
  const context = contextPercent(runtime);
  const widgets = Object.entries(runtime.widgets);
  const aboveWidgets = widgets.filter(([, widget]) => widget.placement === "aboveEditor");
  const belowWidgets = widgets.filter(([, widget]) => widget.placement === "belowEditor");
  const commands = useMemo(
    () => (suggestionsDismissed ? [] : matchingSlashCommands(text, runtime.commands)),
    [runtime.commands, suggestionsDismissed, text],
  );
  const mentions = mention && !suggestionsDismissed ? mentionResults : [];

  // Each chat keeps its own unsent draft.
  useEffect(() => {
    if (loadedKey.current === key) return;
    loadedKey.current = key;
    setHistoryPosition(null);
    setMention(null);
    if (prefilled.current) {
      // Text placed by a fork belongs to the chat that was just opened.
      prefilled.current = false;
      setText((current) => {
        saveDraft(key, current);
        return current;
      });
      return;
    }
    setText(loadDraft(key));
  }, [key]);

  useEffect(() => {
    setHistory(loadHistory(project.id));
  }, [project.id]);

  useEffect(() => {
    if (runtime.composerText == null) return;
    setText(runtime.composerText);
    saveDraft(loadedKey.current, runtime.composerText);
    prefilled.current = true;
    appStore.consumeComposerText(project.id);
    requestAnimationFrame(() => textarea.current?.focus());
  }, [project.id, runtime.composerText]);

  useEffect(() => {
    const element = textarea.current;
    if (!element) return;
    if (element.value !== text) return;
    element.style.height = "0px";
    element.style.height = `${Math.min(180, Math.max(42, element.scrollHeight))}px`;
  }, [text]);

  useEffect(() => {
    const openPicker = () => {
      modelOpenedFromEditor.current = true;
      setModelOpen(true);
    };
    window.addEventListener("pi:model-picker", openPicker);
    return () => window.removeEventListener("pi:model-picker", openPicker);
  }, []);

  useEffect(() => {
    const focusComposer = () => textarea.current?.focus();
    window.addEventListener("pi:focus-composer", focusComposer);
    return () => window.removeEventListener("pi:focus-composer", focusComposer);
  }, []);

  // Files dropped anywhere on the window: images attach, other files become @mentions.
  // biome-ignore lint/correctness/useExhaustiveDependencies: addPaths only reads setters, refs and the project path.
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") setDragging(true);
        else if (payload.type === "leave") setDragging(false);
        else if (payload.type === "drop") {
          setDragging(false);
          addPaths(payload.paths);
        }
      })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [project.path]);

  function updateText(value: string) {
    setText(value);
    saveDraft(loadedKey.current, value);
    prefilled.current = false;
  }

  function addImages(paths: string[]) {
    if (!paths.length) return;
    setImages((current) => {
      const combined = [...new Set([...current, ...paths])];
      if (combined.length > MAX_IMAGES_PER_PROMPT) {
        appStore.showError(`Attach no more than ${MAX_IMAGES_PER_PROMPT} images at once.`);
      }
      return combined.slice(0, MAX_IMAGES_PER_PROMPT);
    });
  }

  function addPaths(paths: string[]) {
    addImages(paths.filter(isImagePath));
    const others = paths
      .filter((path) => !isImagePath(path))
      .map((path) => mentionPath(project.path, path));
    if (others.length) {
      setText((current) => {
        const next = appendMentions(current, others);
        saveDraft(loadedKey.current, next);
        return next;
      });
    }
    requestAnimationFrame(() => textarea.current?.focus());
  }

  async function attachImages() {
    const selected = await open({
      multiple: true,
      directory: false,
      title: "Attach images",
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }],
    });
    const paths = Array.isArray(selected)
      ? selected
      : typeof selected === "string"
        ? [selected]
        : [];
    addImages(paths);
  }

  async function pasteImages(files: File[]) {
    const saved: string[] = [];
    for (const file of files) {
      if (file.size > MAX_PASTED_IMAGE_BYTES) {
        appStore.showError("Pasted images are limited to 20 MB.");
        continue;
      }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        saved.push(await qolDesktop.savePastedImage(bytes));
      } catch (error) {
        appStore.showError(error instanceof Error ? error.message : String(error));
      }
    }
    addImages(saved);
  }

  function refreshMention(value: string, caret: number) {
    const next = activeMention(value, caret);
    setMention(next);
    setActiveMentionIndex(0);
    if (!next) {
      setMentionResults([]);
      return;
    }
    const request = ++mentionRequest.current;
    void qolDesktop
      .searchProjectFiles(project.id, next.query, 12)
      .then((results) => {
        if (request === mentionRequest.current) setMentionResults(results);
      })
      .catch(() => {
        if (request === mentionRequest.current) setMentionResults([]);
      });
  }

  function completeMention(choice = mentions[activeMentionIndex]) {
    if (!choice || !mention) return;
    const path = choice.isDir ? `${choice.path}/` : choice.path;
    const next = applyMention(text, mention, path);
    updateText(next.text);
    setMention(null);
    setMentionResults([]);
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(next.caret, next.caret);
    });
  }

  function completeCommand(command = commands[activeCommand]) {
    if (!command) return;
    updateText(`/${command.name} `);
    setSuggestionsDismissed(false);
    requestAnimationFrame(() => textarea.current?.focus());
  }

  function runDesktopCommand(value: string): boolean {
    const command = desktopSlashCommand(value);
    if (!command) return false;
    updateText("");
    setImages([]);
    if (command === "new") void appStore.newSession(project.id);
    if (command === "model") {
      modelOpenedFromEditor.current = true;
      setModelOpen(true);
    }
    if (command === "login") requestSettingsPane("accounts");
    if (command === "settings" || command === "login") appStore.setSettingsOpen(true);
    if (command === "packages") appStore.setPackagesOpen(true);
    if (command === "export") void appStore.exportChat(project.id);
    if (command === "instructions") appStore.setContextFilesOpen(true);
    if (command === "shortcuts") appStore.setShortcutsOpen(true);
    if (command === "browser") dockStore.toggle("browser");
    return true;
  }

  function submit(behavior?: "prompt" | "steer" | "follow_up") {
    if (sessionChanging) return;
    if (!text.trim() && !images.length) return;
    if (!images.length && runDesktopCommand(text)) return;
    const interactiveCommand = !images.length
      ? interactiveSlashCommand(text, runtime.commands)
      : null;
    if (interactiveCommand) {
      appStore.showError(
        `/${interactiveCommand.name} is provided by Pi's terminal UI and is not available in Desktop yet.`,
      );
      return;
    }
    const mode = behavior ?? (runtime.isStreaming ? "steer" : "prompt");
    const value = text;
    const attachments = images;
    updateText("");
    setImages([]);
    setHistoryPosition(null);
    setMention(null);
    if (value.trim()) setHistory(rememberPrompt(project.id, value));
    void appStore.send(project.id, value, attachments, mode);
    requestAnimationFrame(() => textarea.current?.focus());
  }

  function recall(direction: "older" | "newer"): boolean {
    const next = stepHistory(history, historyPosition, direction);
    if (next === historyPosition) return direction === "older" && next !== null;
    setHistoryPosition(next);
    setText(next === null ? "" : history[next]);
    requestAnimationFrame(() => {
      const element = textarea.current;
      if (element) element.setSelectionRange(element.value.length, element.value.length);
    });
    return true;
  }

  function cycleThinking() {
    if (!canThink) return;
    const index = Math.max(0, THINKING_LEVELS.indexOf(thinking));
    void appStore.setThinking(project.id, THINKING_LEVELS[(index + 1) % THINKING_LEVELS.length]);
  }

  return (
    <div className="composer-wrap">
      {aboveWidgets.length > 0 && (
        <div className="extension-widget">
          {aboveWidgets.flatMap(([key, widget]) =>
            widget.lines.map((line) => <div key={`${key}:${line}`}>{line}</div>),
          )}
        </div>
      )}
      <div className="composer" data-streaming={runtime.isStreaming} data-dragging={dragging}>
        {dragging && (
          <div className="composer-drop-hint" aria-hidden>
            Drop images to attach · other files are added as @mentions
          </div>
        )}
        {images.length > 0 && (
          <div className="attachment-list">
            {images.map((path) => (
              <span key={path}>
                <ImagePlus size={13} /> {fileName(path)}
                <button
                  type="button"
                  aria-label={`Remove ${fileName(path)}`}
                  onClick={() => setImages((value) => value.filter((item) => item !== path))}
                >
                  <X size={12} />
                </button>
              </span>
            ))}
          </div>
        )}
        {commands.length > 0 && (
          <div className="command-suggestions" role="listbox" aria-label="Slash commands">
            {commands.map((command, index) => (
              <button
                type="button"
                role="option"
                aria-selected={index === activeCommand}
                data-active={index === activeCommand}
                key={command.name}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => completeCommand(command)}
              >
                <strong>
                  /{command.name}
                  {command.argumentHint && <small> {command.argumentHint}</small>}
                </strong>
                <span>{command.description}</span>
                {command.source === "builtin" && <em>CLI</em>}
              </button>
            ))}
          </div>
        )}
        {commands.length === 0 && mentions.length > 0 && (
          <div
            className="command-suggestions mention-suggestions"
            role="listbox"
            aria-label="Project files"
          >
            {mentions.map((result, index) => (
              <button
                type="button"
                role="option"
                aria-selected={index === activeMentionIndex}
                data-active={index === activeMentionIndex}
                key={result.path}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => completeMention(result)}
              >
                <strong>
                  {result.isDir ? <Folder size={12} /> : <FileIcon size={12} />}{" "}
                  {fileName(result.path)}
                </strong>
                <span>{result.path}</span>
              </button>
            ))}
          </div>
        )}
        <textarea
          ref={textarea}
          value={text}
          rows={1}
          spellCheck
          aria-label="Message Pi"
          disabled={sessionChanging}
          placeholder={
            sessionChanging
              ? runtime.sessionTransitionPending && !runtime.isSettled
                ? "> session change queued..."
                : "> opening session..."
              : runtime.isStreaming
                ? "> steer pi..."
                : "> ask pi, @mention files, or run /command..."
          }
          onChange={(event) => {
            updateText(event.target.value);
            setActiveCommand(0);
            setSuggestionsDismissed(false);
            setHistoryPosition(null);
            refreshMention(event.target.value, event.target.selectionStart);
          }}
          onPaste={(event) => {
            const files = [...event.clipboardData.files].filter((file) =>
              file.type.startsWith("image/"),
            );
            if (!files.length || event.clipboardData.getData("text/plain")) return;
            event.preventDefault();
            void pasteImages(files);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (commands.length > 0 && event.key === "ArrowDown") {
              event.preventDefault();
              setActiveCommand((index) => (index + 1) % commands.length);
              return;
            }
            if (commands.length > 0 && event.key === "ArrowUp") {
              event.preventDefault();
              setActiveCommand((index) => (index - 1 + commands.length) % commands.length);
              return;
            }
            if (commands.length > 0 && event.key === "Tab" && !event.shiftKey) {
              event.preventDefault();
              completeCommand();
              return;
            }
            if (commands.length > 0 && event.key === "Escape") {
              event.preventDefault();
              setSuggestionsDismissed(true);
              return;
            }
            if (mentions.length > 0) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const step = event.key === "ArrowDown" ? 1 : -1;
                setActiveMentionIndex(
                  (index) => (index + step + mentions.length) % mentions.length,
                );
                return;
              }
              if ((event.key === "Tab" && !event.shiftKey) || event.key === "Enter") {
                event.preventDefault();
                completeMention();
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setMention(null);
                setMentionResults([]);
                return;
              }
            }
            if (
              event.key === "ArrowUp" &&
              !event.shiftKey &&
              !event.altKey &&
              !event.ctrlKey &&
              (text === "" || historyPosition !== null) &&
              recall("older")
            ) {
              event.preventDefault();
              return;
            }
            if (
              event.key === "ArrowDown" &&
              historyPosition !== null &&
              !event.shiftKey &&
              recall("newer")
            ) {
              event.preventDefault();
              return;
            }
            if (event.key === "Escape" && runtime.isStreaming) {
              event.preventDefault();
              void appStore.abort(project.id);
              return;
            }
            if (event.key === "Tab" && event.shiftKey) {
              event.preventDefault();
              cycleThinking();
              return;
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              if (commands.length > 0 && !event.altKey) {
                completeCommand();
                return;
              }
              submit(event.altKey ? "follow_up" : undefined);
            }
          }}
        />
        <div className="composer-footer">
          <div className="composer-controls">
            <Button
              variant="ghost"
              size="compact"
              aria-label="Attach image"
              title="Attach image (or paste / drop)"
              onClick={() => void attachImages()}
            >
              <Paperclip size={15} />
            </Button>
            <DropdownMenu.Root
              open={modelOpen}
              onOpenChange={(open) => {
                if (open) modelOpenedFromEditor.current = false;
                setModelOpen(open);
              }}
            >
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  className="text-control model-control"
                  title="Choose account and model (Ctrl+L)"
                >
                  {model && <ProviderIcon provider={model.provider} size={12} />}
                  <AccountModelLabel projectId={project.id} model={model} />
                  <ChevronDown size={12} aria-hidden="true" />
                </button>
              </DropdownMenu.Trigger>
              <ExitPresence open={modelOpen}>
                <Suspense fallback={null}>
                  <ModelPicker
                    projectId={project.id}
                    models={runtime.models}
                    selected={model}
                    thinking={thinking}
                    onOpenChange={setModelOpen}
                    onCloseAutoFocus={(event) => {
                      // Opened from the editor: hand the caret back instead of the button.
                      if (!modelOpenedFromEditor.current) return;
                      event.preventDefault();
                      textarea.current?.focus();
                    }}
                  />
                </Suspense>
              </ExitPresence>
            </DropdownMenu.Root>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild disabled={!canThink}>
                <button
                  type="button"
                  className="text-control thinking-control"
                  aria-label={
                    canThink
                      ? `Thinking: ${thinkingLabel(thinking)}`
                      : "Thinking is not available for this model"
                  }
                  title={
                    canThink ? "Thinking level (Shift+Tab)" : "This model does not support thinking"
                  }
                >
                  <Lightbulb size={12} aria-hidden="true" />
                  <span>{canThink ? thinkingLabel(thinking) : "No thinking"}</span>
                  <ChevronDown size={12} aria-hidden="true" />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  className="menu-content thinking-menu"
                  side="top"
                  sideOffset={8}
                  align="start"
                >
                  <DropdownMenu.Label className="model-menu-label">Thinking</DropdownMenu.Label>
                  <DropdownMenu.RadioGroup
                    value={thinking}
                    onValueChange={(level) =>
                      void appStore.setThinking(project.id, level as ThinkingLevel)
                    }
                  >
                    {THINKING_LEVELS.map((level) => (
                      <DropdownMenu.RadioItem className="menu-item" value={level} key={level}>
                        {thinkingLabel(level)}
                        <DropdownMenu.ItemIndicator className="menu-item-check">
                          <Check size={12} aria-hidden="true" />
                        </DropdownMenu.ItemIndicator>
                      </DropdownMenu.RadioItem>
                    ))}
                  </DropdownMenu.RadioGroup>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
            {context != null && (
              <span className="context-usage" title="Estimated context usage">
                ctx:{context}%
              </span>
            )}
            {pending > 0 && <span className="queue-count">queue:{pending}</span>}
            {Object.entries(runtime.status).map(([key, status]) => (
              <span className="extension-status" key={key}>
                {status}
              </span>
            ))}
          </div>
          <div className="send-controls">
            {runtime.isStreaming && (
              <Button
                variant="ghost"
                size="compact"
                aria-label="Stop"
                title="Stop (Esc)"
                onClick={() => void appStore.abort(project.id)}
              >
                <CircleStop size={16} />
              </Button>
            )}
            <Button
              variant="primary"
              size="icon"
              aria-label={runtime.isStreaming ? "Steer Pi" : "Send message"}
              disabled={sessionChanging || (!text.trim() && !images.length)}
              onClick={() => submit()}
            >
              <ArrowUp size={16} />
            </Button>
          </div>
        </div>
        <div className="composer-hint">
          {sessionChanging
            ? sessionChangeLabel
            : `Enter ${runtime.isStreaming ? "steers" : "sends"} · Alt+Enter queues · Shift+Enter newline · ↑ history`}
        </div>
      </div>
      {belowWidgets.length > 0 && (
        <div className="extension-widget extension-widget-below">
          {belowWidgets.flatMap(([key, widget]) =>
            widget.lines.map((line) => <div key={`${key}:${line}`}>{line}</div>),
          )}
        </div>
      )}
      {Boolean(runtime.stats.tokens) && (
        <span className="token-total">
          {compactNumber(Number((runtime.stats.tokens as Record<string, unknown>).total ?? 0))}{" "}
          tokens
        </span>
      )}
    </div>
  );
}
