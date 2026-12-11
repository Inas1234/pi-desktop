export type Theme = "light" | "dark" | "system";

export interface AppSettings {
  theme: Theme;
  idleTimeoutMinutes: number;
  sidebarCollapsed: boolean;
  piPath: string | null;
  activeProjectId: string | null;
  showReasoning: boolean;
  /** Rust always sends these; optional so older fixtures and payloads stay valid. */
  notifyOnCompletion?: boolean;
  minimizeToTray?: boolean;
  quickEntryShortcut?: string;
  /** Default shell for new terminal tabs. Older configs omit it. */
  terminalShell?: TerminalShell;
}

export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  trusted: boolean;
  activeSession: string | null;
  createdAt: string;
  lastOpenedAt: string;
}

export interface PiEnvironmentReport {
  status: string;
  /** `pi` or `oh-my-pi`; absent from older backends. */
  runtime?: string;
  path: string | null;
  version: string | null;
  /** Pi Desktop can start and chat with this runtime. */
  compatible: boolean;
  /** The version is one this build was validated with; an unvalidated Pi runs with a warning. */
  validated: boolean;
  nodePath: string | null;
  message: string;
}

export interface ProviderCredentialStatus {
  id: string;
  name: string;
  environmentVariable: string;
  configuredInApp: boolean;
  configuredInPi: boolean;
  effectiveSource: string;
}

export interface BootstrapState {
  settings: AppSettings;
  projects: ProjectRecord[];
  environment: PiEnvironmentReport;
  providers: ProviderCredentialStatus[];
  dismissedNotificationKeys: string[];
  cachedCommandCatalogs: Record<string, PiCommand[]>;
  cachedSessionSummaries: Record<string, SessionSummary[]>;
  chatMarks?: Record<string, ChatMarks>;
  startupWarning: string | null;
}

export interface SessionSummary {
  id: string;
  path: string;
  name: string | null;
  preview: string | null;
  messageCount: number;
  updatedAt: string;
  isActive: boolean;
}

export interface SessionPage {
  messages: PiMessage[];
  cursor: string | null;
  hasOlder: boolean;
}

export interface PiModel {
  id: string;
  name?: string;
  provider: string;
  contextWindow?: number;
  reasoning?: boolean;
  [key: string]: unknown;
}

export interface PiSessionState {
  model?: PiModel;
  thinkingLevel?: ThinkingLevel;
  isStreaming?: boolean;
  isCompacting?: boolean;
  sessionFile?: string;
  sessionId?: string;
  sessionName?: string;
  messageCount?: number;
  pendingMessageCount?: number;
  [key: string]: unknown;
}

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface PiContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
  [key: string]: unknown;
}

