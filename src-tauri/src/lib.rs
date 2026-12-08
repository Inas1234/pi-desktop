#![cfg_attr(not(feature = "desktop"), allow(dead_code))]

mod account_commands;
mod accounts;
mod attachments;
mod catalog;
mod chat_export;
mod chat_marks;
mod changes;
mod commands;
mod config;
mod connectors;
mod credentials;
#[cfg(feature = "desktop")]
mod desktop_shell;
mod diagnostics;
mod error;
mod file_mentions;
mod manager;
mod models;
mod packages;
mod project_context;
mod projection;
mod providers;
#[cfg(feature = "desktop")]
mod qol_commands;
mod session_search;
mod pty;
mod sessions;
mod terminal;
mod windows_job;

#[cfg(feature = "desktop")]
use std::sync::Arc;

#[cfg(feature = "desktop")]
use commands::AppState;
#[cfg(feature = "desktop")]
use config::ConfigStore;
#[cfg(feature = "desktop")]
use connectors::ConnectorManager;
#[cfg(feature = "desktop")]
use credentials::CredentialStore;
#[cfg(feature = "desktop")]
use manager::ProjectManager;
#[cfg(feature = "desktop")]
use packages::PiPackageManager;
#[cfg(feature = "desktop")]
use terminal::TerminalManager;

#[cfg(feature = "desktop")]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_target(false)
        .try_init();

    let config = Arc::new(ConfigStore::load());
    let credentials = Arc::new(CredentialStore);
    let packages = PiPackageManager::new(config.clone());
    let connectors = ConnectorManager::new(config.clone());
    let terminals = TerminalManager::new(config.clone());
    let shutdown_terminals = terminals.clone();
    let manager = ProjectManager::new(config, credentials);
    let setup_manager = manager.clone();
    let shell_manager = manager.clone();
    let shutdown_manager = manager.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_denylist(&[desktop_shell::QUICK_ENTRY_WINDOW])
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .plugin(desktop_shell::global_shortcut_plugin())
        .manage(AppState {
            manager,
            packages,
            connectors,
            terminals,
        })
        .setup(move |app| {
            setup_manager.start_idle_reaper();
            desktop_shell::setup(app, shell_manager.clone())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::initialize,
            commands::diagnose_pi,
            commands::add_project,
            commands::remove_project,
            commands::update_project_trust,
            commands::activate_project,
            commands::restart_project,
            commands::stop_project,
            commands::list_sessions,
            commands::open_session,
            commands::new_session,
            commands::rename_session,
            commands::trash_session,
            commands::load_session_page,
            commands::send_prompt,
            commands::steer,
            commands::follow_up,
            commands::abort,
            commands::list_models,
            commands::set_model,
            commands::set_thinking_level,
            commands::respond_extension_ui,
            commands::list_provider_credentials,
            commands::set_provider_key,
            commands::delete_provider_key,
            commands::get_settings,
            commands::update_settings,
            commands::dismiss_notification,
            commands::open_pi_login,
            commands::list_pi_packages,
            commands::browse_pi_package_catalog,
            commands::run_pi_package_operation,
            commands::cancel_pi_package_operation,
            commands::reload_pi_resources,
            commands::open_pi_package_config,
            account_commands::list_accounts,
            account_commands::add_account,
            account_commands::rename_account,
            account_commands::remove_account,
            account_commands::set_account_key,
            account_commands::set_default_account,
            account_commands::start_account_login,
            account_commands::set_project_account,
            qol_commands::fork_session,
            qol_commands::rename_session_at,
            qol_commands::set_chat_mark,
            qol_commands::search_sessions,
            qol_commands::export_session_markdown,
            qol_commands::search_project_files,
            qol_commands::list_context_files,
            qol_commands::read_context_file,
            qol_commands::write_context_file,
            qol_commands::save_pasted_image,
            qol_commands::quick_entry_submit,
            qol_commands::quick_entry_dismiss,
            commands::list_connectors,
            commands::save_connector,
            commands::delete_connector,
            commands::set_connector_enabled,
            commands::import_connectors,
            commands::reload_connectors,
            commands::list_changes,
            commands::file_diff,
            commands::discard_file_change,
            commands::open_changed_file,
            commands::list_terminal_shells,
            commands::open_terminal,
            commands::write_terminal,
            commands::resize_terminal,
            commands::close_terminal,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Pi Desktop");

    app.run(move |_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            shutdown_terminals.close_all();
            tauri::async_runtime::block_on(shutdown_manager.shutdown_all());
        }
    });
}
