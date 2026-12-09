//! Artifact previews.
//!
//! Agent-produced HTML, SVG and Mermaid previews never run in the app's own origin. The frontend
//! stages a self-contained document here and loads it in a sandboxed iframe from the
//! `pi-artifact:` protocol. Each response carries its own strict CSP (no network, no forms, no
//! base/frames), so artifact scripts cannot reach Tauri IPC, the app origin, or the internet.
//! Staged documents, file reads and external copies are all size- and count-bounded.

use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::Arc,
};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::http::{Response, StatusCode, header};
use uuid::Uuid;

use crate::error::{AppError, AppResult};

pub const PROTOCOL: &str = "pi-artifact";
pub const MAX_STAGED_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_STAGED_ENTRIES: usize = 8;
pub const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_EXTERNAL_FILES: usize = 16;
const PREVIEW_EXTENSIONS: &[&str] = &["html", "htm", "svg", "md", "markdown", "mmd", "mermaid"];
const EXTERNAL_EXTENSIONS: &[&str] = &["html", "svg", "md", "mmd", "txt"];
/// Origins that serve the app's own bundled assets. Only the Mermaid runtime is loaded from here.
const APP_ASSET_ORIGINS: &[&str] = &[
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
    "http://localhost:1420",
];
const PERMISSIONS_POLICY: &str = "accelerometer=(), bluetooth=(), camera=(), clipboard-read=(), \
     display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), \
     payment=(), serial=(), usb=()";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageArtifactRequest {
    pub content: String,
    #[serde(default)]
    pub allow_scripts: bool,
    #[serde(default)]
    pub script_src: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactFile {
    pub path: String,
    pub content: String,
    pub bytes: u64,
}

struct StagedDocument {
    token: String,
    body: Arc<Vec<u8>>,
    csp: String,
}

/// Bounded, in-memory store of documents currently shown in the preview iframe.
#[derive(Default)]
pub struct ArtifactStore {
    entries: Mutex<VecDeque<StagedDocument>>,
}

impl ArtifactStore {
    pub fn stage(&self, request: StageArtifactRequest) -> AppResult<String> {
        if request.content.len() > MAX_STAGED_BYTES {
            return Err(AppError::Message(format!(
                "The preview is larger than {} MiB",
                MAX_STAGED_BYTES / 1024 / 1024
            )));
        }
        let script_src = request
            .script_src
            .as_deref()
            .map(validate_script_src)
            .transpose()?;
        let csp = content_security_policy(request.allow_scripts, script_src.as_deref());
        let token = Uuid::new_v4().simple().to_string();
        let mut entries = self.entries.lock();
        while entries.len() >= MAX_STAGED_ENTRIES {
            entries.pop_front();
        }
        entries.push_back(StagedDocument {
            token: token.clone(),
            body: Arc::new(request.content.into_bytes()),
            csp,
        });
        Ok(token)
    }

    pub fn release(&self, token: &str) {
        self.entries.lock().retain(|entry| entry.token != token);
    }

    fn get(&self, token: &str) -> Option<(Arc<Vec<u8>>, String)> {
        self.entries
            .lock()
            .iter()
            .find(|entry| entry.token == token)
            .map(|entry| (entry.body.clone(), entry.csp.clone()))
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.lock().len()
    }

    /// Serves `pi-artifact://localhost/<token>` (or `http://pi-artifact.localhost/<token>`).
    pub fn respond(&self, path: &str) -> Response<Vec<u8>> {
        let token = path.trim_start_matches('/').split(['?', '#', '/']).next();
        let Some((body, csp)) = token
            .filter(|value| !value.is_empty())
            .and_then(|value| self.get(value))
        else {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                .header(header::CACHE_CONTROL, "no-store")
                .header(
                    header::CONTENT_SECURITY_POLICY,
                    content_security_policy(false, None),
                )
                .body(b"This preview has expired. Reopen it from the conversation.".to_vec())
                .unwrap_or_default();
        };
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .header(header::CONTENT_SECURITY_POLICY, csp)
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::REFERRER_POLICY, "no-referrer")
            .header("Permissions-Policy", PERMISSIONS_POLICY)
            .body(body.as_ref().clone())
            .unwrap_or_default()
    }
}

