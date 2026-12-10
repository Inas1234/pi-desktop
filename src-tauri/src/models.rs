use std::{collections::HashMap, path::PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRecord {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    pub trusted: bool,
    pub active_session: Option<PathBuf>,
    pub created_at: String,
    pub last_opened_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub theme: String,
    pub idle_timeout_minutes: u64,
    pub sidebar_collapsed: bool,
    pub pi_path: Option<PathBuf>,
    pub active_project_id: Option<String>,
    pub show_reasoning: bool,
    #[serde(default)]
    pub terminal_shell: TerminalShell,
    #[serde(default = "default_true")]
    pub notify_on_completion: bool,
    #[serde(default)]
    pub minimize_to_tray: bool,
    #[serde(default = "default_quick_entry_shortcut")]
    pub quick_entry_shortcut: String,
}

fn default_true() -> bool {
    true
}

pub fn default_quick_entry_shortcut() -> String {
    "Ctrl+Alt+P".into()
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: "system".into(),
            idle_timeout_minutes: 10,
            sidebar_collapsed: false,
            pi_path: None,
            active_project_id: None,
            show_reasoning: true,
            notify_on_completion: true,
            minimize_to_tray: false,
            quick_entry_shortcut: default_quick_entry_shortcut(),
            terminal_shell: TerminalShell::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default)]
    pub settings: AppSettings,
    #[serde(default)]
    pub projects: Vec<ProjectRecord>,
    #[serde(default)]
    pub dismissed_notification_keys: Vec<String>,
    #[serde(default)]
    pub cached_command_catalogs: HashMap<String, Vec<Value>>,
    #[serde(default)]
    pub cached_session_summaries: HashMap<String, Vec<SessionSummary>>,
    #[serde(default)]
    pub accounts: crate::accounts::AccountsConfig,
    #[serde(default)]
    pub chat_marks: HashMap<String, ChatMarks>,
    #[serde(default)]
    pub connectors: Vec<crate::connectors::ConnectorRecord>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PiEnvironmentReport {
    pub status: String,
    /// `pi` or `oh-my-pi`.
    pub runtime: String,
    pub path: Option<PathBuf>,
    pub version: Option<String>,
    /// Pi Desktop can start and chat with this runtime.
    pub compatible: bool,
    /// The version is one this build was validated with. An unvalidated Pi still runs, with the
    /// reason in `message`.
    pub validated: bool,
    pub node_path: Option<PathBuf>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDefinition {
    pub id: &'static str,
    pub name: &'static str,
    pub environment_variable: &'static str,
    pub placeholder: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCredentialStatus {
    pub id: String,
    pub name: String,
    pub environment_variable: String,
    pub configured_in_app: bool,
    pub configured_in_pi: bool,
    pub effective_source: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapState {
    pub settings: AppSettings,
    pub projects: Vec<ProjectRecord>,
    pub environment: PiEnvironmentReport,
    pub providers: Vec<ProviderCredentialStatus>,
    pub dismissed_notification_keys: Vec<String>,
    pub cached_command_catalogs: HashMap<String, Vec<Value>>,
    pub cached_session_summaries: HashMap<String, Vec<SessionSummary>>,
    pub chat_marks: HashMap<String, ChatMarks>,
    pub startup_warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub path: PathBuf,
    pub name: Option<String>,
    pub preview: Option<String>,
    pub message_count: usize,
    pub updated_at: String,
    pub is_active: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPage {
    pub messages: Vec<Value>,
    pub cursor: Option<String>,
    pub has_older: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptImage {
    pub path: PathBuf,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PackageScope {
    User,
    Project,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PiPackageRecord {
    pub source: String,
    pub scope: PackageScope,
    pub installed_path: Option<PathBuf>,
    pub filtered: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageCatalogQuery {
    pub name: Option<String>,
    pub package_type: Option<String>,
    pub page: Option<usize>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PackageCatalogItem {
    pub name: String,
    pub description: String,
    pub author: String,
    pub downloads: u64,
    pub published: String,
    pub types: Vec<String>,
    pub npm_url: String,
    pub repository_url: Option<String>,
    pub detail_url: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PackageCatalogPage {
    pub items: Vec<PackageCatalogItem>,
    pub page: usize,
    pub page_count: usize,
    pub total: usize,
    pub from: usize,
    pub to: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PackageOperationKind {
    Install,
    Remove,
    Update,
    UpdateAll,
    /// `pi update --models`: refresh Pi's model catalogs.
    RefreshModels,
    /// Reinstall the Pi CLI at the exact version in `source`.
    UpdatePi,
}

/// On-demand comparison of the installed Pi CLI with the npm registry.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PiUpdateReport {
    pub installed: Option<String>,
    /// npm's `latest` tag.
    pub latest: Option<String>,
    /// The release the updater offers: npm's `latest` when it is a stable release, else the newest
    /// stable release.
    pub target: Option<String>,
    /// `target` is one of the releases this build was validated with. An unvalidated target is
    /// still offered, with a warning.
    pub target_validated: bool,
    /// The validated Pi releases, as a label such as "0.80.x and 1.0–1.8".
    pub validated_series: String,
    /// `target` is newer than what is installed and Pi can update itself.
    pub update_available: bool,
    /// Pi Desktop can run the update (upstream Pi found through its package folder).
    pub can_update: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageOperationRequest {
    pub kind: PackageOperationKind,
    pub source: Option<String>,
    pub scope: Option<PackageScope>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageProgress {
    pub operation_id: String,
    pub phase: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageOperationResult {
    pub packages: Vec<PiPackageRecord>,
    pub restarted_project_ids: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppEvent {
    pub seq: u64,
    pub project_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(flatten)]
    pub event: AppEventKind,
}

#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AppEventKind {
    Connection {
        state: String,
        message: Option<String>,
    },
    Snapshot {
        state: Value,
        messages: Vec<Value>,
        models: Vec<Value>,
        commands: Vec<Value>,
        stats: Value,
        history_cursor: Option<String>,
        has_older: bool,
    },
    PiEvent {
        event: Value,
    },
    PiEvents {
        events: Vec<Value>,
    },
    ProcessExited {
        code: Option<i32>,
        expected: bool,
    },
    ProtocolWarning {
        message: String,
    },
    ExtensionUiExpired {
        request_id: String,
    },
    #[allow(dead_code)]
    ResyncRequired {
        reason: String,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub theme: Option<String>,
    pub idle_timeout_minutes: Option<u64>,
    pub sidebar_collapsed: Option<bool>,
    pub pi_path: Option<Option<PathBuf>>,
    pub active_project_id: Option<Option<String>>,
    pub show_reasoning: Option<bool>,
    #[serde(default)]
    pub terminal_shell: Option<TerminalShell>,
    pub notify_on_completion: Option<bool>,
    pub minimize_to_tray: Option<bool>,
    pub quick_entry_shortcut: Option<String>,
}

/// Desktop-only organisation for Pi-owned sessions. Pi has no pin or archive
/// concept, so these marks live in app config keyed by session file path.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatMarks {
    #[serde(default)]
    pub pinned: Vec<String>,
    #[serde(default)]
    pub archived: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkRequest {
    pub entry_id: Option<String>,
    pub text: Option<String>,
    pub user_index_from_end: Option<usize>,
    #[serde(default)]
    pub clone_current: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ForkOutcome {
    pub cancelled: bool,
    pub text: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchHit {
    pub id: String,
    pub path: PathBuf,
    pub name: Option<String>,
    pub preview: Option<String>,
    pub snippet: String,
    pub match_count: usize,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchPage {
    pub hits: Vec<SessionSearchHit>,
    pub next_cursor: Option<usize>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileMention {
    pub path: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContextFile {
    pub path: PathBuf,
    pub label: String,
    pub scope: String,
    pub exists: bool,
}

// ---------------------------------------------------------------------------
// Embedded terminal
// ---------------------------------------------------------------------------

/// The fixed set of shells the embedded terminal may start. The frontend can
/// only choose one of these identifiers; Rust resolves the executable itself.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TerminalShell {
    #[default]
    Powershell,
    Pwsh,
    Cmd,
    GitBash,
}

impl TerminalShell {
    pub const ALL: [Self; 4] = [Self::Powershell, Self::Pwsh, Self::Cmd, Self::GitBash];

    pub fn label(self) -> &'static str {
        match self {
            Self::Powershell => "PowerShell",
            Self::Pwsh => "PowerShell 7",
            Self::Cmd => "Command Prompt",
            Self::GitBash => "Git Bash",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalShellOption {
    pub id: TerminalShell,
    pub label: &'static str,
    pub available: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInfo {
    pub id: String,
    pub project_id: String,
    pub shell: TerminalShell,
    pub title: String,
    pub cwd: PathBuf,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TerminalEvent {
    Output { data: String },
    Exit { code: Option<u32> },
}
