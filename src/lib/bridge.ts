import { Channel, invoke, isTauri } from "@tauri-apps/api/core";

import type { ArtifactFile } from "@/lib/artifacts";
import type {
  AccountsState,
  AppEvent,
  AppSettings,
  BootstrapState,
  BrowserEvent,
  BrowserSnapshot,
  BrowserUiCommand,
  ChangesReport,
  ConnectorChangeResult,
  ConnectorInput,
  ConnectorRecord,
  FileDiff,
  LoginEvent,
  NewAccountRequest,
  PackageCatalogPage,
  PackageCatalogQuery,
  PackageOperationRequest,
  PackageOperationResult,
  PackageProgress,
  PackageScope,
  PiEnvironmentReport,
  PiModel,
  PiPackageRecord,
  PiUpdateReport,
  ProjectFile,
  ProjectRecord,
  ProviderCredentialStatus,
  SavedProjectFile,
  SessionPage,
  SessionSummary,
  TerminalEvent,
  TerminalInfo,
  TerminalShell,
  TerminalShellOption,
} from "@/lib/types";

export type EventHandler = (event: AppEvent) => void;

const previewBootstrap: BootstrapState = {
  settings: {
    theme: "system",
    idleTimeoutMinutes: 10,
    sidebarCollapsed: false,
    piPath: null,
    activeProjectId: null,
    showReasoning: true,
    notifyOnCompletion: true,
    minimizeToTray: false,
    quickEntryShortcut: "Ctrl+Alt+P",
  },
  projects: [],
  environment: {
    status: "preview",
    path: null,
    version: null,
    compatible: false,
    validated: false,
    nodePath: null,
    message: "Run through Tauri to connect to Pi.",
  },
  providers: [],
  dismissedNotificationKeys: [],
  cachedCommandCatalogs: {},
  cachedSessionSummaries: {},
  startupWarning: null,
};

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) throw new Error("This action is available in the desktop app");
  return invoke<T>(command, args);
}