/// No network, no forms, no nested frames, no `<base>`. Scripts are inline-only, plus the
/// bundled Mermaid runtime when one is requested.
pub fn content_security_policy(allow_scripts: bool, script_src: Option<&str>) -> String {
    let scripts = match (allow_scripts, script_src) {
        (false, _) => "'none'".to_owned(),
        (true, None) => "'unsafe-inline'".to_owned(),
        (true, Some(source)) => format!("'unsafe-inline' {source}"),
    };
    format!(
        "default-src 'none'; script-src {scripts}; style-src 'unsafe-inline'; \
         img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; \
         frame-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'; \
         base-uri 'none'"
    )
}

fn validate_script_src(source: &str) -> AppResult<String> {
    let valid = !source.is_empty()
        && source.len() <= 512
        && !source
            .chars()
            .any(|character| character.is_whitespace() || "';,\"".contains(character))
        && APP_ASSET_ORIGINS.iter().any(|origin| {
            source
                .strip_prefix(origin)
                .is_some_and(|rest| rest.starts_with('/'))
        });
    if valid {
        Ok(source.to_owned())
    } else {
        Err(AppError::Message(
            "Preview scripts may only load from the app's bundled assets".into(),
        ))
    }
}

fn has_extension(path: &Path, allowed: &[&str]) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| allowed.contains(&value.to_ascii_lowercase().as_str()))
}

/// Resolves an agent-reported path inside the project. Paths that escape the project (including
/// through `..` or links) and non-previewable extensions are refused.
pub fn resolve_project_file(root: &Path, requested: &str) -> AppResult<PathBuf> {
    let requested = requested.trim().trim_start_matches('@');
    if requested.is_empty() || requested.chars().any(char::is_control) {
        return Err(AppError::Message("The artifact path is invalid".into()));
    }
    let candidate = Path::new(requested);
    if !has_extension(candidate, PREVIEW_EXTENSIONS) {
        return Err(AppError::Message(
            "Only HTML, SVG, Markdown and Mermaid files can be previewed".into(),
        ));
    }
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        root.join(candidate)
    };
    let root = std::fs::canonicalize(root)?;
    let resolved = std::fs::canonicalize(&joined)
        .map_err(|_| AppError::Message("The artifact file no longer exists".into()))?;
    if !resolved.starts_with(&root) {
        return Err(AppError::Message(
            "Only files inside the project can be previewed".into(),
        ));
    }
    Ok(resolved)
}

pub fn read_project_file(root: &Path, requested: &str) -> AppResult<ArtifactFile> {
    let path = resolve_project_file(root, requested)?;
    let metadata = std::fs::metadata(&path)?;
    if !metadata.is_file() {
        return Err(AppError::Message("The artifact path is not a file".into()));
    }
    if metadata.len() > MAX_FILE_BYTES {
        return Err(AppError::Message(format!(
            "The file is larger than {} MiB and cannot be previewed",
            MAX_FILE_BYTES / 1024 / 1024
        )));
    }
    let bytes = std::fs::read(&path)?;
    Ok(ArtifactFile {
        path: requested.to_owned(),
        bytes: bytes.len() as u64,
        content: String::from_utf8_lossy(&bytes).into_owned(),
    })
}

/// Keeps a file name usable on Windows and forces a known extension.
pub fn sanitize_file_name(name: &str, fallback_extension: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|character| {
            if character.is_control() || "<>:\"/\\|?*".contains(character) {
                '-'
            } else {
                character
            }
        })
        .collect();
    let cleaned = cleaned
        .trim()
        .trim_matches('.')
        .chars()
        .take(96)
        .collect::<String>();
    let stem = if cleaned.is_empty() {
        "artifact".to_owned()
    } else {
        cleaned
    };
    if has_extension(Path::new(&stem), EXTERNAL_EXTENSIONS) {
        stem
    } else {
        format!("{stem}.{fallback_extension}")
    }
}

/// Writes a copy for the system's default handler and prunes older copies.
pub fn write_external_copy(directory: &Path, content: &str, extension: &str) -> AppResult<PathBuf> {
    let extension = extension.to_ascii_lowercase();
    if !EXTERNAL_EXTENSIONS.contains(&extension.as_str()) {
        return Err(AppError::Message("Unsupported artifact type".into()));
    }
    if content.len() > MAX_STAGED_BYTES {
        return Err(AppError::Message(
            "The artifact is too large to open".into(),
        ));
    }
    std::fs::create_dir_all(directory)?;
    prune_external_copies(directory, MAX_EXTERNAL_FILES.saturating_sub(1));
    let path = directory.join(format!("artifact-{}.{extension}", Uuid::new_v4().simple()));
    std::fs::write(&path, content)?;
    Ok(path)
}

