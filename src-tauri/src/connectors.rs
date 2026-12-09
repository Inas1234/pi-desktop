//! MCP connectors: user-managed Model Context Protocol servers that Pi Desktop
//! hands to every Pi process it starts.
//!
//! Non-secret connector settings live in the app config. Every environment and
//! header value is a secret: it is kept in Windows Credential Manager, written
//! to the runtime manifest only as a `${PI_DESKTOP_MCP_SECRET_n}` placeholder,
//! and injected into the Pi process environment at spawn time. The bundled Pi
//! extension (`src-tauri/pi-extension/mcp-connectors.ts`) reads the manifest,
//! resolves the placeholders, and connects the servers from inside Pi so their
//! processes stay in Pi's Windows Job Object tree.

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use keyring::Entry;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::{
    config::ConfigStore,
    error::{AppError, AppResult},
    manager::ProjectManager,
};

const SERVICE: &str = "Pi Desktop MCP";
pub const MAX_CONNECTORS: usize = 64;
const MAX_NAME_CHARS: usize = 64;
const MAX_COMMAND_CHARS: usize = 1024;
const MAX_ARGS: usize = 64;
const MAX_ARG_CHARS: usize = 4096;
const MAX_URL_CHARS: usize = 2048;
const MAX_ENV_ENTRIES: usize = 64;
const MAX_HEADER_ENTRIES: usize = 32;
const MAX_KEY_CHARS: usize = 128;
/// Windows Credential Manager stores at most 2560 bytes of UTF-16 per entry.
const MAX_SECRET_CHARS: usize = 1200;
const MAX_DESCRIPTION_CHARS: usize = 500;
const MAX_TIMEOUT_SECONDS: u32 = 3600;
const MAX_IMPORT_BYTES: usize = 256 * 1024;
pub const EXTENSION_FILE: &str = "pi-desktop-mcp.ts";
pub const MANIFEST_FILE: &str = "connectors.json";
pub const MANIFEST_ENV: &str = "PI_DESKTOP_MCP_CONFIG";
pub const SECRET_ENV_PREFIX: &str = "PI_DESKTOP_MCP_SECRET_";
const EXTENSION_SOURCE: &str = include_str!("../pi-extension/mcp-connectors.ts");
const EXPOSURES: [&str; 4] = ["direct", "deferred", "codemode", "hidden"];
const RESERVED_HEADERS: [&str; 9] = [
    "accept",
    "connection",
    "content-length",
    "content-type",
    "host",
    "mcp-protocol-version",
    "mcp-session-id",
    "te",
    "transfer-encoding",
];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ConnectorTransport {
    Stdio,
    Http,
}

/// Persisted, non-secret connector settings. `env_keys` and `header_keys` name
/// the secrets held in Credential Manager; their values never appear here.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorRecord {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub transport: ConnectorTransport,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub env_keys: Vec<String>,
    #[serde(default)]
    pub header_keys: Vec<String>,
    #[serde(default)]
    pub timeout_seconds: Option<u32>,
    #[serde(default)]
    pub exposure: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

/// A secret entry submitted by the frontend. `value: None` keeps the value that
/// is already stored for an existing connector.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretEntryInput {
    pub key: String,
    #[serde(default)]
    pub value: Option<String>,
}

impl Drop for SecretEntryInput {
    fn drop(&mut self) {
        if let Some(value) = self.value.as_mut() {
            value.zeroize();
        }
    }
}

impl std::fmt::Debug for SecretEntryInput {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SecretEntryInput")
            .field("key", &self.key)
            .field("value", &self.value.as_ref().map(|_| "[redacted]"))
            .finish()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub transport: ConnectorTransport,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub env: Vec<SecretEntryInput>,
    #[serde(default)]
    pub headers: Vec<SecretEntryInput>,
    #[serde(default)]
    pub timeout_seconds: Option<u32>,
    #[serde(default)]
    pub exposure: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorChangeResult {
    pub connectors: Vec<ConnectorRecord>,
    pub restarted_project_ids: Vec<String>,
    pub warnings: Vec<String>,
}

/// Secret storage, abstracted so tests never touch the real Credential Manager.
pub trait SecretVault: Send + Sync {
    fn get(&self, account: &str) -> Option<Zeroizing<String>>;
    fn set(&self, account: &str, value: &str) -> AppResult<()>;
    fn delete(&self, account: &str) -> AppResult<()>;
}

#[derive(Default)]
pub struct KeyringVault;

impl SecretVault for KeyringVault {
    fn get(&self, account: &str) -> Option<Zeroizing<String>> {
        Entry::new(SERVICE, account)
            .ok()?
            .get_password()
            .ok()
            .map(Zeroizing::new)
    }

    fn set(&self, account: &str, value: &str) -> AppResult<()> {
        Entry::new(SERVICE, account)
            .and_then(|entry| entry.set_password(value))
            .map_err(|_| AppError::Credential)
    }

