use std::{path::PathBuf, sync::Arc};

use serde_json::{Map, Value};
use tauri::{State, ipc::Channel};
use uuid::Uuid;

use crate::{
    changes::{self, ChangesReport, FileDiff},
    connectors::{ConnectorChangeResult, ConnectorInput, ConnectorManager, ConnectorRecord},
    error::{AppError, AppResult},
    manager::ProjectManager,
    models::{
        AppEvent, AppSettings, BootstrapState, PackageCatalogPage, PackageCatalogQuery,
        PackageOperationRequest, PackageOperationResult, PackageProgress, PackageScope,
        PiEnvironmentReport, PiPackageRecord, PiUpdateReport, ProjectRecord, PromptImage,
        ProviderCredentialStatus, SessionPage, SessionSummary, SettingsPatch, TerminalEvent,
        TerminalInfo, TerminalShell, TerminalShellOption,
    },
    packages::PiPackageManager,
    project_files, sessions,
    terminal::{self, EventSink, TerminalManager},
};

pub struct AppState {
    pub manager: Arc<ProjectManager>,
    pub packages: Arc<PiPackageManager>,
    pub connectors: Arc<ConnectorManager>,
    pub terminals: Arc<TerminalManager>,
}

#[tauri::command]
pub async fn initialize(
    on_event: Channel<AppEvent>,
    state: State<'_, AppState>,
) -> AppResult<BootstrapState> {
    state.manager.set_channel(on_event);
    // A (re)loaded WebView has no terminal tabs; don't leave orphaned shells.
    let terminals = state.terminals.clone();
    tokio::task::spawn_blocking(move || terminals.close_all())
        .await
        .map_err(|error| AppError::Message(format!("Terminal cleanup failed: {error}")))?;
    let manager = state.manager.clone();
    let environment = tokio::task::spawn_blocking(move || manager.diagnose_pi())
        .await
        .map_err(|error| AppError::Message(format!("Pi check failed: {error}")))?;
    let config = state.manager.config.snapshot();
    Ok(BootstrapState {
        settings: config.settings,
        projects: config.projects,
        environment,
        providers: state
            .manager
            .credentials
            .list_statuses_without_app_credentials(),
        dismissed_notification_keys: config.dismissed_notification_keys,
        cached_command_catalogs: config.cached_command_catalogs,
        cached_session_summaries: config.cached_session_summaries,
        chat_marks: config.chat_marks,
        startup_warning: state.manager.config.startup_warning(),
    })
}

/// Runs off the main thread: without an installed package manifest the check starts
/// `pi --version`, which would otherwise freeze the window.
#[tauri::command]
pub async fn diagnose_pi(state: State<'_, AppState>) -> AppResult<PiEnvironmentReport> {
    let manager = state.manager.clone();
    tokio::task::spawn_blocking(move || manager.diagnose_pi())
        .await
        .map_err(|error| AppError::Message(format!("Pi check failed: {error}")))
}

#[tauri::command]
pub async fn add_project(
    path: PathBuf,
    trusted: bool,
    state: State<'_, AppState>,
) -> AppResult<ProjectRecord> {
    let path = std::fs::canonicalize(path)?;
    if !path.is_dir() {
        return Err(AppError::Message("Choose a project folder".into()));
    }
    let now = chrono::Utc::now().to_rfc3339();
    state.manager.config.mutate(|config| {
        if let Some(index) = config
            .projects
            .iter()
            .position(|project| project.path == path)
        {
            let project_id = config.projects[index].id.clone();
            if config.projects[index].trusted != trusted {
                config.cached_command_catalogs.remove(&project_id);
            }
            let existing = &mut config.projects[index];
            existing.trusted = trusted;
            existing.last_opened_at = now.clone();
            config.settings.active_project_id = Some(existing.id.clone());
            return Ok(existing.clone());
        }
        let project = ProjectRecord {
            id: Uuid::new_v4().to_string(),
            name: path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("Project")
                .to_owned(),
            path: path.clone(),
            trusted,
            active_session: None,
            created_at: now.clone(),
            last_opened_at: now.clone(),
        };
        config.settings.active_project_id = Some(project.id.clone());
        config.projects.push(project.clone());
        Ok(project)
    })
}