export const desktop = {
  async initialize(onEvent: EventHandler): Promise<BootstrapState> {
    if (!isTauri()) return previewBootstrap;
    const channel = new Channel<AppEvent>();
    channel.onmessage = onEvent;
    return invoke<BootstrapState>("initialize", { onEvent: channel });
  },
  diagnosePi: () => call<PiEnvironmentReport>("diagnose_pi"),
  addProject: (path: string, trusted: boolean) =>
    call<ProjectRecord>("add_project", { path, trusted }),
  removeProject: (projectId: string) => call<void>("remove_project", { projectId }),
  updateProjectTrust: (projectId: string, trusted: boolean) =>
    call<ProjectRecord>("update_project_trust", { projectId, trusted }),
  activateProject: (projectId: string) => call<void>("activate_project", { projectId }),
  restartProject: (projectId: string) => call<void>("restart_project", { projectId }),
  stopProject: (projectId: string) => call<void>("stop_project", { projectId }),
  listSessions: (projectId: string, query?: string) =>
    call<SessionSummary[]>("list_sessions", { projectId, query: query || null }),
  openSession: (projectId: string, sessionPath: string) =>
    call<void>("open_session", { projectId, sessionPath }),
  newSession: (projectId: string) => call<void>("new_session", { projectId }),
  renameSession: (projectId: string, name: string) =>
    call<void>("rename_session", { projectId, name }),
  trashSession: (projectId: string, sessionPath: string) =>
    call<void>("trash_session", { projectId, sessionPath }),
  loadSessionPage: (projectId: string, before: string | null, limit = 100, sessionPath?: string) =>
    call<SessionPage>("load_session_page", {
      projectId,
      sessionPath: sessionPath ?? null,
      before,
      limit,
    }),
  sendPrompt: (projectId: string, text: string, attachments: string[]) =>
    call<void>("send_prompt", { projectId, text, images: attachments.map((path) => ({ path })) }),
  steer: (projectId: string, text: string, attachments: string[]) =>
    call<void>("steer", { projectId, text, images: attachments.map((path) => ({ path })) }),
  followUp: (projectId: string, text: string, attachments: string[]) =>
    call<void>("follow_up", { projectId, text, images: attachments.map((path) => ({ path })) }),
  abort: (projectId: string) => call<void>("abort", { projectId }),
  listModels: (projectId: string) => call<PiModel[]>("list_models", { projectId }),
  setModel: (projectId: string, provider: string, modelId: string) =>
    call<void>("set_model", { projectId, provider, modelId }),
  setThinkingLevel: (projectId: string, level: string) =>
    call<void>("set_thinking_level", { projectId, level }),
  respondExtensionUI: (projectId: string, requestId: string, response: unknown) =>
    call<void>("respond_extension_ui", { projectId, requestId, response }),
  listPiPackages: (projectId: string) => call<PiPackageRecord[]>("list_pi_packages", { projectId }),
  browsePiPackageCatalog: (query: PackageCatalogQuery) =>
    call<PackageCatalogPage>("browse_pi_package_catalog", { query }),
  async runPiPackageOperation(
    projectId: string,
    request: PackageOperationRequest,
    onProgress: (progress: PackageProgress) => void,
  ) {
    if (!isTauri()) throw new Error("This action is available in the desktop app");
    const channel = new Channel<PackageProgress>();
    channel.onmessage = onProgress;
    return invoke<PackageOperationResult>("run_pi_package_operation", {
      projectId,
      request,
      onProgress: channel,
    });
  },
  checkPiUpdate: () => call<PiUpdateReport>("check_pi_update"),
  cancelPiPackageOperation: (operationId: string) =>
    call<boolean>("cancel_pi_package_operation", { operationId }),
  reloadPiResources: (projectId: string) => call<string[]>("reload_pi_resources", { projectId }),
  openPiPackageConfig: (projectId: string, scope: PackageScope) =>
    call<void>("open_pi_package_config", { projectId, scope }),
  listProviderCredentials: () => call<ProviderCredentialStatus[]>("list_provider_credentials"),
  setProviderKey: (providerId: string, secret: string) =>
    call<ProviderCredentialStatus[]>("set_provider_key", { providerId, secret }),
  deleteProviderKey: (providerId: string) =>
    call<ProviderCredentialStatus[]>("delete_provider_key", { providerId }),
  dismissNotification: (key: string) => call<void>("dismiss_notification", { key }),
  getSettings: () => call<AppSettings>("get_settings"),
  updateSettings: (patch: Partial<AppSettings>) => call<AppSettings>("update_settings", { patch }),
  listAccounts: () => call<AccountsState>("list_accounts"),
  addAccount: (request: NewAccountRequest, secret: string | null) =>
    call<AccountsState>("add_account", { request, secret }),
  renameAccount: (accountId: string, label: string) =>
    call<AccountsState>("rename_account", { accountId, label }),
  removeAccount: (accountId: string) => call<AccountsState>("remove_account", { accountId }),
  setAccountKey: (accountId: string, secret: string) =>
    call<AccountsState>("set_account_key", { accountId, secret }),
  setDefaultAccount: (accountId: string) =>
    call<AccountsState>("set_default_account", { accountId }),
  /**
   * Runs Pi's sign-in for an account without a console window. `provider` is required for the
   * Pi default account. Resolves with fresh account state when sign-in finishes.
   */
  async startAccountLogin(
    accountId: string,
    provider: string | null,
    onEvent: (event: LoginEvent) => void,
  ) {
    if (!isTauri()) throw new Error("Sign-in is available in the desktop app");
    const channel = new Channel<LoginEvent>();
    channel.onmessage = onEvent;
    return invoke<AccountsState>("start_account_login", { accountId, provider, onEvent: channel });
  },
  answerAccountLogin: (accountId: string, promptId: number, value: string) =>
    call<void>("answer_account_login", { accountId, promptId, value }),
  cancelAccountLogin: (accountId: string) => call<void>("cancel_account_login", { accountId }),
  setProjectAccount: (projectId: string, accountId: string) =>
    call<AccountsState>("set_project_account", { projectId, accountId }),
  listConnectors: () => call<ConnectorRecord[]>("list_connectors"),
  saveConnector: (input: ConnectorInput) =>
    call<ConnectorChangeResult>("save_connector", { input }),
  deleteConnector: (connectorId: string) =>
    call<ConnectorChangeResult>("delete_connector", { connectorId }),
  setConnectorEnabled: (connectorId: string, enabled: boolean) =>
    call<ConnectorChangeResult>("set_connector_enabled", { connectorId, enabled }),
  importConnectors: (document: string) =>
    call<ConnectorChangeResult>("import_connectors", { document }),
  reloadConnectors: () => call<ConnectorChangeResult>("reload_connectors"),
  listChanges: (projectId: string) => call<ChangesReport>("list_changes", { projectId }),
  fileDiff: (projectId: string, path: string) => call<FileDiff>("file_diff", { projectId, path }),
  discardFileChange: (projectId: string, path: string) =>
    call<void>("discard_file_change", { projectId, path }),
  openChangedFile: (projectId: string, path: string) =>
    call<void>("open_changed_file", { projectId, path }),
  readProjectFile: (projectId: string, path: string) =>
    call<ProjectFile>("read_project_file", { projectId, path }),
  readProjectImage: (projectId: string, path: string) =>
    call<ArrayBuffer>("read_project_image", { projectId, path }),
  writeProjectFile: (
    projectId: string,
    path: string,
    content: string,
    expectedModifiedMs: number,
  ) =>
    call<SavedProjectFile>("write_project_file", { projectId, path, content, expectedModifiedMs }),
  setUnsavedEdits: (unsaved: boolean) => call<void>("set_unsaved_edits", { unsaved }),
  listTerminalShells: () => call<TerminalShellOption[]>("list_terminal_shells"),
  async openTerminal(
    projectId: string,
    shell: TerminalShell | null,
    size: { cols: number; rows: number },
    onEvent: (event: TerminalEvent) => void,
  ) {
    if (!isTauri()) throw new Error("The terminal is available in the desktop app");
    const channel = new Channel<TerminalEvent>();
    channel.onmessage = onEvent;
    return invoke<TerminalInfo>("open_terminal", {
      projectId,
      shell,
      cols: size.cols,
      rows: size.rows,
      onEvent: channel,
    });
  },
  writeTerminal: (terminalId: string, data: string) =>
    call<void>("write_terminal", { terminalId, data }),
  resizeTerminal: (terminalId: string, cols: number, rows: number) =>
    call<void>("resize_terminal", { terminalId, cols, rows }),
  closeTerminal: (terminalId: string) => call<void>("close_terminal", { terminalId }),
  async browserSubscribe(onEvent: (event: BrowserEvent) => void): Promise<BrowserSnapshot | null> {
    if (!isTauri()) return null;
    const channel = new Channel<BrowserEvent>();
    channel.onmessage = onEvent;
    return invoke<BrowserSnapshot>("browser_subscribe", { onEvent: channel });
  },
  browserCommand: (command: BrowserUiCommand) =>
    call<BrowserSnapshot>("browser_command", { command }),
  stageArtifact: (request: { content: string; allowScripts: boolean; scriptSrc: string | null }) =>
    call<string>("stage_artifact", { request }),
  releaseArtifact: (token: string) => call<void>("release_artifact", { token }),
  readArtifactFile: (projectId: string, path: string) =>
    call<ArtifactFile>("read_artifact_file", { projectId, path }),
  saveArtifact: (content: string, fileName: string, extension: string) =>
    call<string | null>("save_artifact", { content, fileName, extension }),
  openArtifactExternal: (content: string, extension: string) =>
    call<void>("open_artifact_external", { content, extension }),
};
