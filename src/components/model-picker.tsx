import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronRight, Image, Lightbulb, Search } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";

import { AccountSwitcher } from "@/components/account-picker";
import { ProviderIcon } from "@/components/provider-icon";
import { requestSettingsPane } from "@/components/settings/pane-request";
import {
  compactTokens,
  formatCost,
  modelDetails,
  providerName,
  supportsThinking,
  THINKING_LEVELS,
  thinkingLabel,
} from "@/lib/models";
import type { PiModel, ThinkingLevel } from "@/lib/types";
import { accountForProject, modelsForAccount, useAccounts } from "@/stores/accounts-store";
import { appStore } from "@/stores/app-store";

const ITEM_SELECTOR = '[role="menuitem"]:not([data-disabled])';

/**
 * The model menu's content. Render it inside the `DropdownMenu.Root` that owns the
 * composer's model control; it is loaded lazily, so the root and trigger live there.
 */
export function ModelPicker({
  projectId,
  models,
  selected,
  thinking,
  onOpenChange,
  onCloseAutoFocus,
}: {
  projectId: string;
  models: PiModel[];
  selected?: PiModel;
  thinking: ThinkingLevel;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const [query, setQuery] = useState("");
  const [showAllProviders, setShowAllProviders] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const account = useAccounts((snapshot) => accountForProject(snapshot.data, projectId));
  const accountModels = useMemo(
    () => modelsForAccount(models, account, showAllProviders),
    [account, models, showAllProviders],
  );
  const scoped = accountModels.length !== models.length || showAllProviders;
  const filtered = useMemo(() => {
    const needle = query.toLowerCase().trim();
    return accountModels.filter((model) =>
      `${model.provider} ${providerName(model.provider)} ${model.name ?? model.id} ${model.id}`
        .toLowerCase()
        .includes(needle),
    );
  }, [accountModels, query]);
  const groups = useMemo(() => {
    const result = new Map<string, PiModel[]>();
    for (const model of filtered) {
      result.set(model.provider, [...(result.get(model.provider) ?? []), model]);
    }
    return [...result.entries()];
  }, [filtered]);

  // Radix focuses the menu itself when it opens; the search box is the useful place to start.
  useEffect(() => {
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const isSelected = (model: PiModel) =>
    selected?.provider === model.provider && selected?.id === model.id;

  function choose(model: PiModel) {
    onOpenChange(false);
    if (!isSelected(model)) void appStore.setModel(projectId, model.provider, model.id);
  }

  async function chooseThinking(model: PiModel, level: ThinkingLevel) {
    if (!isSelected(model)) await appStore.setModel(projectId, model.provider, model.id);
    await appStore.setThinking(projectId, level);
  }

  function focusFirstModel() {
    list.current?.querySelector<HTMLElement>(ITEM_SELECTOR)?.focus();
  }

  /** Keys pressed on a row keep editing the search, in place of Radix's typeahead. */
  function redirectTyping(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (target.closest("[data-radix-menu-content]") !== event.currentTarget) return;
    if (event.key === "ArrowUp" && target === list.current?.querySelector(ITEM_SELECTOR)) {
      event.preventDefault();
      input.current?.focus();
      return;
    }
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.key === "Backspace") {
      event.preventDefault();
      setQuery((value) => value.slice(0, -1));
      input.current?.focus();
    } else if (event.key.length === 1 && event.key !== " ") {
      event.preventDefault();
      setQuery((value) => value + event.key);
      input.current?.focus();
    }
  }

  /** The account rows are plain buttons: give them Tab and arrow keys inside the menu. */
  function navigateAccounts(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const buttons = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    ];
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    const next = buttons[index + (event.key === "ArrowDown" ? 1 : -1)];
    if (next) next.focus();
    else if (event.key === "ArrowDown") focusFirstModel();
    else input.current?.focus();
  }

  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        className="menu-content model-menu"
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={8}
        onCloseAutoFocus={onCloseAutoFocus}
        onKeyDown={redirectTyping}
      >
        <label className="model-menu-search">
          <Search size={13} aria-hidden="true" />
          <input
            ref={input}
            value={query}
            aria-label="Search models"
            placeholder="Search models"
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              // Nothing typed here may reach the menu's typeahead or its Tab handling.
              event.stopPropagation();
              if (event.key === "ArrowDown") {
                event.preventDefault();
                focusFirstModel();
              } else if (event.key === "Enter" && query.trim() && filtered[0]) {
                event.preventDefault();
                choose(filtered[0]);
              }
            }}
          />
        </label>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: keyboard routing for the buttons inside. */}
        <div onKeyDown={navigateAccounts}>
          <AccountSwitcher
            projectId={projectId}
            onManage={() => {
              onOpenChange(false);
              requestSettingsPane("accounts");
              appStore.setSettingsOpen(true);
            }}
          />
        </div>
        <div className="model-menu-list" ref={list}>
          {groups.map(([provider, providerModels]) => (
            <DropdownMenu.Group key={provider}>
              <DropdownMenu.Label className="model-menu-label">
                {providerName(provider)}
              </DropdownMenu.Label>
              {providerModels.map((model) => (
                <ModelRow
                  key={`${model.provider}/${model.id}`}
                  model={model}
                  active={isSelected(model)}
                  thinking={thinking}
                  onChoose={() => choose(model)}
                  onChooseThinking={(level) => void chooseThinking(model, level)}
                />
              ))}
            </DropdownMenu.Group>
          ))}
          {!filtered.length && (
            <p className="model-menu-empty">
              {!models.length
                ? "Pi has not reported any models yet."
                : !accountModels.length
                  ? `Pi reports no ${account?.providerName ?? "matching"} models for this account.`
                  : `No models match “${query.trim()}”.`}
            </p>
          )}
        </div>
        {scoped && account?.providerName && (
          <DropdownMenu.Item
            className="menu-item model-menu-scope"
            onSelect={(event) => {
              event.preventDefault();
              setShowAllProviders((value) => !value);
            }}
          >
            {showAllProviders
              ? `Only ${account.providerName} models`
              : "Show models from other providers"}
          </DropdownMenu.Item>
        )}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  );
}

