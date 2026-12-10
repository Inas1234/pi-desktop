//! Tauri commands for the quality-of-life pack: message forking, chat
//! organisation and search, export, mentions, context files, pasted images
//! and the quick-entry window.

use std::path::PathBuf;

use tauri::{
    AppHandle, Runtime, State,
    ipc::{InvokeBody, Request},
};
use tauri_plugin_dialog::DialogExt;

use crate::{
    attachments,
    chat_export::{self, ExportHeader},
    chat_marks::{self, ChatMark},
    commands::AppState,
    desktop_shell,
    error::{AppError, AppResult},
    file_mentions,
    models::{
        ChatMarks, ContextFile, FileMention, ForkOutcome, ForkRequest, ProjectRecord,
        SessionSearchPage,
    },
    project_context, session_search, sessions,
};

fn project(state: &State<'_, AppState>, project_id: &str) -> AppResult<ProjectRecord> {
    state
        .manager
        .config
        .project(project_id)
        .ok_or(AppError::ProjectNotFound)
}

fn join_error(error: tokio::task::JoinError) -> AppError {
    AppError::Message(format!("Background task failed: {error}"))
}

#[tauri::command]
pub async fn fork_session(
    project_id: String,
    request: ForkRequest,
    state: State<'_, AppState>,
) -> AppResult<ForkOutcome> {
    state.manager.fork_session(&project_id, request).await
}

#[tauri::command]
pub async fn rename_session_at(
    project_id: String,
    session_path: PathBuf,
    name: String,
    state: State<'_, AppState>,
) -> AppResult<()> {
    state
        .manager
        .rename_session_at(&project_id, &session_path, name)
        .await
}

#[tauri::command]
pub fn set_chat_mark(
    project_id: String,
    session_path: String,
    mark: String,
    enabled: bool,
    state: State<'_, AppState>,
) -> AppResult<ChatMarks> {
    let project = project(&state, &project_id)?;
    sessions::ensure_session_owned(&project, std::path::Path::new(&session_path))?;
    chat_marks::set_mark(
        &state.manager.config,
        &project_id,
        &session_path,
        ChatMark::parse(&mark)?,
        enabled,
    )
}

#[tauri::command]
pub async fn search_sessions(
    project_id: String,
    query: String,
    cursor: Option<usize>,
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> AppResult<SessionSearchPage> {
    let project = project(&state, &project_id)?;
    tokio::task::spawn_blocking(move || {
        session_search::search_sessions(&project, &query, cursor.unwrap_or(0), limit.unwrap_or(20))
    })
    .await
    .map_err(join_error)?
}

#[tauri::command]
pub async fn export_session_markdown<R: Runtime>(
    app: AppHandle<R>,
    project_id: String,
    session_path: Option<PathBuf>,
    state: State<'_, AppState>,
) -> AppResult<Option<String>> {
    let project = project(&state, &project_id)?;
    let session = session_path
        .or_else(|| project.active_session.clone())
        .ok_or_else(|| AppError::Message("Send a message before exporting this chat".into()))?;
    let session = sessions::ensure_session_owned(&project, &session)?;
    tokio::task::spawn_blocking(move || {
        let summary = sessions::read_summary(&session, None)?;
        let title = summary
            .name
            .or(summary.preview)
            .unwrap_or_else(|| "Pi chat".into());
        let mut dialog = app
            .dialog()
            .file()
            .set_title("Export chat as Markdown")
            .add_filter("Markdown", &["md"])
            .set_file_name(chat_export::default_file_name(&title));
        if let Some(downloads) =
            directories::UserDirs::new().and_then(|dirs| dirs.download_dir().map(PathBuf::from))
        {
            dialog = dialog.set_directory(downloads);
        }
        let Some(selected) = dialog.blocking_save_file() else {
            return Ok(None);
        };
        let mut output = selected
            .into_path()
            .map_err(|error| AppError::Message(format!("Unsupported save location: {error}")))?;
        if output.extension().is_none() {
            output.set_extension("md");
        }
        let exported_at = chrono::Local::now().format("%Y-%m-%d %H:%M").to_string();
        chat_export::export_session(
            &session,
            &ExportHeader {
                title: &title,
                project: &project.name,
                exported_at: &exported_at,
            },
            &output,
        )?;
        Ok(Some(output.to_string_lossy().into_owned()))
    })
    .await
    .map_err(join_error)?
}

#[tauri::command]
pub async fn search_project_files(
    project_id: String,
    query: String,
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> AppResult<Vec<FileMention>> {
    let project = project(&state, &project_id)?;
    tokio::task::spawn_blocking(move || {
        file_mentions::search(&project.path, &query, limit.unwrap_or(12))
    })
    .await
    .map_err(join_error)
}

#[tauri::command]
pub async fn list_context_files(
    project_id: String,
    state: State<'_, AppState>,
) -> AppResult<Vec<ContextFile>> {
    let project = project(&state, &project_id)?;
    tokio::task::spawn_blocking(move || project_context::list(&project))
        .await
        .map_err(join_error)
}

#[tauri::command]
pub async fn read_context_file(
    project_id: String,
    path: PathBuf,
    state: State<'_, AppState>,
) -> AppResult<String> {
    let project = project(&state, &project_id)?;
    tokio::task::spawn_blocking(move || project_context::read(&project, &path))
        .await
        .map_err(join_error)?
}

#[tauri::command]
pub async fn write_context_file(
    project_id: String,
    path: PathBuf,
    content: String,
    state: State<'_, AppState>,
) -> AppResult<Vec<ContextFile>> {
    let project = project(&state, &project_id)?;
    tokio::task::spawn_blocking(move || {
        project_context::write(&project, &path, &content)?;
        Ok(project_context::list(&project))
    })
    .await
    .map_err(join_error)?
}

/// Receives raw image bytes (an IPC binary body) for a pasted clipboard image.
#[tauri::command]
pub async fn save_pasted_image(request: Request<'_>) -> AppResult<String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(AppError::Message("Expected image bytes".into()));
    };
    let path = attachments::store_pasted_image(&attachments::pasted_image_dir(), bytes)?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn quick_entry_submit<R: Runtime>(
    app: AppHandle<R>,
    text: String,
    new_chat: bool,
) -> AppResult<()> {
    desktop_shell::submit_quick_entry(&app, text, new_chat)
}

#[tauri::command]
pub fn quick_entry_dismiss<R: Runtime>(app: AppHandle<R>) {
    desktop_shell::close_quick_entry(&app);
}
