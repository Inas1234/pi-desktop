#![cfg_attr(not(feature = "desktop"), allow(dead_code))]

mod browser;
mod catalog;
mod commands;
mod config;
mod credentials;
mod diagnostics;
mod error;
mod manager;
mod models;
mod packages;
mod projection;
mod providers;
mod sessions;
mod windows_job;

#[cfg(feature = "desktop")]
use std::sync::Arc;

#[cfg(feature = "desktop")]
use commands::AppState;
#[cfg(feature = "desktop")]
use config::ConfigStore;
#[cfg(feature = "desktop")]
use credentials::CredentialStore;
#[cfg(feature = "desktop")]
use manager::ProjectManager;
#[cfg(feature = "desktop")]
use packages::PiPackageManager;

#[cfg(feature = "desktop")]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_target(false)
        .try_init();

    let config = Arc::new(ConfigStore::load());
    let credentials = Arc::new(CredentialStore);
    let packages = PiPackageManager::new(config.clone());
    let manager = ProjectManager::new(config, credentials);
    let setup_manager = manager.clone();
    let shutdown_manager = manager.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .manage(AppState { manager, packages })
        .setup(move |app| {
            setup_manager.start_idle_reaper();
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
            commands::open_pi_login,
            commands::list_pi_packages,
            commands::browse_pi_package_catalog,
            commands::run_pi_package_operation,
            commands::cancel_pi_package_operation,
            commands::reload_pi_resources,
            commands::open_pi_package_config,
            commands::browser_subscribe,
            commands::browser_command,
        ]))
        .build(tauri::generate_context!())
        .expect("error while building Pi Desktop");

    app.run(move |_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            tauri::async_runtime::block_on(shutdown_manager.shutdown_all());
        }
    });
}

/// App commands are only served to the main webview. Browser-pane child
/// webviews load untrusted pages and must never reach the command surface.
#[cfg(feature = "desktop")]
fn main_webview_only(
    handler: impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    move |invoke| {
        if invoke.message.webview_ref().label() != "main" {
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
