//! Tauri commands for account profiles. Kept apart from `commands.rs` so the account surface
//! stays in one place; all process work goes through `ProjectManager`.

use std::sync::Arc;

use tauri::{State, ipc::Channel};

use crate::{
    accounts::{
        self, AccountKind, AccountsConfig, AccountsState, LoginGuard, NewAccountRequest,
        PI_DEFAULT_ACCOUNT_ID,
    },
    commands::AppState,
    config::ConfigStore,
    credentials::pi_agent_dir,
    diagnostics::{pi_package_root, require_pi},
    error::{AppError, AppResult},
    manager::ProjectManager,
    pi_login::{self, LoginEvent, LoginRequest},
};

async fn snapshot(manager: &Arc<ProjectManager>) -> AppResult<AccountsState> {
    let config = manager.config.accounts();
    let credentials = manager.credentials.clone();
    tokio::task::spawn_blocking(move || accounts::accounts_state(&config, &credentials))
        .await
        .map_err(|error| AppError::Message(format!("Account scan failed: {error}")))
}

fn project_ids(manager: &ProjectManager) -> Vec<String> {
    manager
        .config
        .snapshot()
        .projects
        .into_iter()
        .map(|project| project.id)
        .collect()
}

/// Projects whose effective account is `account_id`.
fn projects_using(
    manager: &ProjectManager,
    accounts: &AccountsConfig,
    account_id: &str,
) -> Vec<String> {
    project_ids(manager)
        .into_iter()
        .filter(|project_id| accounts.effective_account_id(project_id) == account_id)
        .collect()
}

fn api_key_profile(accounts: &AccountsConfig, account_id: &str) -> AppResult<()> {
    match accounts.profile(account_id) {
        Some(profile) if profile.kind == AccountKind::ApiKey => Ok(()),
        Some(_) => Err(AppError::Message(
            "This account signs in through Pi instead of an API key".into(),
        )),
        None => Err(AppError::Message("Unknown account".into())),
    }
}

pub fn remember_model(config: &ConfigStore, project_id: &str, provider: &str, model_id: &str) {
    if !config
        .accounts()
        .remember_model(project_id, provider, model_id)
    {
        return;
    }
    let _ = config.mutate(|config| {
        config
            .accounts
            .remember_model(project_id, provider, model_id);
        Ok(())
    });
}

#[tauri::command]
pub async fn list_accounts(state: State<'_, AppState>) -> AppResult<AccountsState> {
    snapshot(&state.manager).await
}

#[tauri::command]
pub async fn add_account(
    request: NewAccountRequest,
    secret: Option<String>,
    state: State<'_, AppState>,
) -> AppResult<AccountsState> {
    let manager = &state.manager;
    let kind = request.kind;
    if kind == AccountKind::ApiKey
        && secret
            .as_deref()
            .is_none_or(|value| value.trim().is_empty())
    {
        return Err(AppError::Message(
            "Paste the API key for this account".into(),
        ));
    }
    let now = chrono::Utc::now().to_rfc3339();
    let profile = manager
        .config
        .mutate(|config| config.accounts.add(request, now))?;
    if kind == AccountKind::ApiKey
        && let Some(secret) = secret
        && let Err(error) = manager.credentials.set_account_secret(&profile.id, secret)
    {
        let _ = manager
            .config
            .mutate(|config| config.accounts.remove(&profile.id).map(|_| ()));
        return Err(error);
    }
    snapshot(manager).await
}

#[tauri::command]
pub async fn rename_account(
    account_id: String,
    label: String,
    state: State<'_, AppState>,
) -> AppResult<AccountsState> {
    state
        .manager
        .config
        .mutate(|config| config.accounts.rename(&account_id, &label))?;
    snapshot(&state.manager).await
}

#[tauri::command]
pub async fn remove_account(
    account_id: String,
    state: State<'_, AppState>,
) -> AppResult<AccountsState> {
    let manager = &state.manager;
    accounts::validate_account_id(&account_id)?;
    let affected = projects_using(manager, &manager.config.accounts(), &account_id);
    for project_id in &affected {
        manager.ensure_project_settled(project_id).await?;
    }
    manager
        .config
        .mutate(|config| config.accounts.remove(&account_id).map(|_| ()))?;
    manager.credentials.delete_account_secret(&account_id)?;
    let removal = {
        let account_id = account_id.clone();
        tokio::task::spawn_blocking(move || accounts::remove_account_files(&account_id))
            .await
            .map_err(|error| AppError::Message(format!("Account removal failed: {error}")))?
    };
    manager.restart_settled_projects(&affected).await;
    removal?;
    snapshot(manager).await
}

#[tauri::command]
pub async fn set_account_key(
    account_id: String,
    secret: String,
    state: State<'_, AppState>,
) -> AppResult<AccountsState> {
    let manager = &state.manager;
    let accounts = manager.config.accounts();
    api_key_profile(&accounts, &account_id)?;
    manager
        .credentials
        .set_account_secret(&account_id, secret)?;
    let affected = projects_using(manager, &accounts, &account_id);
    manager.restart_settled_projects(&affected).await;
    snapshot(manager).await
}