#[tauri::command]
pub async fn remove_project(project_id: String, state: State<'_, AppState>) -> AppResult<()> {
    state.manager.stop_project(&project_id).await?;
    crate::chat_marks::forget_project(&state.manager.config, &project_id);
    let terminals = state.terminals.clone();
    let terminal_project = project_id.clone();
    tokio::task::spawn_blocking(move || terminals.close_project(&terminal_project))
        .await
        .map_err(|error| AppError::Message(format!("Terminal cleanup failed: {error}")))?;
    state.manager.config.mutate(|config| {
        let original = config.projects.len();
        config.projects.retain(|project| project.id != project_id);
        config.cached_command_catalogs.remove(&project_id);
        config.cached_session_summaries.remove(&project_id);
        config.accounts.project_accounts.remove(&project_id);
        if original == config.projects.len() {
            return Err(AppError::ProjectNotFound);
        }
        if config.settings.active_project_id.as_deref() == Some(project_id.as_str()) {
            config.settings.active_project_id =
                config.projects.first().map(|project| project.id.clone());
        }
        Ok(())
    })
}

#[tauri::command]
pub async fn update_project_trust(
    project_id: String,
    trusted: bool,
    state: State<'_, AppState>,
) -> AppResult<ProjectRecord> {
    let project = state.manager.config.mutate(|config| {
        let index = config
            .projects
            .iter()
            .position(|project| project.id == project_id)
            .ok_or(AppError::ProjectNotFound)?;
        if config.projects[index].trusted != trusted {
            config.cached_command_catalogs.remove(&project_id);
        }
        let project = &mut config.projects[index];
        project.trusted = trusted;
        Ok(project.clone())
    })?;
    if state.manager.is_running(&project_id).await {
        state.manager.restart_project(&project_id).await?;
    }
    Ok(project)
}

#[tauri::command]
pub async fn activate_project(project_id: String, state: State<'_, AppState>) -> AppResult<()> {
    state.manager.activate_project(&project_id).await
}

#[tauri::command]
pub async fn restart_project(project_id: String, state: State<'_, AppState>) -> AppResult<()> {
    state.manager.restart_project(&project_id).await
}

#[tauri::command]
pub async fn stop_project(project_id: String, state: State<'_, AppState>) -> AppResult<()> {
    state.manager.stop_project(&project_id).await
}

#[tauri::command]
pub async fn list_sessions(
    project_id: String,
    query: Option<String>,
    state: State<'_, AppState>,
) -> AppResult<Vec<SessionSummary>> {
    let project = state
        .manager
        .config
        .project(&project_id)
        .ok_or(AppError::ProjectNotFound)?;
    let should_cache = query.as_deref().is_none_or(str::is_empty);
    let sessions =
        tokio::task::spawn_blocking(move || sessions::list_sessions(&project, query.as_deref()))
            .await
            .map_err(|error| AppError::Message(format!("Session scan failed: {error}")))??;
    if should_cache {
        state
            .manager
            .config
            .cache_session_summaries(&project_id, sessions.clone());
    }
    Ok(sessions)
}

#[tauri::command]
pub async fn open_session(
    project_id: String,
    session_path: PathBuf,
    state: State<'_, AppState>,
) -> AppResult<()> {
    state.manager.open_session(&project_id, &session_path).await
}

#[tauri::command]
pub async fn new_session(project_id: String, state: State<'_, AppState>) -> AppResult<()> {
    state.manager.new_session(&project_id).await
}