export interface PiMessage {
  id?: string;
  role?: string;
  content?: string | PiContentBlock[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  timestamp?: number | string;
  [key: string]: unknown;
}

export type TranscriptItem = MessageItem | ToolItem | CustomItem | NoticeItem;

export interface MessageItem {
  id: string;
  type: "message";
  role: "user" | "assistant";
  text: string;
  reasoning: string;
  complete: boolean;
  timestamp?: number | string;
  /** Bounded, untrusted provider error for a turn Pi stopped with `stopReason: "error"`. */
  error?: string;
  /** Recovery hint shown with `error`, such as running /login after an auth failure. */
  errorHint?: string;
  /** Files attached to a user prompt; Rust moves their inlined text out before IPC. */
  attachments?: MessageAttachment[];
}

export interface MessageAttachment {
  /** The path as it was attached, usually absolute. */
  name: string;
}

export interface ToolItem {
  id: string;
  type: "tool";
  name: string;
  args: unknown;
  output: string;
  status: "running" | "success" | "error";
  isError: boolean;
  details: unknown | null;
  detailsTruncated: boolean;
  argsTruncated: boolean;
}

export interface CustomItem {
  id: string;
  type: "custom";
  label: string;
  text: string;
  details: unknown | null;
  detailsTruncated: boolean;
  complete: boolean;
  timestamp?: number | string;
}

export interface NoticeItem {
  id: string;
  type: "notice";
  tone: "info" | "warning" | "error";
  text: string;
}

export interface ExtensionUIRequest {
  type: "extension_ui_request";
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
  [key: string]: unknown;
}

export interface ExtensionNotification {
  id: string;
  key: string;
  message: string;
  tone: "info" | "warning" | "error";
}

export interface ExtensionWidget {
  lines: string[];
  placement: "aboveEditor" | "belowEditor";
}

interface EventBase {
  seq: number;
  projectId: string;
  sessionId?: string;
}

export type AppEvent = EventBase &
  (
    | { type: "connection"; state: string; message?: string | null }
    | {
        type: "snapshot";
        state: PiSessionState;
        messages: PiMessage[];
        models: PiModel[];
        commands: PiCommand[];
        stats: Record<string, unknown>;
        historyCursor?: string | null;
        hasOlder?: boolean;
      }
    | { type: "pi_event"; event: Record<string, unknown> }
    | { type: "pi_events"; events: Record<string, unknown>[] }
    | { type: "process_exited"; code?: number | null; expected: boolean }
    | { type: "protocol_warning"; message: string }
    | { type: "extension_ui_expired"; requestId: string }
    | { type: "resync_required"; reason: string }
  );

export interface PiCommand {
  name: string;
  description?: string;
  source?: string;
  argumentHint?: string;
  invocation?: "interactive" | "prompt";
  [key: string]: unknown;
}

export type PackageScope = "user" | "project";

export interface PiPackageRecord {
  source: string;
  scope: PackageScope;
  installedPath?: string | null;
  filtered: boolean;
}

export type PackageCatalogType = "" | "extension" | "skill" | "theme" | "prompt";

export interface PackageCatalogQuery {
  name?: string | null;
  packageType?: PackageCatalogType | null;
  page?: number | null;
}

export interface PackageCatalogItem {
  name: string;
  description: string;
  author: string;
  downloads: number;
  published: string;
  types: string[];
  npmUrl: string;
  repositoryUrl?: string | null;
  detailUrl: string;
}

export interface PackageCatalogPage {
  items: PackageCatalogItem[];
  page: number;
  pageCount: number;
  total: number;
  from: number;
  to: number;
}

export type PackageOperationKind =
  | "install"
  | "remove"
  | "update"
  | "update_all"
  /** `pi update --models`. */
  | "refresh_models"
  /** Reinstall Pi at the exact version in `source`; Rust re-checks it is supported. */
  | "update_pi";

/** `check_pi_update`: the installed Pi CLI against npm, fetched only on request. */
export interface PiUpdateReport {
  installed: string | null;
  latest: string | null;
  /** The release the updater offers: npm's latest stable release. */
  target: string | null;
  /** `target` is one of the releases this build was validated with. */
  targetValidated: boolean;
  /** e.g. "0.80.x and 1.0–1.8": the Pi releases this build was validated with, ready to show. */
  validatedSeries: string;
  updateAvailable: boolean;
  canUpdate: boolean;
}

export interface PackageOperationRequest {
  kind: PackageOperationKind;
  source?: string | null;
  scope?: PackageScope | null;
}

export interface PackageProgress {
  operationId: string;
  phase: "started" | "output" | "restarting" | "complete";
  message: string;
}

export interface SessionTransition {
  kind: "new" | "switch";
  sessionPath?: string;
  fromSessionId?: string;
  fromSessionFile?: string;
}

export interface PackageOperationResult {
  packages: PiPackageRecord[];
  restartedProjectIds: string[];
  warnings: string[];
}

export type ChangeStatus =
  | "modified"
  | "added"
  | "deleted"
  | "untracked"
  | "conflicted"
  | "typechange";

export interface ChangedFile {
  path: string;
  status: ChangeStatus;
  added: number | null;
  removed: number | null;
  binary: boolean;
}

export interface ChangesReport {
  source: "git" | "none";
  repoRoot: string | null;
  files: ChangedFile[];
  truncated: boolean;
  message: string | null;
}

export interface FileDiff {
  path: string;
  status: ChangeStatus | null;
  binary: boolean;
  tooLarge: boolean;
  patch: string | null;
  added: number;
  removed: number;
  message: string | null;
}

export interface ProjectRuntime {
  connection: "stopped" | "starting" | "connected" | "error";
  connectionMessage: string | null;
  state: PiSessionState;
  messages: TranscriptItem[];
  models: PiModel[];
  commands: PiCommand[];
  stats: Record<string, unknown>;
  sessions: SessionSummary[];
  sessionsLoading: boolean;
  sessionsLoaded: boolean;
  sessionsError: string | null;
  historyCursor: string | null;
  hasOlder: boolean;
  historyLoading: boolean;
  sessionSwitchingTo: string | null;
  sessionTransitionPending: SessionTransition | null;
  sessionActivity: Record<string, "running" | "attention">;
  backgroundExtensionRequests: Record<string, ExtensionUIRequest[]>;
  isStreaming: boolean;
  isSettled: boolean;
  currentAssistantId: string | null;
  extensionRequests: ExtensionUIRequest[];
  composerText: string | null;
  notifications: ExtensionNotification[];
  status: Record<string, string>;
  connectors: ConnectorRuntimeStatus | null;
  widgets: Record<string, ExtensionWidget>;
  extensionTitle: string | null;
  warning: string | null;
}

export interface AppStoreState {
  bootstrapped: boolean;
  loading: boolean;
  error: string | null;
  settings: AppSettings;
  projects: ProjectRecord[];
  activeProjectId: string | null;
  environment: PiEnvironmentReport | null;
  providers: ProviderCredentialStatus[];
  dismissedNotificationKeys: string[];
  runtimes: Record<string, ProjectRuntime>;
  sidebarOpen: boolean;
  settingsOpen: boolean;
  commandPaletteOpen: boolean;
  packagesOpen: boolean;
  lastEventSeq: number;
  /** Quality-of-life state; optional so existing state fixtures stay valid. */
  chatMarks?: Record<string, ChatMarks>;
  shortcutsOpen?: boolean;
  contextFilesOpen?: boolean;
  notice?: string | null;
}

/** Desktop-only pin/archive marks keyed by session file path. */
export interface ChatMarks {
  pinned: string[];
  archived: string[];
}

export interface ForkRequest {
  entryId?: string | null;
  text?: string | null;
  userIndexFromEnd?: number | null;
  cloneCurrent?: boolean;
}

export interface ForkOutcome {
  cancelled: boolean;
  text: string | null;
}

export interface SessionSearchHit {
  id: string;
  path: string;
  name: string | null;
  preview: string | null;
  snippet: string;
  matchCount: number;
  updatedAt: string;
}

export interface SessionSearchPage {
  hits: SessionSearchHit[];
  nextCursor: number | null;
}

/** A project file read for the Files tab (`read_project_file`). Text is LF-normalised. */
export interface ProjectFile {
  path: string;
  kind: "text" | "image" | "binary";
  content: string | null;
  /** "mixed" files are shown but not edited: a textarea cannot keep their line endings. */
  lineEnding: "lf" | "crlf" | "mixed";
  bom: boolean;
  bytes: number;
  modifiedMs: number;
  tooLarge: boolean;
}

export interface SavedProjectFile {
  modifiedMs: number;
  bytes: number;
}

export interface FileMention {
  path: string;
  isDir: boolean;
}

export interface ContextFile {
  path: string;
  label: string;
  scope: "project" | "parent" | "global";
  exists: boolean;
}

// Account profiles (several credentials per provider, chosen per project).
export type AccountKind = "pi_default" | "api_key" | "pi_login";
export type AccountStatus = "ready" | "signed_in" | "expired" | "missing";

export interface AccountView {
  id: string;
  label: string;
  provider: string | null;
  providerName: string | null;
  kind: AccountKind;
  status: AccountStatus;
  statusDetail: string | null;
  lastModel: string | null;
  loginCommand: string | null;
}

export interface ProviderOption {
  id: string;
  name: string;
}

export interface AccountsState {
  accounts: AccountView[];
  defaultAccountId: string;
  projectAccounts: Record<string, string>;
  loginProviders: ProviderOption[];
  keyProviders: ProviderOption[];
}

/** Events from Pi's sign-in, run without a console window (`start_account_login`). */
export type LoginPromptKind = "text" | "secret" | "select" | "manual_code";

export interface LoginPromptOption {
  id: string;
  label: string;
  description: string | null;
}

export interface LoginLink {
  url: string;
  label: string | null;
}

export type LoginEvent =
  | { type: "info"; message: string; links: LoginLink[] }
  | { type: "auth_url"; url: string; instructions: string | null }
  | { type: "device_code"; userCode: string; verificationUri: string }
  | { type: "progress"; message: string }
  | {
      type: "prompt";
      id: number;
      kind: LoginPromptKind;
      message: string;
      placeholder: string | null;
      options: LoginPromptOption[];
    }
  | { type: "prompt_cancelled"; id: number };

export interface NewAccountRequest {
  label: string;
  provider: string;
  kind: Exclude<AccountKind, "pi_default">;
}

export type ConnectorTransport = "stdio" | "http";
export type ConnectorExposure = "direct" | "deferred" | "codemode" | "hidden";

/** Non-secret connector settings; env and header values live in Credential Manager. */
export interface ConnectorRecord {
  id: string;
  name: string;
  enabled: boolean;
  transport: ConnectorTransport;
  command: string | null;
  args: string[];
  cwd: string | null;
  url: string | null;
  envKeys: string[];
  headerKeys: string[];
  timeoutSeconds: number | null;
  exposure: ConnectorExposure | null;
  description: string | null;
}

/** `value: null` keeps the secret already stored for an existing connector. */
export interface ConnectorSecretInput {
  key: string;
  value: string | null;
}

export interface ConnectorInput {
  id: string | null;
  name: string;
  enabled: boolean;
  transport: ConnectorTransport;
  command: string | null;
  args: string[];
  cwd: string | null;
  url: string | null;
  env: ConnectorSecretInput[];
  headers: ConnectorSecretInput[];
  timeoutSeconds: number | null;
  exposure: ConnectorExposure | null;
  description: string | null;
}

export interface ConnectorChangeResult {
  connectors: ConnectorRecord[];
  restartedProjectIds: string[];
  warnings: string[];
}

export type ConnectorServerState = "connecting" | "connected" | "error" | "disabled" | "registered";

export interface ConnectorRuntimeServer {
  name: string;
  state: ConnectorServerState;
  error: string | null;
  tools: { name: string; description: string | null }[];
  toolCount: number;
}

/** Live status reported by the bundled connectors extension inside a Pi process. */
export interface ConnectorRuntimeStatus {
  mode: "client" | "pi";
  servers: ConnectorRuntimeServer[];
  warnings: string[];
}

// Embedded terminal

export type TerminalShell = "powershell" | "pwsh" | "cmd" | "gitBash";

export interface TerminalShellOption {
  id: TerminalShell;
  label: string;
  available: boolean;
}

export interface TerminalInfo {
  id: string;
  projectId: string;
  shell: TerminalShell;
  title: string;
  cwd: string;
}

export type TerminalEvent =
  | { type: "output"; data: string }
  | { type: "exit"; code: number | null };

// ---- Built-in browser -------------------------------------------------------

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserTab {
  id: string;
  url: string;
  title: string;
  loading: boolean;
}

export interface BrowserSnapshot {
  tabs: BrowserTab[];
  activeTabId: string | null;
}

export type BrowserEvent =
  | { type: "state"; snapshot: BrowserSnapshot }
  | {
      type: "agent";
      active: boolean;
      action: string;
      detail: string | null;
      client: string | null;
    }
  | { type: "notice"; message: string };

export type BrowserUiCommand =
  | { type: "navigate"; url: string; tabId?: string | null }
  | { type: "new_tab"; url?: string | null }
  | { type: "select_tab"; tabId: string }
  | { type: "close_tab"; tabId: string }
  | { type: "back" }
  | { type: "forward" }
  | { type: "reload" }
  | { type: "stop" }
  | { type: "set_bounds"; bounds: BrowserBounds; visible: boolean }
  | { type: "close_all" };
