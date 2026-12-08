//! Tauri commands for account profiles. Kept apart from `commands.rs` so the account surface
//! stays in one place; all process work goes through `ProjectManager`.

use std::sync::Arc;

use tauri::State;

use crate::{
    accounts::{
        self, AccountKind, AccountsConfig, AccountsState, LoginGuard, NewAccountRequest,
        PI_DEFAULT_ACCOUNT_ID,
    },
    commands::AppState,
    config::ConfigStore,
    credentials::pi_agent_dir,
    diagnostics::resolve_pi,
    error::{AppError, AppResult},
    manager::ProjectManager,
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

/// Opens Pi's own sign-in for the account and resolves once that window is closed.
#[tauri::command]
pub async fn start_account_login(
    account_id: String,
    state: State<'_, AppState>,
) -> AppResult<AccountsState> {
    let manager = &state.manager;
    let pi = resolve_pi(manager.config.settings().pi_path)
        .ok_or_else(|| AppError::Message("Pi is not installed".into()))?;
    let accounts = manager.config.accounts();
    let _guard = LoginGuard::acquire(&account_id)?;
    if account_id == PI_DEFAULT_ACCOUNT_ID {
        accounts::run_pi_login(&pi, None, &pi_agent_dir()).await?;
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
        accounts::run_pi_login(&pi, Some(&profile.provider), &overlay).await?;
    }
    let affected = projects_using(manager, &manager.config.accounts(), &account_id);
    manager.restart_settled_projects(&affected).await;
    snapshot(manager).await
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