fn prune_external_copies(directory: &Path, keep: usize) {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };
    let mut files = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().starts_with("artifact-"))
        .filter_map(|entry| {
            let modified = entry.metadata().ok()?.modified().ok()?;
            Some((modified, entry.path()))
        })
        .collect::<Vec<_>>();
    if files.len() <= keep {
        return;
    }
    files.sort_by_key(|entry| std::cmp::Reverse(entry.0));
    for (_, path) in files.into_iter().skip(keep) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(feature = "desktop")]
pub mod commands {
    use std::sync::Arc;

    use tauri::{AppHandle, State};

    use super::{
        ArtifactFile, ArtifactStore, MAX_STAGED_BYTES, StageArtifactRequest, read_project_file,
        sanitize_file_name, write_external_copy,
    };
    use crate::{
        commands::AppState,
        error::{AppError, AppResult},
    };

    #[tauri::command]
    pub fn stage_artifact(
        request: StageArtifactRequest,
        store: State<'_, Arc<ArtifactStore>>,
    ) -> AppResult<String> {
        store.stage(request)
    }

    #[tauri::command]
    pub fn release_artifact(token: String, store: State<'_, Arc<ArtifactStore>>) {
        store.release(&token);
    }

    #[tauri::command]
    pub async fn read_artifact_file(
        project_id: String,
        path: String,
        state: State<'_, AppState>,
    ) -> AppResult<ArtifactFile> {
        let project = state
            .manager
            .config
            .project(&project_id)
            .ok_or(AppError::ProjectNotFound)?;
        tauri::async_runtime::spawn_blocking(move || read_project_file(&project.path, &path))
            .await
            .map_err(|error| AppError::Message(format!("Unable to read the artifact: {error}")))?
    }

    #[tauri::command]
    pub async fn save_artifact(
        app: AppHandle,
        content: String,
        file_name: String,
        extension: String,
    ) -> AppResult<Option<String>> {
        use tauri_plugin_dialog::DialogExt;

        if content.len() > MAX_STAGED_BYTES {
            return Err(AppError::Message(
                "The artifact is too large to save".into(),
            ));
        }
        let name = sanitize_file_name(&file_name, &extension);
        let filter = std::path::Path::new(&name)
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("txt")
            .to_owned();
        let picked = tauri::async_runtime::spawn_blocking(move || {
            app.dialog()
                .file()
                .set_title("Save artifact")
                .set_file_name(name)
                .add_filter("Artifact", &[filter.as_str()])
                .blocking_save_file()
        })
        .await
        .map_err(|error| AppError::Message(format!("Unable to open the save dialog: {error}")))?;
        let Some(picked) = picked else {
            return Ok(None);
        };
        let path = picked
            .into_path()
            .map_err(|_| AppError::Message("The selected location is not a local file".into()))?;
        std::fs::write(&path, content)?;
        Ok(Some(path.display().to_string()))
    }