function ModelRow({
  model,
  active,
  thinking,
  onChoose,
  onChooseThinking,
}: {
  model: PiModel;
  active: boolean;
  thinking: ThinkingLevel;
  onChoose: () => void;
  onChooseThinking: (level: ThinkingLevel) => void;
}) {
  const details = modelDetails(model);
  const name = model.name ?? model.id;
  const reasons = model.reasoning === true;
  const seesImages = details.input.includes("image");
  const hints = [
    reasons && "thinking",
    seesImages && "image input",
    details.contextWindow && `${compactTokens(details.contextWindow)} context`,
    active && "current model",
  ].filter(Boolean);

  return (
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger
        className="menu-item model-item"
        data-active={active}
        textValue={name}
        onClick={(event) => {
          // A click picks the model instead of pinning the submenu open.
          event.preventDefault();
          onChoose();
        }}
        onKeyDown={(event) => {
          // Enter picks the model; the right arrow opens its options.
          if (event.key === "Enter") {
            event.preventDefault();
            onChoose();
          }
        }}
      >
        <ProviderIcon provider={model.provider} />
        <span className="model-item-name">{name}</span>
        {hints.length > 0 && <span className="sr-only">, {hints.join(", ")}</span>}
        <span className="model-item-hints" aria-hidden="true">
          {reasons && (
            <span data-hint="thinking" title="Supports thinking">
              <Lightbulb size={12} />
            </span>
          )}
          {seesImages && (
            <span data-hint="image" title="Accepts images">
              <Image size={12} />
            </span>
          )}
          {details.contextWindow && (
            <span className="model-item-context" title="Context window">
              {compactTokens(details.contextWindow)}
            </span>
          )}
        </span>
        <span className="model-item-check" aria-hidden="true">
          {active && <Check size={12} />}
        </span>
        <ChevronRight className="model-item-more" size={12} aria-hidden="true" />
      </DropdownMenu.SubTrigger>
      <DropdownMenu.Portal>
        <DropdownMenu.SubContent
          className="menu-content model-submenu"
          sideOffset={6}
          collisionPadding={8}
        >
          {supportsThinking(model) && (
            <>
              <DropdownMenu.Label className="model-menu-label">Thinking</DropdownMenu.Label>
              <DropdownMenu.RadioGroup
                value={active ? thinking : ""}
                onValueChange={(value) => onChooseThinking(value as ThinkingLevel)}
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
              <DropdownMenu.Separator className="menu-separator" />
            </>
          )}
          <dl className="model-details">
            <div>
              <dt>Model</dt>
              <dd>{model.id}</dd>
            </div>
            <div>
              <dt>Provider</dt>
              <dd>{providerName(model.provider)}</dd>
            </div>
            {details.contextWindow && (
              <div>
                <dt>Context</dt>
                <dd>{details.contextWindow.toLocaleString("en-US")} tokens</dd>
              </div>
            )}
            {details.maxTokens && (
              <div>
                <dt>Max output</dt>
                <dd>{details.maxTokens.toLocaleString("en-US")} tokens</dd>
              </div>
            )}
            {details.input.length > 0 && (
              <div>
                <dt>Input</dt>
                <dd>{details.input.join(", ")}</dd>
              </div>
            )}
            {details.costInput != null && details.costOutput != null && (
              <div>
                <dt>Cost per 1M</dt>
                <dd>
                  {details.costInput === 0 && details.costOutput === 0
                    ? "Free"
                    : `${formatCost(details.costInput)} in, ${formatCost(details.costOutput)} out`}
                </dd>
              </div>
            )}
          </dl>
        </DropdownMenu.SubContent>
      </DropdownMenu.Portal>
    </DropdownMenu.Sub>
  );
}