    fn delete(&self, account: &str) -> AppResult<()> {
        let entry = Entry::new(SERVICE, account).map_err(|_| AppError::Credential)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(AppError::Credential),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SecretKind {
    Env,
    Header,
}

fn secret_account(connector_id: &str, kind: SecretKind, key: &str) -> String {
    match kind {
        SecretKind::Env => format!("{connector_id}/env/{key}"),
        SecretKind::Header => format!("{connector_id}/header/{}", key.to_ascii_lowercase()),
    }
}

pub struct ConnectorManager {
    config: Arc<ConfigStore>,
    vault: Arc<dyn SecretVault>,
    lock: tokio::sync::Mutex<()>,
}

impl ConnectorManager {
    pub fn new(config: Arc<ConfigStore>) -> Arc<Self> {
        Self::with_vault(config, Arc::new(KeyringVault))
    }

    pub fn with_vault(config: Arc<ConfigStore>, vault: Arc<dyn SecretVault>) -> Arc<Self> {
        Arc::new(Self {
            config,
            vault,
            lock: tokio::sync::Mutex::new(()),
        })
    }

    pub fn list(&self) -> Vec<ConnectorRecord> {
        self.config.snapshot().connectors
    }

    pub async fn save(
        &self,
        manager: Option<Arc<ProjectManager>>,
        input: ConnectorInput,
    ) -> AppResult<ConnectorChangeResult> {
        let _guard = self.lock.lock().await;
        self.save_unlocked(input)?;
        Ok(self.apply(manager, Vec::new()).await)
    }

    fn save_unlocked(&self, input: ConnectorInput) -> AppResult<ConnectorRecord> {
        let existing = self.list();
        let previous = match input.id.as_deref() {
            Some(id) => Some(
                existing
                    .iter()
                    .find(|connector| connector.id == id)
                    .cloned()
                    .ok_or_else(|| AppError::Message("That connector no longer exists".into()))?,
            ),
            None => None,
        };
        let id = previous
            .as_ref()
            .map(|connector| connector.id.clone())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let record = validate_input(&input, &id, previous.as_ref(), &existing)?;

        for entry in &input.env {
            if let Some(value) = entry.value.as_deref() {
                self.vault.set(
                    &secret_account(&id, SecretKind::Env, entry.key.trim()),
                    value,
                )?;
            }
        }
        for entry in &input.headers {
            if let Some(value) = entry.value.as_deref() {
                self.vault.set(
                    &secret_account(&id, SecretKind::Header, entry.key.trim()),
                    value.trim(),
                )?;
            }
        }
        self.config.mutate(|config| {
            if let Some(slot) = config
                .connectors
                .iter_mut()
                .find(|connector| connector.id == record.id)
            {
                *slot = record.clone();
            } else {
                if config.connectors.len() >= MAX_CONNECTORS {
                    return Err(AppError::Message(format!(
                        "Pi Desktop supports up to {MAX_CONNECTORS} connectors"
                    )));
                }
                config.connectors.push(record.clone());
            }
            Ok(())
        })?;
        if let Some(previous) = previous {
            self.delete_removed_secrets(&previous, &record);
        }
        Ok(record)
    }

    pub async fn delete(
        &self,
        manager: Option<Arc<ProjectManager>>,
        id: &str,
    ) -> AppResult<ConnectorChangeResult> {
        let _guard = self.lock.lock().await;
        let removed = self.config.mutate(|config| {
            let index = config
                .connectors
                .iter()
                .position(|connector| connector.id == id)
                .ok_or_else(|| AppError::Message("That connector no longer exists".into()))?;
            Ok(config.connectors.remove(index))
        })?;
        let mut warnings = Vec::new();
        if self.delete_all_secrets(&removed).is_err() {
            warnings.push(format!(
                "{} was removed, but some of its Credential Manager entries could not be deleted.",
                removed.name
            ));
        }
        Ok(self.apply(manager, warnings).await)
    }

    pub async fn set_enabled(
        &self,
        manager: Option<Arc<ProjectManager>>,
        id: &str,
        enabled: bool,
    ) -> AppResult<ConnectorChangeResult> {
        let _guard = self.lock.lock().await;
        self.config.mutate(|config| {
            let connector = config
                .connectors
                .iter_mut()
                .find(|connector| connector.id == id)
                .ok_or_else(|| AppError::Message("That connector no longer exists".into()))?;
            connector.enabled = enabled;
            Ok(())
        })?;
        Ok(self.apply(manager, Vec::new()).await)
    }

    /// Imports a Claude Desktop/Cursor/Claude Code `mcpServers` document, a
    /// VS Code `servers` document, or a bare map of server entries.
    pub async fn import(
        &self,
        manager: Option<Arc<ProjectManager>>,
        document: &str,
    ) -> AppResult<ConnectorChangeResult> {
        let _guard = self.lock.lock().await;
        let (inputs, mut warnings) = parse_import(document)?;
        let mut imported = 0;
        for mut input in inputs {
            let existing = self.list();
            let key = normalized_name(&input.name);
            if let Some(previous) = existing
                .iter()
                .find(|connector| normalized_name(&connector.name) == key)
            {
                input.id = Some(previous.id.clone());
            }
            let name = input.name.clone();
            match self.save_unlocked(input) {
                Ok(_) => imported += 1,
                Err(error) => warnings.push(format!("Skipped {name}: {error}")),
            }
        }
        if imported == 0 {
            return Err(AppError::Message(if warnings.is_empty() {
                "No MCP servers were found in that configuration".into()
            } else {
                warnings.join(" ")
            }));
        }
        Ok(self.apply(manager, warnings).await)
    }

    pub async fn reload(&self, manager: Option<Arc<ProjectManager>>) -> ConnectorChangeResult {
        let _guard = self.lock.lock().await;
        self.apply(manager, Vec::new()).await
    }

    /// Reloads only settled Pi processes, following the package quiesce/restore
    /// pattern. Busy projects keep running; the change applies on their next start.
    async fn apply(
        &self,
        manager: Option<Arc<ProjectManager>>,
        mut warnings: Vec<String>,
    ) -> ConnectorChangeResult {
        let mut restarted_project_ids = Vec::new();
        if let Some(manager) = manager {
            match manager.quiesce_for_package_change(None).await {
                Ok(targets) => {
                    warnings.extend(manager.restore_quiesced_projects(&targets).await);
                    restarted_project_ids = targets;
                }
                Err(error) => warnings.push(format!(
                    "Saved. Pi was not reloaded: {error}. Use Reload when the work finishes."
                )),
            }
        }
        ConnectorChangeResult {
            connectors: self.list(),
            restarted_project_ids,
            warnings,
        }
    }

    fn delete_removed_secrets(&self, previous: &ConnectorRecord, next: &ConnectorRecord) {
        let env = next
            .env_keys
            .iter()
            .map(String::as_str)
            .collect::<HashSet<_>>();
        let headers = next
            .header_keys
            .iter()
            .map(|key| key.to_ascii_lowercase())
            .collect::<HashSet<_>>();
        for key in previous
            .env_keys
            .iter()
            .filter(|key| !env.contains(key.as_str()))
        {
            let _ = self
                .vault
                .delete(&secret_account(&previous.id, SecretKind::Env, key));
        }
        for key in previous
            .header_keys
            .iter()
            .filter(|key| !headers.contains(&key.to_ascii_lowercase()))
        {
            let _ = self
                .vault
                .delete(&secret_account(&previous.id, SecretKind::Header, key));
        }
    }

    fn delete_all_secrets(&self, connector: &ConnectorRecord) -> AppResult<()> {
        let mut result = Ok(());
        for key in &connector.env_keys {
            if let Err(error) =
                self.vault
                    .delete(&secret_account(&connector.id, SecretKind::Env, key))
            {
                result = Err(error);
            }
        }
        for key in &connector.header_keys {
            if let Err(error) =
                self.vault
                    .delete(&secret_account(&connector.id, SecretKind::Header, key))
            {
                result = Err(error);
            }
        }
        result
    }
}

/// What a Pi spawn needs to load the connectors extension.
pub struct LaunchPlan {
    pub extension_path: PathBuf,
    pub manifest_path: PathBuf,
    pub environment: Vec<(String, Zeroizing<String>)>,
}

static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Prepares the extension and secret-free manifest for a Pi spawn. Returns
/// `None` when no connector is enabled so Pi starts exactly as before.
pub fn prepare_launch(config: &ConfigStore) -> AppResult<Option<LaunchPlan>> {
    prepare_launch_with(config, &KeyringVault)
}

fn prepare_launch_with(
    config: &ConfigStore,
    vault: &dyn SecretVault,
) -> AppResult<Option<LaunchPlan>> {
    let connectors = config.snapshot().connectors;
    if !connectors.iter().any(|connector| connector.enabled) {
        return Ok(None);
    }
    let (manifest, environment) = build_manifest(&connectors, vault);
    let directory = config.directory().join("connectors");
    let extension_path = directory.join(EXTENSION_FILE);
    let manifest_path = directory.join(MANIFEST_FILE);
    let _guard = WRITE_LOCK
        .lock()
        .map_err(|_| AppError::Message("Connector files are unavailable".into()))?;
    fs::create_dir_all(&directory)?;
    write_if_changed(&extension_path, EXTENSION_SOURCE.as_bytes())?;
    write_if_changed(&manifest_path, &serde_json::to_vec_pretty(&manifest)?)?;
    Ok(Some(LaunchPlan {
        extension_path,
        manifest_path,
        environment,
    }))
}

fn write_if_changed(path: &Path, bytes: &[u8]) -> AppResult<()> {
    if fs::read(path).is_ok_and(|current| current == bytes) {
        return Ok(());
    }
    let parent = path
        .parent()
        .ok_or_else(|| AppError::Message("Invalid connector path".into()))?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    std::io::Write::write_all(temp.as_file_mut(), bytes)?;
    temp.as_file_mut().sync_all()?;
    temp.persist(path)
        .map_err(|error| AppError::Io(error.error))?;
    Ok(())
}

/// Builds the runtime manifest in the common `mcpServers` shape. Secret values
/// are replaced by `${PI_DESKTOP_MCP_SECRET_n}` placeholders whose values are
/// returned separately for the Pi process environment.
fn build_manifest(
    connectors: &[ConnectorRecord],
    vault: &dyn SecretVault,
) -> (Value, Vec<(String, Zeroizing<String>)>) {
    let mut servers = Map::new();
    let mut missing = Map::new();
    let mut environment = Vec::new();
    let mut placeholder = |value: Zeroizing<String>| {
        let name = format!("{SECRET_ENV_PREFIX}{}", environment.len());
        let reference = format!("${{{name}}}");
        environment.push((name, value));
        reference
    };
    for connector in connectors.iter().filter(|connector| connector.enabled) {
        let mut entry = Map::new();
        let mut absent = Vec::new();
        match connector.transport {
            ConnectorTransport::Stdio => {
                entry.insert("command".into(), json!(connector.command));
                entry.insert("args".into(), json!(connector.args));
                if let Some(cwd) = &connector.cwd {
                    entry.insert("cwd".into(), json!(cwd));
                }
                let mut env = Map::new();
                for key in &connector.env_keys {
                    match vault.get(&secret_account(&connector.id, SecretKind::Env, key)) {
                        Some(value) => {
                            env.insert(key.clone(), Value::String(placeholder(value)));
                        }
                        None => absent.push(Value::String(key.clone())),
                    }
                }
                entry.insert("env".into(), Value::Object(env));
            }
            ConnectorTransport::Http => {
                entry.insert("url".into(), json!(connector.url));
                let mut headers = Map::new();
                for key in &connector.header_keys {
                    match vault.get(&secret_account(&connector.id, SecretKind::Header, key)) {
                        Some(value) => {
                            headers.insert(key.clone(), Value::String(placeholder(value)));
                        }
                        None => absent.push(Value::String(key.clone())),
                    }
                }
                entry.insert("headers".into(), Value::Object(headers));
            }
        }
        if let Some(timeout) = connector.timeout_seconds {
            entry.insert("timeout".into(), json!(timeout));
        }
        if let Some(exposure) = &connector.exposure {
            entry.insert("exposure".into(), json!(exposure));
        }
        if let Some(description) = &connector.description {
            entry.insert("description".into(), json!(description));
        }
        if !absent.is_empty() {
            missing.insert(connector.name.clone(), Value::Array(absent));
        }
        servers.insert(connector.name.clone(), Value::Object(entry));
    }
    let manifest = json!({
        "version": 1,
        "mcpServers": servers,
        "missingSecrets": missing,
    });
    (manifest, environment)
}

fn validate_input(
    input: &ConnectorInput,
    id: &str,
    previous: Option<&ConnectorRecord>,
    existing: &[ConnectorRecord],
) -> AppResult<ConnectorRecord> {
    let name = input.name.trim();
    validate_name(name)?;
    let key = normalized_name(name);
    if existing
        .iter()
        .any(|connector| connector.id != id && normalized_name(&connector.name) == key)
    {
        return Err(AppError::Message(format!(
            "A connector named {name} already exists"
        )));
    }
    let description = optional_text(input.description.as_deref());
    if let Some(description) = &description
        && (description.chars().count() > MAX_DESCRIPTION_CHARS
            || description.chars().any(char::is_control))
    {
        return Err(AppError::Message(format!(
            "Descriptions must be one line of at most {MAX_DESCRIPTION_CHARS} characters"
        )));
    }
    if let Some(timeout) = input.timeout_seconds
        && !(1..=MAX_TIMEOUT_SECONDS).contains(&timeout)
    {
        return Err(AppError::Message(format!(
            "Timeout must be between 1 and {MAX_TIMEOUT_SECONDS} seconds"
        )));
    }
    let exposure = optional_text(input.exposure.as_deref());
    if let Some(exposure) = &exposure
        && !EXPOSURES.contains(&exposure.as_str())
    {
        return Err(AppError::Message(
            "Exposure must be direct, deferred, codemode, or hidden".into(),
        ));
    }

    let mut record = ConnectorRecord {
        id: id.to_owned(),
        name: name.to_owned(),
        enabled: input.enabled,
        transport: input.transport,
        command: None,
        args: Vec::new(),
        cwd: None,
        url: None,
        env_keys: Vec::new(),
        header_keys: Vec::new(),
        timeout_seconds: input.timeout_seconds,
        exposure,
        description,
    };
    match input.transport {
        ConnectorTransport::Stdio => {
            if !input.headers.is_empty() {
                return Err(AppError::Message(
                    "Headers apply only to HTTP connectors".into(),
                ));
            }
            let command = optional_text(input.command.as_deref()).ok_or_else(|| {
                AppError::Message("Enter the command that starts the server".into())
            })?;
            if command.chars().count() > MAX_COMMAND_CHARS
                || command.starts_with('-')
                || command.chars().any(char::is_control)
            {
                return Err(AppError::Message("The command is invalid".into()));
            }
            if input.args.len() > MAX_ARGS {
                return Err(AppError::Message(format!(
                    "Connectors accept at most {MAX_ARGS} arguments"
                )));
            }
            if input.args.iter().any(|arg| {
                arg.chars().count() > MAX_ARG_CHARS
                    || arg.chars().any(|char| char.is_control() && char != '\t')
            }) {
                return Err(AppError::Message(
                    "Arguments must be single lines of at most 4096 characters".into(),
                ));
            }
            let cwd = optional_text(input.cwd.as_deref());
            if let Some(cwd) = &cwd
                && (cwd.chars().count() > MAX_COMMAND_CHARS || cwd.chars().any(char::is_control))
            {
                return Err(AppError::Message("The working directory is invalid".into()));
            }
            record.command = Some(command);
            record.args = input.args.clone();
            record.cwd = cwd;
            record.env_keys = validate_secrets(
                &input.env,
                SecretKind::Env,
                previous.map(|connector| connector.env_keys.as_slice()),
            )?;
        }
        ConnectorTransport::Http => {
            if !input.env.is_empty() {
                return Err(AppError::Message(
                    "Environment variables apply only to command connectors".into(),
                ));
            }
            let url = optional_text(input.url.as_deref())
                .ok_or_else(|| AppError::Message("Enter the server URL".into()))?;
            let loopback = validate_url(&url)?;
            record.header_keys = validate_secrets(
                &input.headers,
                SecretKind::Header,
                previous.map(|connector| connector.header_keys.as_slice()),
            )?;
            if !record.header_keys.is_empty()
                && !url.to_ascii_lowercase().starts_with("https://")
                && !loopback
            {
                return Err(AppError::Message(
                    "Use an https:// URL to send headers to a remote server".into(),
                ));
            }
            record.url = Some(url);
        }
    }
    Ok(record)
}

fn validate_secrets(
    entries: &[SecretEntryInput],
    kind: SecretKind,
    previous: Option<&[String]>,
) -> AppResult<Vec<String>> {
    let (limit, label) = match kind {
        SecretKind::Env => (MAX_ENV_ENTRIES, "environment variables"),
        SecretKind::Header => (MAX_HEADER_ENTRIES, "headers"),
    };
    if entries.len() > limit {
        return Err(AppError::Message(format!(
            "Connectors accept at most {limit} {label}"
        )));
    }
    let mut seen = HashSet::new();
    let mut keys = Vec::with_capacity(entries.len());
    for entry in entries {
        let key = entry.key.trim();
        let valid = match kind {
            SecretKind::Env => is_env_key(key),
            SecretKind::Header => is_header_name(key),
        };
        if !valid {
            return Err(AppError::Message(match kind {
                SecretKind::Env => format!(
                    "{} is not a valid environment variable name",
                    printable(key)
                ),
                SecretKind::Header => format!("{} is not a valid header name", printable(key)),
            }));
        }
        if kind == SecretKind::Header
            && RESERVED_HEADERS.contains(&key.to_ascii_lowercase().as_str())
        {
            return Err(AppError::Message(format!(
                "{key} is managed by the MCP client and cannot be set"
            )));
        }
        if !seen.insert(key.to_ascii_lowercase()) {
            return Err(AppError::Message(format!("{key} is listed more than once")));
        }
        match entry.value.as_deref() {
            Some(value) => {
                let value = if kind == SecretKind::Header {
                    value.trim()
                } else {
                    value
                };
                if value.is_empty() {
                    return Err(AppError::Message(format!("Enter a value for {key}")));
                }
                if value.chars().count() > MAX_SECRET_CHARS {
                    return Err(AppError::Message(format!(
                        "The value for {key} is longer than {MAX_SECRET_CHARS} characters"
                    )));
                }
                let invalid = match kind {
                    SecretKind::Env => value.contains('\0'),
                    SecretKind::Header => {
                        value.chars().any(|char| char.is_control() && char != '\t')
                    }
                };
                if invalid {
                    return Err(AppError::Message(format!(
                        "The value for {key} contains characters that are not allowed"
                    )));
                }
            }
            None => {
                let stored = previous.is_some_and(|keys| {
                    keys.iter()
                        .any(|existing| existing.eq_ignore_ascii_case(key))
                });
                if !stored {
                    return Err(AppError::Message(format!("Enter a value for {key}")));
                }
            }
        }
        keys.push(key.to_owned());
    }
    Ok(keys)
}

fn validate_name(name: &str) -> AppResult<()> {
    if name.is_empty()
        || name.chars().count() > MAX_NAME_CHARS
        || !name
            .chars()
            .all(|char| char.is_ascii_alphanumeric() || char == '_' || char == '-')
    {
        return Err(AppError::Message(format!(
            "Connector names use 1-{MAX_NAME_CHARS} letters, digits, _ or -"
        )));
    }
    Ok(())
}

/// Returns whether the URL points at a loopback host.
fn validate_url(url: &str) -> AppResult<bool> {
    if url.chars().count() > MAX_URL_CHARS || url.chars().any(|char| char.is_control()) {
        return Err(AppError::Message("The server URL is invalid".into()));
    }
    let lower = url.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .ok_or_else(|| AppError::Message("Server URLs must start with https://".into()))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.contains('@') {
        return Err(AppError::Message(
            "Do not embed credentials in the URL; add an Authorization header instead".into(),
        ));
    }
    if [
        "token=",
        "password=",
        "access_token=",
        "api_key=",
        "apikey=",
        "secret=",
    ]
    .iter()
    .any(|needle| rest.contains(needle))
    {
        return Err(AppError::Message(
            "Do not embed credentials in the URL; add a header instead".into(),
        ));
    }
    let host = if let Some(bracketed) = authority.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or_default()
    } else {
        authority.split(':').next().unwrap_or_default()
    };
    if host.is_empty() || host.contains(char::is_whitespace) {
        return Err(AppError::Message("The server URL has no host".into()));
    }
    Ok(matches!(host, "localhost" | "127.0.0.1" | "::1") || host.ends_with(".localhost"))
}

fn is_env_key(key: &str) -> bool {
    let mut chars = key.chars();
    key.len() <= MAX_KEY_CHARS
        && chars
            .next()
            .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && chars.all(|char| char.is_ascii_alphanumeric() || char == '_')
        && !key.to_ascii_uppercase().starts_with(SECRET_ENV_PREFIX)
        && !key.eq_ignore_ascii_case(MANIFEST_ENV)
}

fn is_header_name(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= MAX_KEY_CHARS
        && key
            .chars()
            .all(|char| char.is_ascii_alphanumeric() || "!#$%&'*+-.^_`|~".contains(char))
}

fn optional_text(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn printable(value: &str) -> String {
    let shortened = value.chars().take(48).collect::<String>();
    format!("{shortened:?}")
}

/// Server names that differ only in case, `-` and `_` refer to the same Pi tool
/// namespace, so they are treated as duplicates.
pub fn normalized_name(name: &str) -> String {
    name.trim().to_ascii_lowercase().replace('-', "_")
}

fn parse_import(document: &str) -> AppResult<(Vec<ConnectorInput>, Vec<String>)> {
    if document.len() > MAX_IMPORT_BYTES {
        return Err(AppError::Message(
            "That configuration is larger than 256 KB".into(),
        ));
    }
    let value = serde_json::from_str::<Value>(document.trim()).map_err(|error| {
        AppError::Message(format!(
            "Paste a JSON object with an mcpServers map ({})",
            error
                .to_string()
                .split(" at ")
                .next()
                .unwrap_or("invalid JSON")
        ))
    })?;
    let root = value
        .as_object()
        .ok_or_else(|| AppError::Message("Paste a JSON object with an mcpServers map".into()))?;
    let servers = root
        .get("mcpServers")
        .or_else(|| root.get("servers"))
        .and_then(Value::as_object)
        .unwrap_or(root);
    let mut warnings = Vec::new();
    let mut inputs = Vec::new();
    let mut names = HashSet::new();
    for (name, entry) in servers {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        if !names.insert(normalized_name(name)) {
            warnings.push(format!("Skipped {}: duplicate name", printable(name)));
            continue;
        }
        match import_entry(name, entry) {
            Ok(Some(input)) => inputs.push(input),
            Ok(None) => {}
            Err(error) => warnings.push(format!("Skipped {}: {error}", printable(name))),
        }
    }
    if inputs.len() > MAX_CONNECTORS {
        return Err(AppError::Message(format!(
            "Pi Desktop supports up to {MAX_CONNECTORS} connectors"
        )));
    }
    Ok((inputs, warnings))
}

fn import_entry(name: &str, entry: &Map<String, Value>) -> AppResult<Option<ConnectorInput>> {
    let kind = entry
        .get("type")
        .or_else(|| entry.get("transport"))
        .and_then(Value::as_str)
        .map(str::to_ascii_lowercase);
    let command = entry.get("command").and_then(Value::as_str);
    let url = entry
        .get("url")
        .or_else(|| entry.get("serverUrl"))
        .and_then(Value::as_str);
    let transport = match (kind.as_deref(), command, url) {
        (Some("sse"), _, _) => {
            return Err(AppError::Message(
                "the legacy SSE transport is not supported; use the server's streamable HTTP URL"
                    .into(),
            ));
        }
        (Some("stdio" | "local"), Some(_), _) | (None, Some(_), _) => ConnectorTransport::Stdio,
        (Some("http" | "streamable-http" | "streamablehttp" | "remote"), _, Some(_))
        | (None, None, Some(_)) => ConnectorTransport::Http,
        (None, None, None)
            if entry
                .keys()
                .all(|key| key == "enabled" || key == "disabled") =>
        {
            return Ok(None);
        }
        _ => {
            return Err(AppError::Message(
                "entries need a command or an http(s) URL".into(),
            ));
        }
    };
    let args = match entry.get("args") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(values)) => values
            .iter()
            .map(|value| match value {
                Value::String(value) => Ok(value.clone()),
                Value::Number(value) => Ok(value.to_string()),
                Value::Bool(value) => Ok(value.to_string()),
                _ => Err(AppError::Message("args must be strings".into())),
            })
            .collect::<AppResult<Vec<_>>>()?,
        Some(_) => return Err(AppError::Message("args must be an array".into())),
    };
    let secret_map = |field: &str| -> AppResult<Vec<SecretEntryInput>> {
        match entry.get(field) {
            None | Some(Value::Null) => Ok(Vec::new()),
            Some(Value::Object(values)) => values
                .iter()
                .map(|(key, value)| match value {
                    Value::String(value) => Ok(SecretEntryInput {
                        key: key.clone(),
                        value: Some(value.clone()),
                    }),
                    Value::Number(value) => Ok(SecretEntryInput {
                        key: key.clone(),
                        value: Some(value.to_string()),
                    }),
                    Value::Bool(value) => Ok(SecretEntryInput {
                        key: key.clone(),
                        value: Some(value.to_string()),
                    }),
                    _ => Err(AppError::Message(format!("{field} values must be strings"))),
                })
                .collect(),
            Some(_) => Err(AppError::Message(format!("{field} must be an object"))),
        }
    };
    let timeout_seconds = entry
        .get("timeout")
        .and_then(Value::as_u64)
        .or_else(|| {
            entry
                .get("requestTimeoutMs")
                .and_then(Value::as_u64)
                .map(|millis| millis.div_ceil(1000))
        })
        .map(|seconds| seconds.clamp(1, u64::from(MAX_TIMEOUT_SECONDS)) as u32);
    let enabled = entry
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true)
        && !entry
            .get("disabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let exposure = entry
        .get("exposure")
        .and_then(Value::as_str)
        .filter(|value| EXPOSURES.contains(value))
        .map(str::to_owned);
    Ok(Some(ConnectorInput {
        id: None,
        name: name.to_owned(),
        enabled,
        transport,
        command: (transport == ConnectorTransport::Stdio)
            .then(|| command.unwrap_or_default().to_owned()),
        args,
        cwd: entry.get("cwd").and_then(Value::as_str).map(str::to_owned),
        url: (transport == ConnectorTransport::Http).then(|| url.unwrap_or_default().to_owned()),
        env: if transport == ConnectorTransport::Stdio {
            secret_map("env")?
        } else {
            Vec::new()
        },
        headers: if transport == ConnectorTransport::Http {
            secret_map("headers")?
        } else {
            Vec::new()
        },
        timeout_seconds,
        exposure,
        description: entry
            .get("description")
            .and_then(Value::as_str)
            .map(|text| text.chars().take(MAX_DESCRIPTION_CHARS).collect()),
    }))
}

#[cfg(test)]
mod tests {
    use std::{collections::HashMap, sync::Arc};

