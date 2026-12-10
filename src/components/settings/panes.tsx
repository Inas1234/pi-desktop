import { open } from "@tauri-apps/plugin-dialog";
import { Boxes, Check, ChevronDown, Copy, FileText, Trash2, TriangleAlert } from "lucide-react";
import { useId, useState } from "react";

import { ProviderIcon } from "@/components/provider-icon";
import { PaneHeader, SettingRow } from "@/components/settings/pane";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { desktop } from "@/lib/bridge";
import { runtimeHeadline, runtimeName } from "@/lib/runtime";
import type {
  AppSettings,
  PiEnvironmentReport,
  ProjectRecord,
  ProviderCredentialStatus,
  Theme,
} from "@/lib/types";
import { appStore } from "@/stores/app-store";

const THEMES: Theme[] = ["system", "light", "dark"];

export function GeneralPane({ settings }: { settings: AppSettings }) {
  const themeLabel = useId();
  return (
    <section className="settings-section">
      <PaneHeader
        title="General"
        description="How Pi Desktop looks and what the transcript shows."
      />
      <SettingRow label="Theme" labelId={themeLabel} hint="Follow Windows or choose a fixed theme.">
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset cannot sit in this flex row. */}
        <div className="theme-segment" role="group" aria-labelledby={themeLabel}>
          {THEMES.map((theme) => (
            <button
              type="button"
              aria-pressed={settings.theme === theme}
              data-active={settings.theme === theme}
              key={theme}
              onClick={() => void appStore.updateSettings({ theme })}
            >
              {theme}
            </button>
          ))}
        </div>
      </SettingRow>
      <SettingRow label="Show reasoning" hint="Reasoning stays collapsed in the transcript.">
        <Switch
          aria-label="Show reasoning"
          checked={settings.showReasoning}
          onCheckedChange={(showReasoning) => void appStore.updateSettings({ showReasoning })}
        />
      </SettingRow>
    </section>
  );
}

export function RuntimePane({
  settings,
  environment,
}: {
  settings: AppSettings;
  environment: PiEnvironmentReport | null;
}) {
  async function choosePi() {
    const selected = await open({
      multiple: false,
      directory: false,
      title: "Choose pi.cmd or pi.exe",
      filters: [{ name: "Executable", extensions: ["cmd", "exe", "bat"] }],
    });
    if (typeof selected === "string") void appStore.updateSettings({ piPath: selected });
  }

  return (
    <section className="settings-section">
      <PaneHeader
        title="Pi runtime"
        description="The Pi CLI installed on this computer. Pi Desktop starts it once per project."
      />
      <div
        className="runtime-report"
        data-ok={Boolean(environment?.compatible && environment.validated)}
      >
        <span className="status-icon" aria-hidden="true">
          {environment?.compatible && environment.validated ? (
            <Check size={13} />
          ) : (
            <TriangleAlert size={13} />
          )}
        </span>
        <span>
          <strong>{runtimeHeadline(environment)}</strong>
          {environment?.message && <small>{environment.message}</small>}
          <code>{environment?.path ?? "Not found on PATH"}</code>
        </span>
      </div>
      <SettingRow
        label="Executable"
        hint={
          settings.piPath ? "Using the executable you chose." : "Using the first pi found on PATH."
        }
      >
        <span className="setting-controls">
          {settings.piPath && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void appStore.updateSettings({ piPath: null })}
            >
              Use PATH
            </Button>
          )}
          <Button size="sm" onClick={() => void choosePi()}>
            Choose executable
          </Button>
        </span>
      </SettingRow>
      <SettingRow
        label="Idle process timeout"
        hint="Settled Pi processes stop after this many minutes."
      >
        <input
          className="number-input"
          type="number"
          aria-label="Idle process timeout in minutes"
          min={1}
          max={120}
          value={settings.idleTimeoutMinutes}
          onChange={(event) =>
            void appStore.updateSettings({ idleTimeoutMinutes: Number(event.target.value) })
          }
        />
      </SettingRow>
    </section>
  );
}

