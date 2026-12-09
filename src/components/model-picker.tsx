import { Check, Search } from "lucide-react";
import { useMemo, useState } from "react";

import { AccountSwitcher } from "@/components/account-picker";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { PiModel } from "@/lib/types";
import { accountForProject, modelsForAccount, useAccounts } from "@/stores/accounts-store";
import { appStore } from "@/stores/app-store";

export function ModelPicker({
  open,
  onOpenChange,
  models,
  selected,
  onSelect,
  projectId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  models: PiModel[];
  selected?: PiModel;
  onSelect: (model: PiModel) => void;
  projectId?: string;
}) {
  const [query, setQuery] = useState("");
  const [showAllProviders, setShowAllProviders] = useState(false);
  const account = useAccounts((snapshot) =>
    projectId ? accountForProject(snapshot.data, projectId) : undefined,
  );
  const accountModels = useMemo(
    () => modelsForAccount(models, account, showAllProviders),
    [account, models, showAllProviders],
  );
  const scoped = accountModels.length !== models.length || showAllProviders;
  const filtered = useMemo(() => {
    const needle = query.toLowerCase().trim();
    return accountModels.filter((model) =>
      `${model.provider} ${model.name ?? model.id} ${model.id}`.toLowerCase().includes(needle),
    );
  }, [accountModels, query]);
  const groups = useMemo(() => {
    const result = new Map<string, PiModel[]>();
    for (const model of filtered) {
      result.set(model.provider, [...(result.get(model.provider) ?? []), model]);
    }
    return result;
  }, [filtered]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="picker-dialog">
        <DialogHeader>
          <DialogTitle>{projectId ? "Choose account and model" : "Choose model"}</DialogTitle>
        </DialogHeader>
        {projectId && (
          <AccountSwitcher
            projectId={projectId}
            onManage={() => {
              onOpenChange(false);
              appStore.setSettingsOpen(true);
            }}
          />
        )}
        <label className="picker-search">
          <Search size={14} />
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search models"
          />
        </label>
        <div className="picker-list">
          {[...groups.entries()].map(([provider, providerModels]) => (
            <section key={provider}>
              <h3>{provider}</h3>
              {providerModels.map((model) => {
                const active = selected?.provider === model.provider && selected?.id === model.id;
                return (
                  <button
                    type="button"
                    className="model-row"
                    data-active={active}
                    key={`${model.provider}/${model.id}`}
                    onClick={() => {
                      onSelect(model);
                      onOpenChange(false);
                    }}
                  >
                    <span>
                      <strong>{model.name ?? model.id}</strong>
                      <small>{model.id}</small>
                    </span>
                    {model.contextWindow && (
                      <small>{Math.round(model.contextWindow / 1000)}k</small>
                    )}
                    {active && <Check size={14} />}
                  </button>
                );
              })}
            </section>
          ))}
          {!filtered.length && (
            <div className="picker-empty">
              {models.length ? "No matching models" : "Pi has not reported any models yet"}
            </div>
          )}
          {scoped && account?.providerName && (
            <button
              type="button"
              className="picker-scope-toggle"
              onClick={() => setShowAllProviders((value) => !value)}
            >
              <span aria-hidden="true">{showAllProviders ? "-" : "+"}</span>
              {showAllProviders
                ? `Only ${account.providerName} models`
                : "Show models from other providers"}
            </button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