    use parking_lot::Mutex;
    use zeroize::Zeroizing;

    use super::{
        ConnectorInput, ConnectorManager, ConnectorTransport, SecretEntryInput, SecretVault,
        build_manifest, parse_import, prepare_launch_with,
    };
    use crate::{
        config::ConfigStore,
        error::{AppError, AppResult},
        models::AppConfig,
    };

    #[derive(Default)]
    struct MemoryVault(Mutex<HashMap<String, String>>);

    impl SecretVault for MemoryVault {
        fn get(&self, account: &str) -> Option<Zeroizing<String>> {
            self.0.lock().get(account).cloned().map(Zeroizing::new)
        }

        fn set(&self, account: &str, value: &str) -> AppResult<()> {
            self.0.lock().insert(account.to_owned(), value.to_owned());
            Ok(())
        }

        fn delete(&self, account: &str) -> AppResult<()> {
            self.0.lock().remove(account);
            Ok(())
        }
    }

    fn setup() -> (
        tempfile::TempDir,
        Arc<ConfigStore>,
        Arc<MemoryVault>,
        Arc<ConnectorManager>,
    ) {
        let directory = tempfile::tempdir().unwrap();
        let config = Arc::new(ConfigStore::for_test(
            directory.path().join("config.json"),
            AppConfig::default(),
        ));
        let vault = Arc::new(MemoryVault::default());
        let manager = ConnectorManager::with_vault(config.clone(), vault.clone());
        (directory, config, vault, manager)
    }