export function ProjectPane({ project }: { project: ProjectRecord | undefined }) {
  if (!project) {
    return (
      <section className="settings-section">
        <PaneHeader
          title="Project"
          description="Trust, packages and instructions for the project you have open."
        />
        <p className="settings-empty">
          No project is open. Add or select one in the sidebar to change its settings here.
        </p>
      </section>
    );
  }
  return (
    <section className="settings-section">
      <PaneHeader title={project.name} description={project.path} />
      <SettingRow
        label="Trust this project"
        hint={
          project.trusted
            ? "Project-local Pi settings and extensions may load."
            : "Project-local Pi settings and extensions are disabled."
        }
      >
        <Switch
          aria-label="Trust this project"
          checked={project.trusted}
          onCheckedChange={(trusted) =>
            void desktop
              .updateProjectTrust(project.id, trusted)
              .then((updated) => appStore.updateProject(updated))
          }
        />
      </SettingRow>
      <SettingRow label="Pi packages" hint="Manage user and project extensions through Pi.">
        <Button
          size="sm"
          onClick={() => {
            appStore.setSettingsOpen(false);
            appStore.setPackagesOpen(true);
          }}
        >
          <Boxes size={14} aria-hidden="true" /> Manage packages
        </Button>
      </SettingRow>
      <SettingRow
        label="Project instructions"
        hint="View and edit AGENTS.md and other context files Pi loads."
      >
        <Button
          size="sm"
          onClick={() => {
            appStore.setSettingsOpen(false);
            appStore.setContextFilesOpen(true);
          }}
        >
          <FileText size={14} aria-hidden="true" /> Edit instructions
        </Button>
      </SettingRow>
      <SettingRow
        label="Remove from Pi Desktop"
        hint="Takes the project out of the sidebar. Sessions and files are not deleted."
      >
        <Button
          className="danger-text"
          size="sm"
          onClick={() => {
            if (
              confirm(`Remove ${project.name} from Pi Desktop? Sessions and files are not deleted.`)
            )
              void appStore.removeProject(project.id);
          }}
        >
          <Trash2 size={14} aria-hidden="true" /> Remove project
        </Button>
      </SettingRow>
    </section>
  );
}

function credentialSource(provider: ProviderCredentialStatus): string {
  if (provider.configuredInPi) return "Pi auth";
  return provider.configuredInApp ? "App key" : "Not set";
}

export function KeysPane({ providers }: { providers: ProviderCredentialStatus[] }) {
  const [providerId, setProviderId] = useState<string | null>(null);
  const [secret, setSecret] = useState("");
  const fieldId = useId();

  return (
    <section className="settings-section">
      <PaneHeader
        title="API keys"
        description="Keys for the Pi default account, kept in Windows Credential Manager and passed only to Pi."
      />
      {providers.length === 0 && (
        <p className="settings-empty">Pi Desktop has not loaded the provider list yet.</p>
      )}
      <div className="provider-list">
        {providers.map((provider) => {
          const expanded = providerId === provider.id;
          return (
            <div className="provider-row" key={provider.id}>
              <button
                type="button"
                className="provider-summary"
                aria-expanded={expanded}
                onClick={() => {
                  setProviderId(expanded ? null : provider.id);
                  setSecret("");
                }}
              >
                <span className="provider-icon">
                  <ProviderIcon provider={provider.id} size={13} />
                </span>
                <span>
                  <strong>{provider.name}</strong>
                  <small>{provider.environmentVariable}</small>
                </span>
                <span
                  className="credential-source"
                  data-set={provider.configuredInApp || provider.configuredInPi}
                >
                  {credentialSource(provider)}
                </span>
                <ChevronDown className="provider-chevron" size={12} aria-hidden="true" />
              </button>
              {expanded && (
                <form
                  className="credential-editor"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!secret.trim()) return;
                    void appStore.setProviderKey(provider.id, secret);
                    setSecret("");
                  }}
                >
                  {provider.configuredInPi && (
                    <p>Pi-managed credentials take precedence over this environment key.</p>
                  )}
                  <label htmlFor={fieldId}>{provider.name} API key</label>
                  <input
                    id={fieldId}
                    className="field-input"
                    type="password"
                    autoComplete="off"
                    value={secret}
                    onChange={(event) => setSecret(event.target.value)}
                    placeholder="Paste API key"
                  />
                  <div>
                    {provider.configuredInApp && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void appStore.deleteProviderKey(provider.id)}
                      >
                        Delete app key
                      </Button>
                    )}
                    <Button size="sm" type="submit" disabled={!secret.trim()} variant="primary">
                      Save key
                    </Button>
                  </div>
                </form>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function AboutPane({ environment }: { environment: PiEnvironmentReport | null }) {
  const [copied, setCopied] = useState(false);
  return (
    <section className="settings-section">
      <PaneHeader
        title="About"
        description="Version details, and a summary to paste into a bug report."
      />
      <SettingRow
        label={`Pi Desktop ${__APP_VERSION__}`}
        hint="Windows x64 · any Pi 0.16+; validated with 0.80.x and 1.0–1.8"
      />
      <SettingRow
        label="Diagnostics"
        hint="App version, runtime version and compatibility. No keys or paths."
      >
        <Button
          size="sm"
          onClick={() => {
            const diagnostics = [
              `Pi Desktop ${__APP_VERSION__}`,
              `Runtime: ${runtimeName(environment)} ${environment?.version ?? "not found"}`,
              `Runtime status: ${environment?.status ?? "unknown"}`,
              `Compatible: ${environment?.compatible ? "yes" : "no"}`,
              `Validated: ${environment?.validated ? "yes" : "no"}`,
            ].join("\n");
            void navigator.clipboard.writeText(diagnostics);
            setCopied(true);
          }}
        >
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          {copied ? "Copied" : "Copy diagnostics"}
        </Button>
      </SettingRow>
    </section>
  );
}
