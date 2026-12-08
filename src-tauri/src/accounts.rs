//! Account profiles: several credentials per provider, selectable per project.
//!
//! Pi stores exactly one credential per provider in `<agent dir>/auth.json`, and its subscription
//! logins (`/login`) only run in the interactive TUI. To hold more than one login for the same
//! provider, every non-default profile gets its own *overlay* agent directory. Pi is pointed at
//! it with `PI_CODING_AGENT_DIR`, performs its own login there, and owns the resulting
//! `auth.json`; Pi Desktop never writes credential files. The overlay shares the user's real
//! settings, extensions, packages and sessions through directory junctions and hard links, and
//! every profile process also receives an explicit `--session-dir`, so switching accounts never
//! hides or forks existing sessions.

use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    fmt, fs, io,
    path::{Path, PathBuf},
    sync::OnceLock,
};

use directories::ProjectDirs;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::{
    config::ConfigStore,
    credentials::{CredentialStore, pi_agent_dir},
    error::{AppError, AppResult},
    models::ProjectRecord,
    providers::simple_key_providers,
};

/// Built-in profile that keeps Pi's own agent directory and the legacy per-provider app keys.
pub const PI_DEFAULT_ACCOUNT_ID: &str = "pi-default";
const MAX_ACCOUNTS: usize = 64;
const MAX_LABEL_CHARS: usize = 64;
const MAX_MODEL_ID_CHARS: usize = 256;
/// Pi refreshes OAuth access tokens on use and rewrites `expires` each time. When the newest
/// access token lapsed this long ago the refresh token has most likely expired as well.
const OAUTH_STALE_AFTER_MS: i64 = 30 * 24 * 60 * 60 * 1000;

