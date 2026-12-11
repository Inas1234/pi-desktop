#![cfg_attr(not(feature = "desktop"), allow(dead_code))]

mod account_commands;
mod accounts;
mod artifacts;
mod attachments;
mod browser;
mod catalog;
mod changes;
mod chat_export;
mod chat_marks;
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
mod pi_login;
mod project_context;
mod project_files;
mod projection;
mod providers;
mod pty;
#[cfg(feature = "desktop")]
mod qol_commands;
mod session_search;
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
    let artifact_store = Arc::new(artifacts::ArtifactStore::default());
    let protocol_store = artifact_store.clone();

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
        .manage(artifact_store)
        .register_uri_scheme_protocol(artifacts::PROTOCOL, move |_context, request| {
            protocol_store.respond(request.uri().path())
        })
        .setup(move |app| {
            setup_manager.start_idle_reaper();
            desktop_shell::setup(app, shell_manager.clone())?;
            browser_setup(app);
            Ok(())
        })
        .invoke_handler(main_webview_only(tauri::generate_handler![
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
            commands::list_pi_packages,
            commands::browse_pi_package_catalog,
            commands::check_pi_update,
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
            account_commands::answer_account_login,
            account_commands::cancel_account_login,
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
            commands::read_project_file,
            commands::read_project_image,
            commands::write_project_file,
            commands::set_unsaved_edits,
            commands::list_terminal_shells,
            commands::open_terminal,
            commands::write_terminal,
            commands::resize_terminal,
            commands::close_terminal,
            commands::browser_subscribe,
            commands::browser_command,
            artifacts::commands::stage_artifact,
            artifacts::commands::release_artifact,
            artifacts::commands::read_artifact_file,
            artifacts::commands::save_artifact,
            artifacts::commands::open_artifact_external,
        ]))
        .build(tauri::generate_context!())
        .expect("error while building Pi Desktop");

    app.run(move |_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            shutdown_terminals.close_all();
            tauri::async_runtime::block_on(shutdown_manager.shutdown_all());
        }
    });
}

/// App commands are only served to the app's own webviews: the main window and
/// the quick-entry window. Browser-pane child webviews load untrusted pages and
/// must never reach the command surface.
#[cfg(feature = "desktop")]
fn main_webview_only(
    handler: impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    move |invoke| {
        let label = invoke.message.webview_ref().label();
        if label != "main" && label != desktop_shell::QUICK_ENTRY_WINDOW {
            invoke
                .resolver
                .reject("Commands are not available to this webview");
            return true;
        }
        handler(invoke)
    }
}

/// Creates the browser controller and starts the loopback bridge used by the
/// bundled Pi extension. Failure only disables agent browser tools.
#[cfg(feature = "desktop")]
fn browser_setup(app: &mut tauri::App) {
    use tauri::Manager;

    let controller = browser::controller::BrowserController::new(app.handle().clone());
    app.manage(controller.clone());
    let extension = app
        .path()
        .resolve(
            "pi-extensions/desktop-browser/index.ts",
            tauri::path::BaseDirectory::Resource,
        )
        .ok()
        .map(|path| browser::strip_verbatim_prefix(&path))
        .filter(|path| path.is_file());
    let Some(extension) = extension else {
        tracing::warn!(
            "desktop-browser Pi extension was not found; agent browser tools are disabled"
        );
        return;
    };
    tauri::async_runtime::spawn(async move {
        let bridge = match browser::bridge::Bridge::bind().await {
            Ok(bridge) => bridge,
            Err(error) => {
                tracing::warn!("browser bridge unavailable: {error}");
                return;
            }
        };
        let Ok(address) = bridge.local_addr() else {
            return;
        };
        browser::set_agent_launch(browser::AgentLaunch {
            extension,
            address: address.to_string(),
            token: bridge.token().to_owned(),
        });
        bridge
            .serve(Arc::new(browser::controller::AgentBrowser(controller)))
            .await;
    });
}

#[cfg(test)]
mod capability_tests {
    use serde_json::Value;

    /// `opener:allow-open-url` without a URL scope refuses every link ("Not allowed to open
    /// url"), which broke sign-in pages, chat links, and package pages.
    #[test]
    fn the_main_window_may_open_web_links_only() {
        let capability: Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).expect("json");
        let opener = capability["permissions"]
            .as_array()
            .expect("permissions")
            .iter()
            .find(|permission| permission["identifier"] == "opener:allow-open-url")
            .expect("opener permission with a scope");
        let mut urls: Vec<&str> = opener["allow"]
            .as_array()
            .expect("allow list")
            .iter()
            .filter_map(|entry| entry["url"].as_str())
            .collect();
        urls.sort_unstable();
        assert_eq!(urls, ["http://*", "https://*"]);
    }
}