    #[tauri::command]
    pub async fn open_artifact_external(
        app: AppHandle,
        content: String,
        extension: String,
    ) -> AppResult<()> {
        use tauri_plugin_opener::OpenerExt;

        let directory = std::env::temp_dir().join("pi-desktop-artifacts");
        let path = tauri::async_runtime::spawn_blocking(move || {
            write_external_copy(&directory, &content, &extension)
        })
        .await
        .map_err(|error| AppError::Message(format!("Unable to write the artifact: {error}")))??;
        app.opener()
            .open_path(path.to_string_lossy(), None::<&str>)
            .map_err(|error| AppError::Message(format!("Unable to open the artifact: {error}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(content: &str) -> StageArtifactRequest {
        StageArtifactRequest {
            content: content.into(),
            allow_scripts: true,
            script_src: None,
        }
    }

    #[test]
    fn staged_documents_are_bounded_and_evict_oldest() {
        let store = ArtifactStore::default();
        let first = store.stage(request("<p>first</p>")).unwrap();
        for index in 0..MAX_STAGED_ENTRIES {
            store.stage(request(&format!("<p>{index}</p>"))).unwrap();
        }
        assert_eq!(store.len(), MAX_STAGED_ENTRIES);
        assert_eq!(
            store.respond(&format!("/{first}")).status(),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn oversized_documents_are_refused() {
        let store = ArtifactStore::default();
        let large = "a".repeat(MAX_STAGED_BYTES + 1);
        assert!(store.stage(request(&large)).is_err());
        assert_eq!(store.len(), 0);
    }

    #[test]
    fn responses_carry_a_strict_policy() {
        let store = ArtifactStore::default();
        let token = store.stage(request("<script>1</script>")).unwrap();
        let response = store.respond(&format!("/{token}"));
        assert_eq!(response.status(), StatusCode::OK);
        let csp = response
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.starts_with("default-src 'none'"));
        assert!(csp.contains("connect-src 'none'"));
        assert!(csp.contains("form-action 'none'"));
        assert!(csp.contains("script-src 'unsafe-inline';"));
        assert_eq!(
            response
                .headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .unwrap(),
            "nosniff"
        );
        assert_eq!(response.body(), b"<script>1</script>");

        store.release(&token);
        assert_eq!(
            store.respond(&format!("/{token}")).status(),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn scripts_can_be_disabled_or_limited_to_bundled_assets() {
        assert!(content_security_policy(false, None).contains("script-src 'none'"));
        let store = ArtifactStore::default();
        assert!(
            store
                .stage(StageArtifactRequest {
                    content: "x".into(),
                    allow_scripts: true,
                    script_src: Some("http://tauri.localhost/assets/mermaid.tiny.js".into()),
                })
                .is_ok()
        );
        for source in [
            "https://cdn.example.com/x.js",
            "http://tauri.localhost.evil.test/x.js",
            "http://tauri.localhost/x.js 'unsafe-eval'",
            "http://tauri.localhost/x.js;connect-src *",
            "*",
        ] {
            assert!(validate_script_src(source).is_err(), "{source}");
        }
    }

    #[test]
    fn project_files_must_stay_inside_the_project() {
        let directory = tempfile::tempdir().unwrap();
        let project = directory.path().join("project");
        std::fs::create_dir_all(project.join("docs")).unwrap();
        std::fs::write(project.join("docs/page.html"), "<h1>hi</h1>").unwrap();
        std::fs::write(directory.path().join("outside.html"), "secret").unwrap();
        std::fs::write(project.join("notes.txt"), "text").unwrap();

        let file = read_project_file(&project, "docs/page.html").unwrap();
        assert_eq!(file.content, "<h1>hi</h1>");
        assert!(read_project_file(&project, "@docs/page.html").is_ok());
        assert!(read_project_file(&project, "../outside.html").is_err());
        let outside = directory.path().join("outside.html");
        assert!(read_project_file(&project, &outside.to_string_lossy()).is_err());
        assert!(read_project_file(&project, "notes.txt").is_err());
        assert!(read_project_file(&project, "missing.html").is_err());
    }

    #[test]
    fn oversized_project_files_are_refused() {
        let directory = tempfile::tempdir().unwrap();
        let large = vec![b'a'; MAX_FILE_BYTES as usize + 1];
        std::fs::write(directory.path().join("big.html"), large).unwrap();
        assert!(read_project_file(directory.path(), "big.html").is_err());
    }

    #[test]
    fn file_names_are_sanitized() {
        assert_eq!(sanitize_file_name("My page", "html"), "My page.html");
        assert_eq!(sanitize_file_name("a/b:c?.svg", "svg"), "a-b-c-.svg");
        assert_eq!(sanitize_file_name("  ", "md"), "artifact.md");
        assert_eq!(sanitize_file_name("x.exe", "html"), "x.exe.html");
    }

    #[test]
    fn external_copies_are_pruned() {
        let directory = tempfile::tempdir().unwrap();
        for _ in 0..(MAX_EXTERNAL_FILES + 4) {
            write_external_copy(directory.path(), "<p>x</p>", "html").unwrap();
        }
        let count = std::fs::read_dir(directory.path()).unwrap().count();
        assert!(count <= MAX_EXTERNAL_FILES, "{count}");
        assert!(write_external_copy(directory.path(), "x", "exe").is_err());
    }
}