const SHARED_DIRECTORIES: [&str; 9] = [
    "sessions",
    "extensions",
    "skills",
    "prompts",
    "themes",
    "tools",
    "bin",
    "npm",
    "git",
];
const SHARED_FILES: [&str; 5] = [
    "settings.json",
    "models.json",
    "keybindings.json",
    "SYSTEM.md",
    "APPEND_SYSTEM.md",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountKind {
    ApiKey,
    PiLogin,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountProfile {
    pub id: String,
    pub label: String,
    pub provider: String,
    pub kind: AccountKind,
    pub created_at: String,
    #[serde(default)]
    pub last_model: Option<String>,
}

/// Non-secret account configuration persisted inside `config.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountsConfig {
    #[serde(default)]
    pub profiles: Vec<AccountProfile>,
    #[serde(default)]
    pub default_account_id: Option<String>,
    /// Project id → account id. Missing entries follow the default account.
    #[serde(default)]
    pub project_accounts: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderOption {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccountView {
    pub id: String,
    pub label: String,
    pub provider: Option<String>,
    pub provider_name: Option<String>,
    /// `pi_default`, `api_key`, or `pi_login`.
    pub kind: String,
    /// `ready`, `signed_in`, `expired`, or `missing`.
    pub status: String,
    pub status_detail: Option<String>,
    pub last_model: Option<String>,
    pub login_command: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountsState {
    pub accounts: Vec<AccountView>,
    pub default_account_id: String,
    pub project_accounts: HashMap<String, String>,
    pub login_providers: Vec<ProviderOption>,
    pub key_providers: Vec<ProviderOption>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewAccountRequest {
    pub label: String,
    pub provider: String,
    pub kind: AccountKind,
}

/// Subscription providers that Pi 0.80 can sign in to with `/login <provider>`.
pub fn login_providers() -> Vec<ProviderOption> {
    [
        ("anthropic", "Anthropic (Claude Pro/Max)"),
        ("openai-codex", "OpenAI (ChatGPT Plus/Pro)"),
        ("github-copilot", "GitHub Copilot"),
        ("xai", "xAI (Grok/X subscription)"),
    ]
    .into_iter()
    .map(|(id, name)| ProviderOption {
        id: id.into(),
        name: name.into(),
    })
    .collect()
}

fn key_providers() -> Vec<ProviderOption> {
    simple_key_providers()
        .into_iter()
        .map(|provider| ProviderOption {
            id: provider.id.into(),
            name: provider.name.into(),
        })
        .collect()
}

fn provider_name(provider: &str, kind: AccountKind) -> String {
    let options = match kind {
        AccountKind::PiLogin => login_providers(),
        AccountKind::ApiKey => key_providers(),
    };
    options
        .into_iter()
        .find(|option| option.id == provider)
        .map_or_else(|| provider.to_owned(), |option| option.name)
}

/// Every environment variable Pi consults for a provider's credential, in Pi's precedence order.
pub fn provider_env_vars(provider: &str) -> Vec<String> {
    match provider {
        "anthropic" => vec!["ANTHROPIC_OAUTH_TOKEN".into(), "ANTHROPIC_API_KEY".into()],
        "github-copilot" => vec!["COPILOT_GITHUB_TOKEN".into()],
        _ => simple_key_providers()
            .into_iter()
            .filter(|definition| definition.id == provider)
            .map(|definition| definition.environment_variable.to_owned())
            .collect(),
    }
}

fn primary_key_env_var(provider: &str) -> Option<String> {
    simple_key_providers()
        .into_iter()
        .find(|definition| definition.id == provider)
        .map(|definition| definition.environment_variable.to_owned())
}

pub fn validate_account_id(account_id: &str) -> AppResult<()> {
    Uuid::parse_str(account_id)
        .map(|_| ())
        .map_err(|_| AppError::Message("Unknown account".into()))
}

fn normalize_label(label: &str) -> AppResult<String> {
    let label = label
        .chars()
        .filter(|character| !character.is_control())
        .take(MAX_LABEL_CHARS)
        .collect::<String>();
    let label = label.trim();
    if label.is_empty() {
        return Err(AppError::Message("Give the account a name".into()));
    }
    Ok(label.to_owned())
}

impl AccountsConfig {
    pub fn profile(&self, account_id: &str) -> Option<&AccountProfile> {
        self.profiles
            .iter()
            .find(|profile| profile.id == account_id)
    }

    /// The account a project runs with. `None` means Pi's own default agent directory.
    pub fn effective_account(&self, project_id: &str) -> Option<&AccountProfile> {
        let selected = self
            .project_accounts
            .get(project_id)
            .or(self.default_account_id.as_ref())?;
        self.profile(selected)
    }

    pub fn effective_account_id(&self, project_id: &str) -> String {
        self.effective_account(project_id).map_or_else(
            || PI_DEFAULT_ACCOUNT_ID.to_owned(),
            |profile| profile.id.clone(),
        )
    }

    pub fn add(&mut self, request: NewAccountRequest, now: String) -> AppResult<AccountProfile> {
        if self.profiles.len() >= MAX_ACCOUNTS {
            return Err(AppError::Message(format!(
                "Pi Desktop keeps at most {MAX_ACCOUNTS} accounts"
            )));
        }
        let label = normalize_label(&request.label)?;
        let supported = match request.kind {
            AccountKind::ApiKey => primary_key_env_var(&request.provider).is_some(),
            AccountKind::PiLogin => login_providers()
                .iter()
                .any(|option| option.id == request.provider),
        };
        if !supported {
            return Err(AppError::Message(
                "That provider does not support this kind of account".into(),
            ));
        }
        let profile = AccountProfile {
            id: Uuid::new_v4().to_string(),
            label,
            provider: request.provider,
            kind: request.kind,
            created_at: now,
            last_model: None,
        };
        self.profiles.push(profile.clone());
        Ok(profile)
    }

    pub fn rename(&mut self, account_id: &str, label: &str) -> AppResult<()> {
        let label = normalize_label(label)?;
        let profile = self
            .profiles
            .iter_mut()
            .find(|profile| profile.id == account_id)
            .ok_or_else(|| AppError::Message("Unknown account".into()))?;
        profile.label = label;
        Ok(())
    }

    pub fn remove(&mut self, account_id: &str) -> AppResult<AccountProfile> {
        let index = self
            .profiles
            .iter()
            .position(|profile| profile.id == account_id)
            .ok_or_else(|| AppError::Message("Unknown account".into()))?;
        let removed = self.profiles.remove(index);
        self.project_accounts
            .retain(|_, selected| selected != account_id);
        if self.default_account_id.as_deref() == Some(account_id) {
            self.default_account_id = None;
        }
        Ok(removed)
    }

    pub fn set_default(&mut self, account_id: &str) -> AppResult<()> {
        if account_id == PI_DEFAULT_ACCOUNT_ID {
            self.default_account_id = None;
            return Ok(());
        }
        if self.profile(account_id).is_none() {
            return Err(AppError::Message("Unknown account".into()));
        }
        self.default_account_id = Some(account_id.to_owned());
        Ok(())
    }

    pub fn assign(&mut self, project_id: &str, account_id: &str) -> AppResult<()> {
        if account_id != PI_DEFAULT_ACCOUNT_ID && self.profile(account_id).is_none() {
            return Err(AppError::Message("Unknown account".into()));
        }
        let follows_default = match self.default_account_id.as_deref() {
            Some(default) => default == account_id,
            None => account_id == PI_DEFAULT_ACCOUNT_ID,
        };
        if follows_default {
            self.project_accounts.remove(project_id);
        } else {
            self.project_accounts
                .insert(project_id.to_owned(), account_id.to_owned());
        }
        Ok(())
    }

    /// Remember the model last used with the project's account when it belongs to that provider.
    pub fn remember_model(&mut self, project_id: &str, provider: &str, model_id: &str) -> bool {
        let Some(account_id) = self
            .effective_account(project_id)
            .map(|profile| profile.id.clone())
        else {
            return false;
        };
        let Some(profile) = self
            .profiles
            .iter_mut()
            .find(|profile| profile.id == account_id)
        else {
            return false;
        };
        if profile.provider != provider || model_id.chars().count() > MAX_MODEL_ID_CHARS {
            return false;
        }
        if profile.last_model.as_deref() == Some(model_id) {
            return false;
        }
        profile.last_model = Some(model_id.to_owned());
        true
    }

    /// Drop selections for projects that no longer exist and accounts that were removed.
    pub fn prune(&mut self, project_ids: &HashSet<&str>) {
        let account_ids = self
            .profiles
            .iter()
            .map(|profile| profile.id.clone())
            .collect::<HashSet<_>>();
        self.project_accounts.retain(|project_id, account_id| {
            project_ids.contains(project_id.as_str())
                && (account_id == PI_DEFAULT_ACCOUNT_ID || account_ids.contains(account_id))
        });
        if self
            .default_account_id
            .as_ref()
            .is_some_and(|account_id| !account_ids.contains(account_id))
        {
            self.default_account_id = None;
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------------------------

/// Reads only the credential type and expiry from a profile's Pi-owned `auth.json`.
pub fn pi_login_status(auth_path: &Path, provider: &str, now_ms: i64) -> (String, Option<String>) {
    let Some(credential) = fs::read(auth_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| value.get(provider).cloned())
    else {
        return ("missing".into(), Some("Not signed in yet".into()));
    };
    match credential.get("type").and_then(Value::as_str) {
        Some("oauth") => {
            let expires = credential.get("expires").and_then(Value::as_i64);
            match expires {
                Some(expires) if now_ms.saturating_sub(expires) > OAUTH_STALE_AFTER_MS => (
                    "expired".into(),
                    Some(format!(
                        "Unused for {} days. Sign in again.",
                        now_ms.saturating_sub(expires) / (24 * 60 * 60 * 1000)
                    )),
                ),
                _ => ("signed_in".into(), Some("Signed in through Pi".into())),
            }
        }
        Some("api_key") => (
            "signed_in".into(),
            Some("API key saved through Pi login".into()),
        ),
        _ => ("missing".into(), Some("Not signed in yet".into())),
    }
}

pub fn accounts_state(config: &AccountsConfig, credentials: &CredentialStore) -> AccountsState {
    let now_ms = chrono::Utc::now().timestamp_millis();
    let mut accounts = vec![AccountView {
        id: PI_DEFAULT_ACCOUNT_ID.into(),
        label: "Pi default".into(),
        provider: None,
        provider_name: None,
        kind: "pi_default".into(),
        status: "ready".into(),
        status_detail: Some("Pi's own login plus the provider keys below".into()),
        last_model: None,
        login_command: None,
    }];
    accounts.extend(config.profiles.iter().map(|profile| {
        let (status, status_detail) = match profile.kind {
            AccountKind::ApiKey => {
                if credentials.has_account_secret(&profile.id) {
                    (
                        "ready".to_owned(),
                        Some("Key in Windows Credential Manager".to_owned()),
                    )
                } else {
                    ("missing".to_owned(), Some("No key saved".to_owned()))
                }
            }
            AccountKind::PiLogin => match overlay_dir(&profile.id) {
                Ok(overlay) => {
                    pi_login_status(&overlay.join("auth.json"), &profile.provider, now_ms)
                }
                Err(error) => ("missing".to_owned(), Some(error.to_string())),
            },
        };
        AccountView {
            id: profile.id.clone(),
            label: profile.label.clone(),
            provider: Some(profile.provider.clone()),
            provider_name: Some(provider_name(&profile.provider, profile.kind)),
            kind: match profile.kind {
                AccountKind::ApiKey => "api_key".into(),
                AccountKind::PiLogin => "pi_login".into(),
            },
            status,
            status_detail,
            last_model: profile.last_model.clone(),
            login_command: (profile.kind == AccountKind::PiLogin)
                .then(|| format!("/login {}", profile.provider)),
        }
    }));
    AccountsState {
        accounts,
        default_account_id: config
            .default_account_id
            .clone()
            .unwrap_or_else(|| PI_DEFAULT_ACCOUNT_ID.into()),
        project_accounts: config.project_accounts.clone(),
        login_providers: login_providers(),
        key_providers: key_providers(),
    }
}

// ---------------------------------------------------------------------------------------------
// Launch environment
// ---------------------------------------------------------------------------------------------

/// What a Pi process needs for its account. Values are zeroized on drop and never printed.
#[derive(Default)]
pub struct LaunchPlan {
    pub remove: Vec<String>,
    pub set: Vec<(String, Zeroizing<String>)>,
    pub args: Vec<OsString>,
}

impl fmt::Debug for LaunchPlan {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("LaunchPlan")
            .field("remove", &self.remove)
            .field(
                "set",
                &self
                    .set
                    .iter()
                    .map(|(name, _)| format!("{name}=<redacted>"))
                    .collect::<Vec<_>>(),
            )
            .field("args", &self.args)
            .finish()
    }
}

impl LaunchPlan {
    pub fn apply(&self, command: &mut std::process::Command) {
        for name in &self.remove {
            command.env_remove(name);
        }
        for (name, value) in &self.set {
            command.env(name, value.as_str());
        }
        command.args(&self.args);
    }
}

/// Pure environment selection, kept separate from keyring and filesystem access for tests.
///
/// - Pi default: the legacy app keys, exactly as before profiles existed.
/// - Any profile: the profile's own agent directory and pinned session directory. Every
///   environment variable for the profile's provider is cleared so an inherited or app-level
///   key can never silently stand in for the chosen account; API-key profiles then set their
///   own key. Keys for other providers stay available.
pub fn plan_launch(
    profile: Option<&AccountProfile>,
    base_env: HashMap<String, Zeroizing<String>>,
    secret: Option<Zeroizing<String>>,
    overlay: Option<&Path>,
    session_dir: &Path,
) -> AppResult<LaunchPlan> {
    let Some(profile) = profile else {
        let mut set = base_env.into_iter().collect::<Vec<_>>();
        set.sort_by(|left, right| left.0.cmp(&right.0));
        return Ok(LaunchPlan {
            set,
            ..LaunchPlan::default()
        });
    };
    let overlay =
        overlay.ok_or_else(|| AppError::Message("Account directory is missing".into()))?;
    let provider_vars = provider_env_vars(&profile.provider);
    let mut set = base_env
        .into_iter()
        .filter(|(name, _)| !provider_vars.contains(name))
        .collect::<Vec<_>>();
    set.sort_by(|left, right| left.0.cmp(&right.0));
    if profile.kind == AccountKind::ApiKey {
        let secret = secret
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| {
                AppError::Message(format!(
                    "Add an API key to the account \"{}\" in Settings → Accounts",
                    profile.label
                ))
            })?;
        let variable = primary_key_env_var(&profile.provider)
            .ok_or_else(|| AppError::Message("Unsupported API key provider".into()))?;
        set.push((variable, secret));
    }
    set.push((
        "PI_CODING_AGENT_DIR".into(),
        Zeroizing::new(overlay.to_string_lossy().into_owned()),
    ));
    Ok(LaunchPlan {
        remove: provider_vars,
        set,
        args: vec!["--session-dir".into(), session_dir.as_os_str().to_owned()],
    })
}

/// Builds the launch plan for a project's effective account, preparing its agent directory.
pub fn launch_plan(
    config: &ConfigStore,
    credentials: &CredentialStore,
    project: &ProjectRecord,
) -> AppResult<LaunchPlan> {
    let accounts = config.accounts();
    let profile = accounts.effective_account(&project.id);
    let base_env = credentials.environment();
    let Some(profile) = profile else {
        return plan_launch(None, base_env, None, None, Path::new(""));
    };
    let overlay = overlay_dir(&profile.id)?;
    let warnings = prepare_overlay(&pi_agent_dir(), &overlay)?;
    for warning in warnings {
        tracing::warn!("{warning}");
    }
    let secret = match profile.kind {
        AccountKind::ApiKey => credentials.account_secret(&profile.id),
        AccountKind::PiLogin => None,
    };
    let session_dir = crate::sessions::project_session_dir(project);
    plan_launch(
        Some(profile),
        base_env,
        secret,
        Some(&overlay),
        &session_dir,
    )
}

// ---------------------------------------------------------------------------------------------
// Overlay agent directories
// ---------------------------------------------------------------------------------------------

fn accounts_root() -> PathBuf {
    std::env::var_os("PI_DESKTOP_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            ProjectDirs::from("dev", "pi", "Pi Desktop").map(|dirs| dirs.data_local_dir().into())
        })
        .unwrap_or_else(|| std::env::temp_dir().join("Pi Desktop"))
        .join("accounts")
}

fn account_root(account_id: &str) -> AppResult<PathBuf> {
    validate_account_id(account_id)?;
    Ok(accounts_root().join(account_id))
}

pub fn overlay_dir(account_id: &str) -> AppResult<PathBuf> {
    Ok(account_root(account_id)?.join("agent"))
}

/// Ensures `overlay` mirrors the shared parts of the user's real Pi agent directory.
///
/// Directories become junctions and files become hard links (falling back to a copy across
/// volumes), so Pi reads the same settings, extensions, packages and sessions for every
/// account. `auth.json` and `models-store.json` stay private to the account.
pub fn prepare_overlay(main: &Path, overlay: &Path) -> AppResult<Vec<String>> {
    fs::create_dir_all(overlay)?;
    let mut warnings = Vec::new();
    for name in SHARED_DIRECTORIES {
        let target = main.join(name);
        let link = overlay.join(name);
        if !target.is_dir() {
            continue;
        }
        match fs::symlink_metadata(&link) {
            Ok(metadata) if metadata.file_type().is_symlink() => {}
            Ok(_) => warnings.push(format!(
                "{} is a separate folder in this account and is not shared",
                link.display()
            )),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if let Err(error) = create_dir_link(&link, &target) {
                    warnings.push(format!("Unable to share {name} with this account: {error}"));
                }
            }
            Err(error) => warnings.push(format!("Unable to inspect {}: {error}", link.display())),
        }
    }
    for name in SHARED_FILES {
        let source = main.join(name);
        let link = overlay.join(name);
        let Ok(source_metadata) = fs::metadata(&source) else {
            continue;
        };
        if !source_metadata.is_file() {
            continue;
        }
        if let Ok(link_metadata) = fs::metadata(&link) {
            let same = link_metadata.len() == source_metadata.len()
                && link_metadata.modified().ok() == source_metadata.modified().ok();
            if same {
                continue;
            }
            fs::remove_file(&link)?;
        }
        if fs::hard_link(&source, &link).is_err() {
            fs::copy(&source, &link)?;
            warnings.push(format!(
                "{name} was copied for this account because it is on another drive"
            ));
        }
    }
    Ok(warnings)
}

#[cfg(windows)]
fn create_dir_link(link: &Path, target: &Path) -> io::Result<()> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let link_text = link.to_string_lossy();
    let target_text = target.to_string_lossy();
    if [&link_text, &target_text]
        .iter()
        .any(|text| text.contains(['"', '%', '\r', '\n']))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "unsupported characters in path",
        ));
    }
    // Junctions need no elevation or Developer Mode, unlike directory symlinks.
    let status = std::process::Command::new("cmd.exe")
        .raw_arg(format!(
            "/D /S /C \"mklink /J \"{link_text}\" \"{target_text}\" >NUL\""
        ))
        .creation_flags(CREATE_NO_WINDOW)
        .status()?;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other("mklink /J failed"))
    }
}

