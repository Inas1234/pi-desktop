//! Windows shell integration: tray icon, global quick-entry hotkey, the
//! quick-entry window, minimise/close-to-tray, and completion toasts.
//!
//! The quick-entry window is created on demand and destroyed after use, so it
//! costs nothing while closed. No background loops are started here.

use std::{
    collections::HashMap,
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{
    AppHandle, Emitter, Manager, Runtime, WebviewUrl, WebviewWindowBuilder, WindowEvent,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;

use crate::{
    config::ConfigStore,
    error::{AppError, AppResult},
    manager::{Attention, AttentionKind, ProjectManager},
    models::AppSettings,
    project_files::{self, CloseAction},
};

pub const MAIN_WINDOW: &str = "main";
pub const QUICK_ENTRY_WINDOW: &str = "quick-entry";
const TOAST_COOLDOWN: Duration = Duration::from_secs(4);
const MAX_QUICK_ENTRY_CHARS: usize = 100_000;

static REGISTERED_SHORTCUT: OnceLock<Mutex<Option<String>>> = OnceLock::new();

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct QuickEntryPayload {
    text: String,
    new_chat: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopAction {
    action: &'static str,
}

pub fn global_shortcut_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                toggle_quick_entry(app);
            }
        })
        .build()
}

pub fn setup<R: Runtime>(app: &tauri::App<R>, manager: Arc<ProjectManager>) -> tauri::Result<()> {
    let handle = app.handle().clone();
    build_tray(&handle)?;
    let settings = manager.config.settings();
    if let Err(error) = register_shortcut(&handle, &settings.quick_entry_shortcut) {
        tracing::warn!("quick entry shortcut unavailable: {error}");
    }
    install_attention_hook(&handle, &manager);
    if let Some(window) = handle.get_webview_window(MAIN_WINDOW) {
        let config = manager.config.clone();
        let app = handle.clone();
        window.on_window_event(move |event| handle_main_window_event(&app, &config, event));
    }
    Ok(())
}

fn build_tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Pi Desktop", true, None::<&str>)?;
    let quick = MenuItem::with_id(app, "quick", "Quick entry…", true, None::<&str>)?;
    let new_chat = MenuItem::with_id(app, "new-chat", "New chat", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Pi Desktop", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quick, &new_chat, &separator, &quit])?;
    let mut builder = TrayIconBuilder::with_id("pi-desktop")
        .tooltip("Pi Desktop")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main(app),
            "quick" => toggle_quick_entry(app),
            "new-chat" => {
                show_main(app);
                let _ = app.emit_to(
                    MAIN_WINDOW,
                    "desktop-action",
                    DesktopAction { action: "new-chat" },
                );
            }
            "quit" => {
                if project_files::has_unsaved_edits() {
                    show_main(app);
                    confirm_discard(app, |app| app.exit(0));
                } else {
                    app.exit(0);
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

fn handle_main_window_event<R: Runtime>(
    app: &AppHandle<R>,
    config: &ConfigStore,
    event: &WindowEvent,
) {
    let window = || app.get_webview_window(MAIN_WINDOW);
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            match project_files::close_action(
                config.settings().minimize_to_tray,
                project_files::has_unsaved_edits(),
            ) {
                CloseAction::Hide => {
                    api.prevent_close();
                    if let Some(window) = window() {
                        let _ = window.hide();
                    }
                }
                CloseAction::Confirm => {
                    api.prevent_close();
                    confirm_discard(app, |app| {
                        if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
                            let _ = window.destroy();
                        }
                    });
                }
                CloseAction::Close => {}
            }
        }
        WindowEvent::Resized(_) if config.settings().minimize_to_tray => {
            if let Some(window) = window().filter(|window| window.is_minimized().unwrap_or(false)) {
                let _ = window.hide();
            }
        }
        WindowEvent::Destroyed => {
            // Without the main window the app should exit, even if the
            // quick-entry window happens to be open.
            if let Some(quick) = app.get_webview_window(QUICK_ENTRY_WINDOW) {
                let _ = quick.destroy();
            }
        }
        _ => {}
    }
}

/// Asks before unsaved edits in the Files tab are lost, then runs `discard` on yes.
fn confirm_discard<R: Runtime>(
    app: &AppHandle<R>,
    discard: impl FnOnce(&AppHandle<R>) + Send + 'static,
) {
    let handle = app.clone();
    app.dialog()
        .message("Files you edited in Pi Desktop have unsaved changes. Close and lose them?")
        .title("Unsaved edits")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Close without saving".into(),
            "Cancel".into(),
        ))
        .show(move |close| {
            if close {
                project_files::set_unsaved_edits(false);
                discard(&handle);
            }
        });
}

pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn toggle_quick_entry<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(QUICK_ENTRY_WINDOW) {
        let _ = window.destroy();
        return;
    }
    let result = WebviewWindowBuilder::new(
        app,
        QUICK_ENTRY_WINDOW,
        WebviewUrl::App("index.html".into()),
    )
    .title("Pi quick entry")
    .inner_size(640.0, 148.0)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .center()
    .focused(true)
    .build();
    if let Err(error) = result {
        tracing::warn!("unable to open quick entry: {error}");
    }
}

pub fn close_quick_entry<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(QUICK_ENTRY_WINDOW) {
        let _ = window.destroy();
    }
}

pub fn submit_quick_entry<R: Runtime>(
    app: &AppHandle<R>,
    text: String,
    new_chat: bool,
) -> AppResult<()> {
    let text = text.trim().to_owned();
    if text.is_empty() {
        return Err(AppError::Message("Type a message first".into()));
    }
    if text.chars().count() > MAX_QUICK_ENTRY_CHARS {
        return Err(AppError::Message("That message is too long".into()));
    }
    show_main(app);
    app.emit_to(
        MAIN_WINDOW,
        "quick-entry",
        QuickEntryPayload { text, new_chat },
    )
    .map_err(|error| AppError::Message(format!("Unable to reach the main window: {error}")))?;
    close_quick_entry(app);
    Ok(())
}

pub fn validate_shortcut(shortcut: &str) -> AppResult<()> {
    let shortcut = shortcut.trim();
    if shortcut.is_empty() {
        return Ok(());
    }
    shortcut.parse::<Shortcut>().map(|_| ()).map_err(|error| {
        AppError::Message(format!("“{shortcut}” is not a valid shortcut: {error}"))
    })
}

pub fn apply_settings<R: Runtime>(app: &AppHandle<R>, settings: &AppSettings) -> AppResult<()> {
    register_shortcut(app, &settings.quick_entry_shortcut)
}

fn register_shortcut<R: Runtime>(app: &AppHandle<R>, shortcut: &str) -> AppResult<()> {
    let shortcut = shortcut.trim().to_owned();
    let registered = REGISTERED_SHORTCUT.get_or_init(|| Mutex::new(None));
    let mut current = registered.lock();
    if current.as_deref().unwrap_or_default() == shortcut {
        return Ok(());
    }
    let shortcuts = app.global_shortcut();
    if let Some(previous) = current.take()
        && let Ok(previous) = previous.parse::<Shortcut>()
    {
        let _ = shortcuts.unregister(previous);
    }
    if shortcut.is_empty() {
        return Ok(());
    }
    let parsed = shortcut.parse::<Shortcut>().map_err(|error| {
        AppError::Message(format!("“{shortcut}” is not a valid shortcut: {error}"))
    })?;
    shortcuts.register(parsed).map_err(|error| {
        AppError::Message(format!(
            "Could not register {shortcut}; another app may be using it ({error})"
        ))
    })?;
    *current = Some(shortcut);
    Ok(())
}

fn install_attention_hook<R: Runtime>(app: &AppHandle<R>, manager: &Arc<ProjectManager>) {
    let app = app.clone();
    let config = manager.config.clone();
    let last_toast = Arc::new(Mutex::new(HashMap::<String, Instant>::new()));
    manager.set_attention_hook(Arc::new(move |attention: Attention| {
        if !config.settings().notify_on_completion {
            return;
        }
        let app = app.clone();
        let config = config.clone();
        let last_toast = last_toast.clone();
        // Focus queries hop to the UI thread; keep the RPC reader unblocked.
        tauri::async_runtime::spawn_blocking(move || {
            if main_window_is_active(&app) {
                return;
            }
            let key = format!("{}:{:?}", attention.project_id, attention.kind);
            {
                let mut last = last_toast.lock();
                if last
                    .get(&key)
                    .is_some_and(|shown| shown.elapsed() < TOAST_COOLDOWN)
                {
                    return;
                }
                last.retain(|_, shown| shown.elapsed() < TOAST_COOLDOWN);
                last.insert(key, Instant::now());
            }
            let project = config
                .project(&attention.project_id)
                .map(|project| project.name)
                .unwrap_or_else(|| "Pi".into());
            let (title, body) = toast_text(&attention, &project);
            let _ = app.notification().builder().title(title).body(body).show();
        });
    }));
}

fn main_window_is_active<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.get_webview_window(MAIN_WINDOW).is_some_and(|window| {
        window.is_focused().unwrap_or(false)
            && window.is_visible().unwrap_or(false)
            && !window.is_minimized().unwrap_or(false)
    })
}

fn toast_text(attention: &Attention, project: &str) -> (String, String) {
    match attention.kind {
        AttentionKind::Finished => (
            format!("Pi finished · {project}"),
            "The run is complete.".to_owned(),
        ),
        AttentionKind::NeedsInput => (
            format!("Pi needs input · {project}"),
            attention
                .detail
                .clone()
                .filter(|detail| !detail.trim().is_empty())
                .unwrap_or_else(|| "An extension is waiting for your response.".to_owned()),
        ),
    }
}