    fn secret(key: &str, value: Option<&str>) -> SecretEntryInput {
        SecretEntryInput {
            key: key.into(),
            value: value.map(str::to_owned),
        }
    }

    fn stdio(name: &str, env: Vec<SecretEntryInput>) -> ConnectorInput {
        ConnectorInput {
            id: None,
            name: name.into(),
            enabled: true,
            transport: ConnectorTransport::Stdio,
            command: Some("npx".into()),
            args: vec![
                "-y".into(),
                "@modelcontextprotocol/server-everything".into(),
            ],
            cwd: None,
            url: None,
            env,
            headers: Vec::new(),
            timeout_seconds: None,
            exposure: None,
            description: None,
        }
    }

    fn http(name: &str, url: &str, headers: Vec<SecretEntryInput>) -> ConnectorInput {
        ConnectorInput {
            transport: ConnectorTransport::Http,
            command: None,
            args: Vec::new(),
            url: Some(url.into()),
            env: Vec::new(),
            headers,
            ..stdio(name, Vec::new())
        }
    }

    fn message(error: AppError) -> String {
        error.to_string()
    }

    #[tokio::test]
    async fn stores_secret_values_only_in_the_vault() {
        let (directory, config, vault, manager) = setup();
        let result = manager
            .save(
                None,
                stdio(
                    "github",
                    vec![secret("GITHUB_TOKEN", Some("ghp_supersecret"))],
                ),
            )
            .await
            .unwrap();
        let connector = &result.connectors[0];
        assert_eq!(connector.env_keys, ["GITHUB_TOKEN"]);
        assert_eq!(
            vault
                .get(&format!("{}/env/GITHUB_TOKEN", connector.id))
                .as_deref()
                .map(String::as_str),
            Some("ghp_supersecret")
        );
        let persisted = std::fs::read_to_string(directory.path().join("config.json")).unwrap();
        assert!(persisted.contains("GITHUB_TOKEN"));
        assert!(!persisted.contains("ghp_supersecret"));
        assert!(!format!("{:?}", config.snapshot()).contains("ghp_supersecret"));
        assert!(!format!("{:?}", secret("A", Some("ghp_supersecret"))).contains("ghp_supersecret"));
    }