#[cfg(not(windows))]
fn create_dir_link(link: &Path, target: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

/// Unlinks the shared entries, then moves the account's own files to the Recycle Bin.
pub fn remove_account_files(account_id: &str) -> AppResult<()> {
    let root = account_root(account_id)?;
    let overlay = root.join("agent");
    if overlay.is_dir() {
        for name in SHARED_DIRECTORIES {
            let link = overlay.join(name);
            if fs::symlink_metadata(&link).is_ok_and(|metadata| metadata.file_type().is_symlink()) {
                // Removing a junction never touches its target.
                fs::remove_dir(&link).or_else(|_| fs::remove_file(&link))?;
            }
        }
        for name in SHARED_FILES {
            let link = overlay.join(name);
            if link.is_file() {
                fs::remove_file(&link)?;
            }
        }
    }
    if root.exists() {
        trash::delete(&root).map_err(|error| {
            AppError::Message(format!(
                "Unable to move the account files to the Recycle Bin: {error}"
            ))
        })?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Pi login
// ---------------------------------------------------------------------------------------------

static ACTIVE_LOGINS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

pub struct LoginGuard(String);

impl LoginGuard {
    pub fn acquire(account_id: &str) -> AppResult<Self> {
        let mut active = ACTIVE_LOGINS.get_or_init(Default::default).lock();
        if !active.insert(account_id.to_owned()) {
            return Err(AppError::Message(
                "A sign-in window is already open for this account".into(),
            ));
        }
        Ok(Self(account_id.to_owned()))
    }
}

impl Drop for LoginGuard {
    fn drop(&mut self) {
        ACTIVE_LOGINS
            .get_or_init(Default::default)
            .lock()
            .remove(&self.0);
    }
}

/// Opens Pi's interactive TUI in a new console window, pointed at `agent_dir`, and resolves when
/// the window closes. Pi performs the whole login and writes its own `auth.json`; the console only
/// gets a hint telling the user which command to type.
pub async fn run_pi_login(pi: &Path, provider: Option<&str>, agent_dir: &Path) -> AppResult<()> {
    let pi_text = pi.to_string_lossy();
    let provider_ok = provider.is_none_or(|provider| {
        provider
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
    });
    if pi_text.contains(['"', '%', '\r', '\n']) || !provider_ok {
        return Err(AppError::Message(
            "The Pi path contains characters the sign-in window cannot use".into(),
        ));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        let login = provider.map_or_else(
            || "/login".to_owned(),
            |provider| format!("/login {provider}"),
        );
        let script = format!(
            "/D /S /C \"title Pi sign-in & echo. & echo   Type  {login}  and press Enter, then finish in your browser. & echo   When Pi says you are logged in, type  /quit  to return to Pi Desktop. & echo. & \"{pi_text}\" --no-session\""
        );
        let mut command = std::process::Command::new("cmd.exe");
        command
            .raw_arg(script)
            .creation_flags(CREATE_NEW_CONSOLE)
            .current_dir(agent_dir)
            .env("PI_CODING_AGENT_DIR", agent_dir)
            .env("PI_SKIP_VERSION_CHECK", "1")
            .env("PI_TELEMETRY", "0");
        if let Some(provider) = provider {
            for name in provider_env_vars(provider) {
                command.env_remove(name);
            }
        }
        let mut child = tokio::process::Command::from(command).spawn()?;
        let job = match child
            .id()
            .map(crate::windows_job::JobGuard::attach)
            .transpose()
        {
            Ok(job) => job,
            Err(error) => {
                let _ = child.kill().await;
                return Err(AppError::Message(format!(
                    "Unable to secure the sign-in window: {error}"
                )));
            }
        };
        child.wait().await?;
        drop(job);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (pi_text, agent_dir);
        Err(AppError::Message(
            "The sign-in window is implemented for Windows in v1".into(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(kind: AccountKind, provider: &str, label: &str) -> NewAccountRequest {
        NewAccountRequest {
            label: label.into(),
            provider: provider.into(),
            kind,
        }
    }

    fn base_env() -> HashMap<String, Zeroizing<String>> {
        HashMap::from([
            (
                "ANTHROPIC_API_KEY".to_owned(),
                Zeroizing::new("sk-ant-app-key".to_owned()),
            ),
            (
                "OPENAI_API_KEY".to_owned(),
                Zeroizing::new("sk-openai-app-key".to_owned()),
            ),
        ])
    }

    fn set_names(plan: &LaunchPlan) -> Vec<&str> {
        plan.set.iter().map(|(name, _)| name.as_str()).collect()
    }

    #[test]
    fn profiles_persist_round_trip_and_older_configs_have_none() {
        let mut config = AccountsConfig::default();
        let work = config
            .add(
                request(AccountKind::ApiKey, "anthropic", " Work key "),
                "now".into(),
            )
            .unwrap();
        let max = config
            .add(
                request(AccountKind::PiLogin, "anthropic", "Claude Max"),
                "now".into(),
            )
            .unwrap();
        config.set_default(&max.id).unwrap();
        config.assign("project-a", &work.id).unwrap();

        let json = serde_json::to_string(&config).unwrap();
        let restored: AccountsConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(restored, config);
        assert_eq!(restored.profiles[0].label, "Work key");
        assert_eq!(restored.effective_account_id("project-a"), work.id);
        assert_eq!(restored.effective_account_id("project-b"), max.id);

        let legacy: crate::models::AppConfig = serde_json::from_str(r#"{"projects": []}"#).unwrap();
        assert!(legacy.accounts.profiles.is_empty());
        assert_eq!(
            legacy.accounts.effective_account_id("any"),
            PI_DEFAULT_ACCOUNT_ID
        );
    }

    #[test]
    fn rejects_unsupported_providers_and_blank_labels() {
        let mut config = AccountsConfig::default();
        assert!(
            config
                .add(
                    request(AccountKind::PiLogin, "openai", "Nope"),
                    "now".into()
                )
                .is_err()
        );
        assert!(
            config
                .add(
                    request(AccountKind::ApiKey, "openai-codex", "Nope"),
                    "now".into()
                )
                .is_err()
        );
        assert!(
            config
                .add(
                    request(AccountKind::ApiKey, "openai", "  \n "),
                    "now".into()
                )
                .is_err()
        );
        assert!(config.profiles.is_empty());
    }

    #[test]
    fn assigning_the_default_clears_the_override_and_removal_resets_projects() {
        let mut config = AccountsConfig::default();
        let first = config
            .add(
                request(AccountKind::ApiKey, "openai", "First"),
                "now".into(),
            )
            .unwrap();
        config.assign("project", &first.id).unwrap();
        assert_eq!(config.project_accounts.get("project"), Some(&first.id));
        config.assign("project", PI_DEFAULT_ACCOUNT_ID).unwrap();
        assert!(config.project_accounts.is_empty());

        config.assign("project", &first.id).unwrap();
        config.set_default(&first.id).unwrap();
        config.remove(&first.id).unwrap();
        assert!(config.project_accounts.is_empty());
        assert_eq!(config.default_account_id, None);
        assert!(config.assign("project", &first.id).is_err());
    }

    #[test]
    fn remembers_models_only_for_the_accounts_provider() {
        let mut config = AccountsConfig::default();
        let account = config
            .add(
                request(AccountKind::PiLogin, "anthropic", "Max"),
                "now".into(),
            )
            .unwrap();
        config.assign("project", &account.id).unwrap();
        assert!(!config.remember_model("project", "openai", "gpt-5"));
        assert!(config.remember_model("project", "anthropic", "claude-opus-4"));
        assert!(!config.remember_model("project", "anthropic", "claude-opus-4"));
        assert_eq!(
            config.profile(&account.id).unwrap().last_model.as_deref(),
            Some("claude-opus-4")
        );
        assert!(!config.remember_model("other-project", "anthropic", "claude-haiku"));
    }

    #[test]
    fn prune_drops_unknown_projects_and_accounts() {
        let mut config = AccountsConfig {
            default_account_id: Some("gone".into()),
            project_accounts: HashMap::from([
                ("kept".into(), PI_DEFAULT_ACCOUNT_ID.into()),
                ("removed-project".into(), PI_DEFAULT_ACCOUNT_ID.into()),
                ("dangling".into(), "missing-account".into()),
            ]),
            ..AccountsConfig::default()
        };
        config.prune(&HashSet::from(["kept", "dangling"]));
        assert_eq!(config.project_accounts.len(), 1);
        assert!(config.project_accounts.contains_key("kept"));
        assert_eq!(config.default_account_id, None);
    }

    #[test]
    fn pi_default_keeps_the_legacy_environment() {
        let plan = plan_launch(None, base_env(), None, None, Path::new("")).unwrap();
        assert_eq!(
            set_names(&plan),
            vec!["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]
        );
        assert!(plan.remove.is_empty());
        assert!(plan.args.is_empty());
    }

    #[test]
    fn api_key_profiles_replace_only_their_providers_variables() {
        let profile = AccountProfile {
            id: Uuid::new_v4().to_string(),
            label: "Work".into(),
            provider: "anthropic".into(),
            kind: AccountKind::ApiKey,
            created_at: "now".into(),
            last_model: None,
        };
        let overlay = PathBuf::from("overlay");
        let plan = plan_launch(
            Some(&profile),
            base_env(),
            Some(Zeroizing::new("sk-ant-profile".into())),
            Some(&overlay),
            Path::new("sessions-dir"),
        )
        .unwrap();
        assert_eq!(
            plan.remove,
            vec![
                "ANTHROPIC_OAUTH_TOKEN".to_owned(),
                "ANTHROPIC_API_KEY".to_owned()
            ]
        );
        let values = plan
            .set
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect::<Vec<_>>();
        assert_eq!(
            values,
            vec![
                ("OPENAI_API_KEY", "sk-openai-app-key"),
                ("ANTHROPIC_API_KEY", "sk-ant-profile"),
                ("PI_CODING_AGENT_DIR", "overlay"),
            ]
        );
        assert_eq!(
            plan.args,
            vec![
                OsString::from("--session-dir"),
                OsString::from("sessions-dir")
            ]
        );
    }

    #[test]
    fn login_profiles_never_fall_back_to_an_inherited_key() {
        let profile = AccountProfile {
            id: Uuid::new_v4().to_string(),
            label: "Max".into(),
            provider: "anthropic".into(),
            kind: AccountKind::PiLogin,
            created_at: "now".into(),
            last_model: None,
        };
        let plan = plan_launch(
            Some(&profile),
            base_env(),
            None,
            Some(Path::new("overlay")),
            Path::new("sessions-dir"),
        )
        .unwrap();
        assert!(plan.remove.contains(&"ANTHROPIC_API_KEY".to_owned()));
        assert_eq!(
            set_names(&plan),
            vec!["OPENAI_API_KEY", "PI_CODING_AGENT_DIR"]
        );
    }

    #[test]
    fn api_key_profiles_without_a_key_explain_what_is_missing() {
        let profile = AccountProfile {
            id: Uuid::new_v4().to_string(),
            label: "Empty".into(),
            provider: "openai".into(),
            kind: AccountKind::ApiKey,
            created_at: "now".into(),
            last_model: None,
        };
        let error = plan_launch(
            Some(&profile),
            HashMap::new(),
            Some(Zeroizing::new("   ".into())),
            Some(Path::new("overlay")),
            Path::new("sessions-dir"),
        )
        .unwrap_err();
        assert!(error.to_string().contains("Empty"));
    }

    #[test]
    fn launch_plan_debug_and_serialized_state_redact_secrets() {
        let profile = AccountProfile {
            id: Uuid::new_v4().to_string(),
            label: "Work".into(),
            provider: "openai".into(),
            kind: AccountKind::ApiKey,
            created_at: "now".into(),
            last_model: None,
        };
        let plan = plan_launch(
            Some(&profile),
            base_env(),
            Some(Zeroizing::new("sk-very-secret".into())),
            Some(Path::new("overlay")),
            Path::new("sessions-dir"),
        )
        .unwrap();
        let debug = format!("{plan:?}");
        assert!(!debug.contains("sk-very-secret"));
        assert!(!debug.contains("sk-ant-app-key"));
        assert!(debug.contains("OPENAI_API_KEY=<redacted>"));

        let config = crate::models::AppConfig {
            accounts: AccountsConfig {
                profiles: vec![profile],
                ..AccountsConfig::default()
            },
            ..crate::models::AppConfig::default()
        };
        let persisted = serde_json::to_string(&config).unwrap();
        assert!(!persisted.contains("sk-"));
    }

    #[test]
    fn reads_pi_login_status_without_secrets() {
        let directory = tempfile::tempdir().unwrap();
        let auth = directory.path().join("auth.json");
        let now = 1_000_000_000_000_i64;
        assert_eq!(pi_login_status(&auth, "anthropic", now).0, "missing");

        fs::write(
            &auth,
            format!(r#"{{"anthropic":{{"type":"oauth","access":"access-secret","refresh":"refresh-secret","expires":{}}}}}"#, now - 3_600_000),
        )
        .unwrap();
        assert_eq!(pi_login_status(&auth, "anthropic", now).0, "signed_in");
        assert_eq!(pi_login_status(&auth, "openai-codex", now).0, "missing");

        fs::write(
            &auth,
            format!(r#"{{"anthropic":{{"type":"oauth","access":"access-secret","refresh":"refresh-secret","expires":{}}}}}"#, now - OAUTH_STALE_AFTER_MS - 1),
        )
        .unwrap();
        let (status, detail) = pi_login_status(&auth, "anthropic", now);
        assert_eq!(status, "expired");
        let detail = detail.unwrap();
        assert!(!detail.contains("access-secret") && !detail.contains("refresh-secret"));

        fs::write(&auth, b"{not json").unwrap();
        assert_eq!(pi_login_status(&auth, "anthropic", now).0, "missing");
    }

    #[test]
    fn overlay_shares_settings_and_sessions_but_not_auth() {
        let directory = tempfile::tempdir().unwrap();
        let main = directory.path().join("main");
        let overlay = directory.path().join("profile").join("agent");
        fs::create_dir_all(main.join("sessions").join("--project--")).unwrap();
        fs::write(main.join("settings.json"), br#"{"theme":"dark"}"#).unwrap();
        fs::write(main.join("auth.json"), br#"{"anthropic":{}}"#).unwrap();

        let warnings = prepare_overlay(&main, &overlay).unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        assert!(overlay.join("sessions").join("--project--").is_dir());
        assert!(!overlay.join("auth.json").exists());

        // Pi rewrites settings in place, so writes through the overlay reach the real file.
        fs::write(overlay.join("settings.json"), br#"{"theme":"light"}"#).unwrap();
        assert_eq!(
            fs::read(main.join("settings.json")).unwrap(),
            br#"{"theme":"light"}"#
        );
        // A second pass is a no-op and keeps the shared entries.
        assert!(prepare_overlay(&main, &overlay).unwrap().is_empty());
        assert!(overlay.join("sessions").join("--project--").is_dir());
    }

    #[test]
    fn rejects_non_uuid_account_ids_before_touching_paths() {
        assert!(overlay_dir("..\\..\\Windows").is_err());
        assert!(overlay_dir(&Uuid::new_v4().to_string()).is_ok());
    }
}