#[tauri::command]
pub async fn rename_session(
    project_id: String,
    name: String,
    state: State<'_, AppState>,
) -> AppResult<()> {
    state.manager.rename_session(&project_id, name).await
}

#[tauri::command]
pub async fn trash_session(
    project_id: String,
    session_path: PathBuf,
    state: State<'_, AppState>,
) -> AppResult<()> {
    let project = state
        .manager
        .config
        .project(&project_id)
        .ok_or(AppError::ProjectNotFound)?;
    if project.active_session.as_deref() == Some(session_path.as_path()) {
        return Err(AppError::Message(
            "Switch sessions before deleting the active session".into(),
        ));
    }
    let marked_path = session_path.to_string_lossy().into_owned();
    tokio::task::spawn_blocking(move || sessions::trash_session(&project, &session_path))
        .await
        .map_err(|error| AppError::Message(format!("Unable to delete session: {error}")))??;
    crate::chat_marks::forget_session(&state.manager.config, &project_id, &marked_path);
    Ok(())
}

#[tauri::command]
pub async fn load_session_page(
    project_id: String,
    session_path: Option<PathBuf>,
    before: Option<String>,
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> AppResult<SessionPage> {
    let project = state
        .manager
        .config
        .project(&project_id)
        .ok_or(AppError::ProjectNotFound)?;
    let session = session_path
        .as_deref()
        .or(project.active_session.as_deref())
        .ok_or_else(|| AppError::Message("This session has not been written to disk yet".into()))?;
    let path = sessions::ensure_session_owned(&project, session)?;
    tokio::task::spawn_blocking(move || {
        sessions::load_message_page(&path, before.as_deref(), limit.unwrap_or(100))
    })
    .await
    .map_err(|error| AppError::Message(format!("Session page load failed: {error}")))?
}

#[tauri::command]
pub async fn send_prompt(
    project_id: String,
    text: String,
    images: Vec<PromptImage>,
    state: State<'_, AppState>,
) -> AppResult<()> {
    state
        .manager
        .send_prompt(&project_id, "prompt", text, images)
        .await
}

#[tauri::command]
pub async fn steer(
    project_id: String,
    text: String,
    images: Vec<PromptImage>,
    state: State<'_, AppState>,
) -> AppResult<()> {
    state
        .manager
        .send_prompt(&project_id, "steer", text, images)
        .await
}

#[tauri::command]
pub async fn follow_up(
    project_id: String,
    text: String,
    images: Vec<PromptImage>,
    state: State<'_, AppState>,
) -> AppResult<()> {
    state
        .manager
        .send_prompt(&project_id, "follow_up", text, images)
        .await
}

#[tauri::command]
pub async fn abort(project_id: String, state: State<'_, AppState>) -> AppResult<()> {
    state.manager.abort(&project_id).await
}

#[tauri::command]
pub async fn list_models(project_id: String, state: State<'_, AppState>) -> AppResult<Vec<Value>> {
    let response = state
        .manager
        .rpc(&project_id, command("get_available_models"))
        .await?;
    Ok(response
        .pointer("/data/models")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

#[tauri::command]
pub async fn set_model(
    project_id: String,
    provider: String,
    model_id: String,
    state: State<'_, AppState>,
) -> AppResult<()> {
    state
        .manager
        .set_model(&project_id, provider.clone(), model_id.clone())
        .await?;
    crate::account_commands::remember_model(
        &state.manager.config,
        &project_id,
        &provider,
        &model_id,
    );
    Ok(())
}

#[tauri::command]
pub async fn set_thinking_level(
    project_id: String,
    level: String,
    state: State<'_, AppState>,
) -> AppResult<()> {
    state.manager.set_thinking_level(&project_id, level).await
}

#[tauri::command]
pub async fn respond_extension_ui(
    project_id: String,
    request_id: String,
    response: Value,
    state: State<'_, AppState>,
) -> AppResult<()> {
    state
        .manager
        .respond_extension_ui(&project_id, request_id, response)
        .await
}

#[tauri::command]
pub async fn list_provider_credentials(
    state: State<'_, AppState>,
) -> AppResult<Vec<ProviderCredentialStatus>> {
    let credentials = state.manager.credentials.clone();
    tokio::task::spawn_blocking(move || credentials.list_statuses())
        .await
        .map_err(|error| AppError::Message(format!("Credential scan failed: {error}")))
}

#[tauri::command]
pub async fn set_provider_key(
    provider_id: String,
    secret: String,
    state: State<'_, AppState>,
) -> AppResult<Vec<ProviderCredentialStatus>> {
    state.manager.credentials.set_secret(&provider_id, secret)?;
    state.manager.restart_running_projects().await;
    Ok(state.manager.credentials.list_statuses())
}

#[tauri::command]
pub async fn delete_provider_key(
    provider_id: String,
    state: State<'_, AppState>,
) -> AppResult<Vec<ProviderCredentialStatus>> {
    state.manager.credentials.delete_secret(&provider_id)?;
    state.manager.restart_running_projects().await;
    Ok(state.manager.credentials.list_statuses())
}

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> AppSettings {
    state.manager.config.settings()
}

#[tauri::command]
pub async fn update_settings<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    patch: SettingsPatch,
    state: State<'_, AppState>,
) -> AppResult<AppSettings> {
    let restart_running = patch.pi_path.is_some();
    #[cfg(feature = "desktop")]
    if let Some(shortcut) = patch.quick_entry_shortcut.as_deref() {
        crate::desktop_shell::validate_shortcut(shortcut)?;
    }
    let shortcut_changed = patch.quick_entry_shortcut.is_some();
    let settings = state.manager.config.update_settings(patch)?;
    #[cfg(feature = "desktop")]
    if shortcut_changed {
        crate::desktop_shell::apply_settings(&app, &settings)?;
    }
    #[cfg(not(feature = "desktop"))]
    let _ = (app, shortcut_changed);
    if restart_running {
        state.manager.restart_running_projects().await;
    }
    Ok(settings)
}

#[tauri::command]
pub fn dismiss_notification(key: String, state: State<'_, AppState>) -> AppResult<()> {
    state.manager.config.dismiss_notification(key)
}

#[tauri::command]
pub async fn list_pi_packages(
    project_id: String,
    state: State<'_, AppState>,
) -> AppResult<Vec<PiPackageRecord>> {
    state.packages.list(&project_id).await
}

#[tauri::command]
pub async fn browse_pi_package_catalog(
    query: PackageCatalogQuery,
    state: State<'_, AppState>,
) -> AppResult<PackageCatalogPage> {
    state.packages.browse_catalog(query).await
}

/// Compares the installed Pi CLI with npm. Only runs when the user checks.
#[tauri::command]
pub async fn check_pi_update(state: State<'_, AppState>) -> AppResult<PiUpdateReport> {
    state.packages.check_pi_update().await
}

#[tauri::command]
pub async fn run_pi_package_operation(
    project_id: String,
    request: PackageOperationRequest,
    on_progress: Channel<PackageProgress>,
    state: State<'_, AppState>,
) -> AppResult<PackageOperationResult> {
    state
        .packages
        .run_operation(state.manager.clone(), project_id, request, on_progress)
        .await
}

#[tauri::command]
pub async fn cancel_pi_package_operation(
    operation_id: String,
    state: State<'_, AppState>,
) -> AppResult<bool> {
    Ok(state.packages.cancel(&operation_id).await)
}

#[tauri::command]
pub async fn reload_pi_resources(
    project_id: String,
    state: State<'_, AppState>,
) -> AppResult<Vec<String>> {
    state
        .packages
        .reload_resources(state.manager.clone(), &project_id)
        .await
}

#[tauri::command]
pub fn open_pi_package_config(
    project_id: String,
    scope: PackageScope,
    state: State<'_, AppState>,
) -> AppResult<()> {
    state.packages.open_config(&project_id, scope)
}

// --- Changes panel -----------------------------------------------------------------------------

fn project_path(state: &State<'_, AppState>, project_id: &str) -> AppResult<PathBuf> {
    state
        .manager
        .config
        .project(project_id)
        .map(|project| project.path)
        .ok_or(AppError::ProjectNotFound)
}

#[tauri::command]
pub async fn list_changes(
    project_id: String,
    state: State<'_, AppState>,
) -> AppResult<ChangesReport> {
    let path = project_path(&state, &project_id)?;
    changes::list_changes(&path).await
}

#[tauri::command]
pub async fn file_diff(
    project_id: String,
    path: String,
    state: State<'_, AppState>,
) -> AppResult<FileDiff> {
    let project = project_path(&state, &project_id)?;
    changes::file_diff(&project, &path).await
}

#[tauri::command]
pub async fn discard_file_change(
    project_id: String,
    path: String,
    state: State<'_, AppState>,
) -> AppResult<()> {
    let project = project_path(&state, &project_id)?;
    changes::discard_file(&project, &path).await
}

#[tauri::command]
pub fn open_changed_file(
    project_id: String,
    path: String,
    state: State<'_, AppState>,
) -> AppResult<()> {
    let project = project_path(&state, &project_id)?;
    let target = changes::resolve_existing_file(&project, &path)?;
    // Prefer VS Code when it is installed; otherwise use the default association, except for
    // types Windows would execute instead of open, which go to Notepad.
    if let Ok(code) = which::which("code") {
        crate::diagnostics::command_for(&code)
            .arg(&target)
            .spawn()?;
        return Ok(());
    }
    if changes::is_shell_executable(&target) {
        std::process::Command::new("notepad.exe")
            .arg(&target)
            .spawn()?;
        return Ok(());
    }
    #[cfg(feature = "desktop")]
    {
        tauri_plugin_opener::open_path(&target, None::<&str>)
            .map_err(|error| AppError::Message(format!("Unable to open the file: {error}")))
    }
    #[cfg(not(feature = "desktop"))]
    {
        let _ = target;
        Err(AppError::Message(
            "Opening files requires the desktop build".into(),
        ))
    }
}

#[tauri::command]
pub async fn read_project_file(
    project_id: String,
    path: String,
    state: State<'_, AppState>,
) -> AppResult<project_files::ProjectFile> {
    let project = project_path(&state, &project_id)?;
    tokio::task::spawn_blocking(move || project_files::read_file(&project, &path))
        .await
        .map_err(|error| AppError::Message(error.to_string()))?
}

#[tauri::command]
pub async fn read_project_image(
    project_id: String,
    path: String,
    state: State<'_, AppState>,
) -> AppResult<tauri::ipc::Response> {
    let project = project_path(&state, &project_id)?;
    let bytes = tokio::task::spawn_blocking(move || project_files::read_image(&project, &path))
        .await
        .map_err(|error| AppError::Message(error.to_string()))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn write_project_file(
    project_id: String,
    path: String,
    content: String,
    expected_modified_ms: u64,
    state: State<'_, AppState>,
) -> AppResult<project_files::SavedProjectFile> {
    let project = project_path(&state, &project_id)?;
    tokio::task::spawn_blocking(move || {
        project_files::write_file(&project, &path, &content, expected_modified_ms)
    })
    .await
    .map_err(|error| AppError::Message(error.to_string()))?
}

#[tauri::command]
pub fn set_unsaved_edits(unsaved: bool) {
    project_files::set_unsaved_edits(unsaved);
}

fn command(command_type: &str) -> Map<String, Value> {
    let mut value = Map::new();
    value.insert("type".into(), Value::String(command_type.to_owned()));
    value
}

#[tauri::command]
pub fn list_connectors(state: State<'_, AppState>) -> Vec<ConnectorRecord> {
    state.connectors.list()
}

#[tauri::command]
pub async fn save_connector(
    input: ConnectorInput,
    state: State<'_, AppState>,
) -> AppResult<ConnectorChangeResult> {
    state
        .connectors
        .save(Some(state.manager.clone()), input)
        .await
}

#[tauri::command]
pub async fn delete_connector(
    connector_id: String,
    state: State<'_, AppState>,
) -> AppResult<ConnectorChangeResult> {
    state
        .connectors
        .delete(Some(state.manager.clone()), &connector_id)
        .await
}

#[tauri::command]
pub async fn set_connector_enabled(
    connector_id: String,
    enabled: bool,
    state: State<'_, AppState>,
) -> AppResult<ConnectorChangeResult> {
    state
        .connectors
        .set_enabled(Some(state.manager.clone()), &connector_id, enabled)
        .await
}

#[tauri::command]
pub async fn import_connectors(
    document: String,
    state: State<'_, AppState>,
) -> AppResult<ConnectorChangeResult> {
    state
        .connectors
        .import(Some(state.manager.clone()), &document)
        .await
}

#[tauri::command]
pub async fn reload_connectors(state: State<'_, AppState>) -> AppResult<ConnectorChangeResult> {
    Ok(state.connectors.reload(Some(state.manager.clone())).await)
}

// Embedded terminal. These commands never accept a program, arguments, or a
// directory: see the security notes at the top of `terminal.rs`.

fn blocking_error(error: tokio::task::JoinError) -> AppError {
    AppError::Message(format!("Terminal task failed: {error}"))
}

#[tauri::command]
pub async fn list_terminal_shells() -> AppResult<Vec<TerminalShellOption>> {
    tokio::task::spawn_blocking(terminal::shell_options)
        .await
        .map_err(blocking_error)
}

#[tauri::command]
pub async fn open_terminal(
    project_id: String,
    shell: Option<TerminalShell>,
    cols: u16,
    rows: u16,
    on_event: Channel<TerminalEvent>,
    state: State<'_, AppState>,
) -> AppResult<TerminalInfo> {
    let terminals = state.terminals.clone();
    let sink: EventSink = Arc::new(move |event| {
        let _ = on_event.send(event);
    });
    tokio::task::spawn_blocking(move || {
        terminals.open(&project_id, shell, terminal::clamp_size(cols, rows), sink)
    })
    .await
    .map_err(blocking_error)?
}

#[tauri::command]
pub async fn write_terminal(
    terminal_id: String,
    data: String,
    state: State<'_, AppState>,
) -> AppResult<()> {
    let terminals = state.terminals.clone();
    tokio::task::spawn_blocking(move || terminals.write(&terminal_id, &data))
        .await
        .map_err(blocking_error)?
}

#[tauri::command]
pub fn resize_terminal(
    terminal_id: String,
    cols: u16,
    rows: u16,
    state: State<'_, AppState>,
) -> AppResult<()> {
    state.terminals.resize(&terminal_id, cols, rows)
}

#[tauri::command]
pub async fn close_terminal(terminal_id: String, state: State<'_, AppState>) -> AppResult<()> {
    let terminals = state.terminals.clone();
    tokio::task::spawn_blocking(move || terminals.close(&terminal_id))
        .await
        .map_err(blocking_error)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn browser_subscribe(
    on_event: Channel<crate::browser::BrowserEvent>,
    browser: State<'_, Arc<crate::browser::controller::BrowserController>>,
) -> crate::browser::BrowserSnapshot {
    browser.subscribe(on_event)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn browser_command(
    command: crate::browser::BrowserUiCommand,
    browser: State<'_, Arc<crate::browser::controller::BrowserController>>,
) -> AppResult<crate::browser::BrowserSnapshot> {
    browser
        .inner()
        .handle_ui(command)
        .await
        .map_err(AppError::Message)
}