#[tauri::command]
pub async fn set_default_account(
    account_id: String,
    state: State<'_, AppState>,
) -> AppResult<AccountsState> {
    let manager = &state.manager;
    let before = manager.config.accounts();
    manager
        .config
        .mutate(|config| config.accounts.set_default(&account_id))?;
    let after = manager.config.accounts();
    let changed = project_ids(manager)
        .into_iter()
        .filter(|project_id| {
            before.effective_account_id(project_id) != after.effective_account_id(project_id)
        })
        .collect::<Vec<_>>();
    manager.restart_settled_projects(&changed).await;
    snapshot(manager).await
}

/// Runs Pi's own sign-in for the account without a console window. Pi's prompts and browser
/// hand-off stream to `on_event`; answers come back through `answer_account_login`. The default
/// account signs in to `provider`; named accounts use their own provider.
#[tauri::command]
pub async fn start_account_login(
    account_id: String,
    provider: Option<String>,
    on_event: Channel<LoginEvent>,
    state: State<'_, AppState>,
) -> AppResult<AccountsState> {
    let manager = &state.manager;
    let pi = require_pi(manager.config.settings().pi_path)?;
    let pi_root = pi_package_root(&pi).ok_or_else(|| {
        AppError::Message(
            "Pi Desktop could not find the installed Pi package next to the pi command. Reinstall Pi globally with npm or pnpm, or choose pi.cmd in Settings.".into(),
        )
    })?;
    let node = which::which("node").map_err(|_| {
        AppError::Message("Signing in needs Node.js on PATH, the same Node.js that runs Pi.".into())
    })?;
    let accounts = manager.config.accounts();
    let _guard = LoginGuard::acquire(&account_id)?;
    let (provider, agent_dir, cleared_env) = if account_id == PI_DEFAULT_ACCOUNT_ID {
        let provider = provider
            .filter(|provider| {
                accounts::login_providers()
                    .iter()
                    .any(|option| option.id == *provider)
            })
            .ok_or_else(|| {
                AppError::Message("Choose a subscription provider to sign in to".into())
            })?;
        (provider, pi_agent_dir(), Vec::new())
    } else {
        let profile = accounts
            .profile(&account_id)
            .filter(|profile| profile.kind == AccountKind::PiLogin)
            .ok_or_else(|| AppError::Message("This account does not use Pi sign-in".into()))?
            .clone();
        let overlay = accounts::overlay_dir(&profile.id)?;
        {
            let overlay = overlay.clone();
            tokio::task::spawn_blocking(move || {
                accounts::prepare_overlay(&pi_agent_dir(), &overlay)
            })
            .await
            .map_err(|error| AppError::Message(format!("Account setup failed: {error}")))??;
        }
        let cleared = accounts::provider_env_vars(&profile.provider);
        (profile.provider, overlay, cleared)
    };
    let helper = {
        let directory = manager.config.directory();
        tokio::task::spawn_blocking(move || pi_login::install_helper(&directory))
            .await
            .map_err(|error| AppError::Message(format!("Sign-in setup failed: {error}")))??
    };
    pi_login::run(
        LoginRequest {
            account_id: &account_id,
            node: &node,
            helper: &helper,
            pi_root: &pi_root,
            provider: &provider,
            agent_dir: &agent_dir,
            cleared_env,
        },
        move |event| {
            let _ = on_event.send(event);
        },
    )
    .await?;
    let affected = projects_using(manager, &manager.config.accounts(), &account_id);
    manager.restart_settled_projects(&affected).await;
    snapshot(manager).await
}

/// Answers a prompt from a running sign-in.
#[tauri::command]
pub fn answer_account_login(account_id: String, prompt_id: u64, value: String) -> AppResult<()> {
    pi_login::answer(&account_id, prompt_id, &value)
}

/// Cancels a running sign-in. Pi stops the flow and nothing is stored.
#[tauri::command]
pub fn cancel_account_login(account_id: String) -> AppResult<()> {
    pi_login::cancel(&account_id)
}

/// Switches the account a project chats with. The Pi process restarts on the same session file,
/// so the transcript is kept; the switch is refused while Pi is still working.
#[tauri::command]
pub async fn set_project_account(
    project_id: String,
    account_id: String,
    state: State<'_, AppState>,
) -> AppResult<AccountsState> {
    let manager = &state.manager;
    if manager.config.project(&project_id).is_none() {
        return Err(AppError::ProjectNotFound);
    }
    let previous = manager.config.accounts().effective_account_id(&project_id);
    if previous != account_id {
        manager.ensure_project_settled(&project_id).await?;
        manager
            .config
            .mutate(|config| config.accounts.assign(&project_id, &account_id))?;
        if manager.is_running(&project_id).await {
            manager.restart_project(&project_id).await?;
        }
    }
    snapshot(manager).await
}