    #[tokio::test]
    async fn edits_keep_replace_and_delete_secrets() {
        let (_directory, _config, vault, manager) = setup();
        let saved = manager
            .save(
                None,
                stdio(
                    "tools",
                    vec![secret("KEEP", Some("one")), secret("DROP", Some("two"))],
                ),
            )
            .await
            .unwrap();
        let id = saved.connectors[0].id.clone();

        let mut edit = stdio(
            "tools-renamed",
            vec![secret("KEEP", None), secret("NEW", Some("three"))],
        );
        edit.id = Some(id.clone());
        let edited = manager.save(None, edit).await.unwrap();
        assert_eq!(edited.connectors[0].name, "tools-renamed");
        assert_eq!(edited.connectors[0].env_keys, ["KEEP", "NEW"]);
        let stored = vault.0.lock().clone();
        assert_eq!(
            stored.get(&format!("{id}/env/KEEP")).map(String::as_str),
            Some("one")
        );
        assert_eq!(
            stored.get(&format!("{id}/env/NEW")).map(String::as_str),
            Some("three")
        );
        assert!(!stored.contains_key(&format!("{id}/env/DROP")));

        let mut missing = stdio("tools-renamed", vec![secret("UNKNOWN", None)]);
        missing.id = Some(id.clone());
        assert!(message(manager.save(None, missing).await.unwrap_err()).contains("UNKNOWN"));

        manager.delete(None, &id).await.unwrap();
        assert!(vault.0.lock().is_empty());
        assert!(manager.list().is_empty());
    }

    #[tokio::test]
    async fn validates_names_urls_and_headers_without_echoing_values() {
        let (_directory, _config, _vault, manager) = setup();
        manager
            .save(None, stdio("my-server", Vec::new()))
            .await
            .unwrap();
        for (input, expected) in [
            (stdio("My_Server", Vec::new()), "already exists"),
            (stdio("bad name", Vec::new()), "letters, digits"),
            (
                http("web", "https://user:pass@example.com/mcp", Vec::new()),
                "credentials",
            ),
            (
                http("web", "https://example.com/mcp?api_key=abc", Vec::new()),
                "credentials",
            ),
            (http("web", "ftp://example.com", Vec::new()), "https://"),
            (
                http(
                    "web",
                    "http://example.com/mcp",
                    vec![secret("Authorization", Some("Bearer x"))],
                ),
                "https://",
            ),
            (
                http(
                    "web",
                    "https://example.com/mcp",
                    vec![secret("Mcp-Session-Id", Some("x"))],
                ),
                "managed",
            ),
            (
                http(
                    "web",
                    "https://example.com/mcp",
                    vec![secret("X-Key", Some("leak-me\r\nInjected: 1"))],
                ),
                "not allowed",
            ),
            (
                stdio("env", vec![secret("PI_DESKTOP_MCP_SECRET_0", Some("x"))]),
                "not a valid",
            ),
            (stdio("env", vec![secret("A", Some(""))]), "Enter a value"),
        ] {
            let error = message(manager.save(None, input).await.unwrap_err());
            assert!(
                error.contains(expected),
                "{error} should contain {expected}"
            );
            assert!(!error.contains("leak-me"));
        }
        manager
            .save(
                None,
                http(
                    "local",
                    "http://127.0.0.1:3000/mcp",
                    vec![secret("Authorization", Some("Bearer local"))],
                ),
            )
            .await
            .unwrap();
    }

    #[test]
    fn parses_common_mcp_server_documents() {
        let (inputs, warnings) = parse_import(
            r#"{
              "mcpServers": {
                "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."], "env": { "DEBUG": 1 } },
                "docs": { "type": "http", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer t" }, "disabled": true },
                "legacy": { "type": "sse", "url": "https://example.com/sse" },
                "override": { "enabled": false }
              }
            }"#,
        )
        .unwrap();
        assert_eq!(inputs.len(), 2);
        let filesystem = inputs
            .iter()
            .find(|input| input.name == "filesystem")
            .unwrap();
        assert_eq!(filesystem.transport, ConnectorTransport::Stdio);
        assert_eq!(filesystem.env[0].value.as_deref(), Some("1"));
        let docs = inputs.iter().find(|input| input.name == "docs").unwrap();
        assert_eq!(docs.transport, ConnectorTransport::Http);
        assert!(!docs.enabled);
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("SSE"));

        let (vscode, _) = parse_import(
            r#"{ "servers": { "s": { "type": "stdio", "command": "uvx", "args": ["x"] } } }"#,
        )
        .unwrap();
        assert_eq!(vscode[0].command.as_deref(), Some("uvx"));
        let (bare, _) =
            parse_import(r#"{ "remote": { "serverUrl": "https://x.dev/mcp" } }"#).unwrap();
        assert_eq!(bare[0].url.as_deref(), Some("https://x.dev/mcp"));
        assert!(parse_import("[1]").is_err());
        assert!(parse_import("{").is_err());
    }

    #[tokio::test]
    async fn import_updates_existing_connectors_by_name() {
        let (_directory, _config, vault, manager) = setup();
        let first = manager
            .import(
                None,
                r#"{ "mcpServers": { "search": { "url": "https://a.dev/mcp", "headers": { "Authorization": "Bearer one" } } } }"#,
            )
            .await
            .unwrap();
        let id = first.connectors[0].id.clone();
        let second = manager
            .import(
                None,
                r#"{ "mcpServers": { "search": { "url": "https://b.dev/mcp" }, "bad name": { "command": "x" } } }"#,
            )
            .await
            .unwrap();
        assert_eq!(second.connectors.len(), 1);
        assert_eq!(second.connectors[0].id, id);
        assert_eq!(
            second.connectors[0].url.as_deref(),
            Some("https://b.dev/mcp")
        );
        assert!(
            second
                .warnings
                .iter()
                .any(|warning| warning.contains("bad name"))
        );
        assert!(vault.0.lock().is_empty(), "removed headers are deleted");
    }

    #[tokio::test]
    async fn launch_manifest_uses_placeholders_and_skips_disabled_connectors() {
        let (directory, config, vault, manager) = setup();
        assert!(
            prepare_launch_with(&config, vault.as_ref())
                .unwrap()
                .is_none()
        );
        manager
            .save(
                None,
                http(
                    "docs",
                    "https://example.com/mcp",
                    vec![secret("Authorization", Some("Bearer hidden-token"))],
                ),
            )
            .await
            .unwrap();
        let mut off = stdio("off", vec![secret("OFF_TOKEN", Some("off-token"))]);
        off.enabled = false;
        manager.save(None, off).await.unwrap();
        let local = manager
            .save(
                None,
                stdio("local", vec![secret("TOKEN", Some("local-token"))]),
            )
            .await
            .unwrap();
        let local_id = local
            .connectors
            .iter()
            .find(|connector| connector.name == "local")
            .unwrap()
            .id
            .clone();
        vault.delete(&format!("{local_id}/env/TOKEN")).unwrap();

        let plan = prepare_launch_with(&config, vault.as_ref())
            .unwrap()
            .unwrap();
        let manifest = std::fs::read_to_string(&plan.manifest_path).unwrap();
        assert!(plan.manifest_path.starts_with(directory.path()));
        assert!(plan.extension_path.exists());
        assert!(manifest.contains("${PI_DESKTOP_MCP_SECRET_0}"));
        assert!(!manifest.contains("hidden-token"));
        assert!(!manifest.contains("\"off\""));
        let value: serde_json::Value = serde_json::from_str(&manifest).unwrap();
        assert_eq!(value["missingSecrets"]["local"][0], "TOKEN");
        assert_eq!(plan.environment.len(), 1);
        assert_eq!(plan.environment[0].0, "PI_DESKTOP_MCP_SECRET_0");
        assert_eq!(plan.environment[0].1.as_str(), "Bearer hidden-token");

        let (again, _) = build_manifest(&config.snapshot().connectors, vault.as_ref());
        assert_eq!(again, value);
    }
}
