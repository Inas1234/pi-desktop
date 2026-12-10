//! Working-tree change inspection for the changes panel.
//!
//! Git projects are inspected by running the user's installed `git` with fixed, validated
//! arguments rather than linking libgit2. That keeps the binary small (no native dependency or
//! extra build tooling), always agrees with the user's own `git status`, and still lets every
//! process stay bounded: stdout reads are capped, stderr is drained into a small buffer, every
//! call has a timeout, and nothing runs unless the panel asks for it.
//!
//! Hardening applied to every invocation:
//! - `--literal-pathspecs` and a `--` separator so paths are never parsed as options or globs;
//! - `core.fsmonitor=false`, `--no-ext-diff`, and `--no-textconv` so repository configuration
//!   cannot launch helper programs while the panel reads diffs;
//! - `GIT_OPTIONAL_LOCKS=0` so status refreshes never contend with the agent's own git use;
//! - inherited `GIT_DIR`-style variables are removed so the project folder decides the repo.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    time::Duration,
};

use serde::Serialize;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

use crate::error::{AppError, AppResult};

/// Maximum number of files listed in one report.
pub const MAX_LISTED_FILES: usize = 1_000;
/// Maximum bytes read from `git status` or `git diff --numstat` for one report.
pub const MAX_LIST_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
/// Maximum bytes of a single file's patch sent to the WebView.
pub const MAX_FILE_DIFF_BYTES: usize = 512 * 1024;
/// Maximum lines of a single file's patch sent to the WebView.
pub const MAX_FILE_DIFF_LINES: usize = 20_000;
/// Untracked files larger than this are not line-counted or synthesized into a diff.
pub const MAX_UNTRACKED_FILE_BYTES: u64 = 512 * 1024;
/// Total bytes read across all untracked files while counting lines for one report.
pub const MAX_UNTRACKED_COUNT_BUDGET: u64 = 8 * 1024 * 1024;
const MAX_STDERR_BYTES: usize = 8 * 1024;
const MAX_PATH_LENGTH: usize = 4_096;
const BINARY_SNIFF_BYTES: usize = 8_000;
const GIT_TIMEOUT: Duration = Duration::from_secs(20);

/// Global git options placed before every subcommand.
const GIT_GLOBAL_ARGS: &[&str] = &[
    "--no-pager",
    "--literal-pathspecs",
    "-c",
    "core.quotepath=false",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "color.ui=never",
    "-c",
    "diff.noprefix=false",
    "-c",
    "diff.mnemonicPrefix=false",
];

/// Environment variables that would redirect git away from the project folder.
const GIT_REDIRECT_VARIABLES: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_EXTERNAL_DIFF",
    "GIT_DIFF_OPTS",
];

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChangeStatus {
    Modified,
    Added,
    Deleted,
    Untracked,
    Conflicted,
    Typechange,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    /// Project-relative path using `/` separators.
    pub path: String,
    pub status: ChangeStatus,
    pub added: Option<u64>,
    pub removed: Option<u64>,
    pub binary: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChangesSource {
    Git,
    None,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangesReport {
    pub source: ChangesSource,
    pub repo_root: Option<String>,
    pub files: Vec<ChangedFile>,
    /// True when the file list was cut at [`MAX_LISTED_FILES`] or the output byte cap.
    pub truncated: bool,
    /// Explains why git information is unavailable, when it is.
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    pub status: Option<ChangeStatus>,
    pub binary: bool,
    pub too_large: bool,
    /// Unified hunks starting at the first `@@` line; `None` when binary, too large, or clean.
    pub patch: Option<String>,
    pub added: u64,
    pub removed: u64,
    pub message: Option<String>,
}

/// A resolved repository for one project folder.
#[derive(Debug, Clone)]
pub struct GitRepo {
    git: PathBuf,
    root: PathBuf,
    /// Project folder relative to the repository root, `/`-separated with a trailing `/`,
    /// or empty when the project is the repository root.
    prefix: String,
    /// `HEAD`, or the empty tree when the repository has no commits yet.
    base: String,
    has_head: bool,
}

enum Discovery {
    Repo(GitRepo),
    Unavailable(String),
}

struct GitOutput {
    status: ExitStatus,
    stdout: Vec<u8>,
    stderr: String,
    truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StatusEntry {
    path: String,
    index: char,
    worktree: char,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct NumstatEntry {
    path: String,
    added: Option<u64>,
    removed: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedPatch {
    binary: bool,
    hunks: String,
    added: u64,
    removed: u64,
    lines: usize,
}

// ---------------------------------------------------------------------------------------------
// Public operations
// ---------------------------------------------------------------------------------------------

pub async fn list_changes(project_path: &Path) -> AppResult<ChangesReport> {
    let repo = match discover(project_path).await? {
        Discovery::Repo(repo) => repo,
        Discovery::Unavailable(message) => {
            return Ok(ChangesReport {
                source: ChangesSource::None,
                repo_root: None,
                files: Vec::new(),
                truncated: false,
                message: Some(message),
            });
        }
    };

    let pathspec = repo.scope_pathspec();
    let mut status_args = vec![
        "status",
        "--porcelain=v1",
        "-z",
        "--no-renames",
        "--untracked-files=all",
        "--",
    ];
    status_args.extend(pathspec.as_deref());
    let status = run_git(&repo.git, &repo.root, &status_args, MAX_LIST_OUTPUT_BYTES).await?;
    ensure_success(&status, "read git status")?;

    let mut numstat_args = vec![
        "diff",
        "--numstat",
        "-z",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        repo.base.as_str(),
        "--",
    ];
    numstat_args.extend(pathspec.as_deref());
    let numstat = run_git(&repo.git, &repo.root, &numstat_args, MAX_LIST_OUTPUT_BYTES).await?;
    ensure_success(&numstat, "count git changes")?;

    let (mut files, mut truncated) = merge_entries(
        &repo.prefix,
        parse_status(&status.stdout),
        parse_numstat(&numstat.stdout),
    );
    truncated |= status.truncated || numstat.truncated;

    let project = project_path.to_path_buf();
    let files = tokio::task::spawn_blocking(move || {
        count_untracked_lines(&project, &mut files);
        files
    })
    .await
    .map_err(|error| AppError::Message(format!("Change scan failed: {error}")))?;

    Ok(ChangesReport {
        source: ChangesSource::Git,
        repo_root: Some(repo.root.to_string_lossy().into_owned()),
        files,
        truncated,
        message: None,
    })
}

pub async fn file_diff(project_path: &Path, relative: &str) -> AppResult<FileDiff> {
    let relative = validate_relative_path(relative)?;
    let repo = require_repo(project_path).await?;
    let repo_path = repo.repo_path(&relative);
    let mut diff = FileDiff {
        path: relative.clone(),
        status: None,
        binary: false,
        too_large: false,
        patch: None,
        added: 0,
        removed: 0,
        message: None,
    };

    let Some(entry) = repo.status_of(&repo_path).await? else {
        diff.message = Some("No changes in this file".into());
        return Ok(diff);
    };
    let status = status_kind(entry.index, entry.worktree);
    diff.status = status;

    if status == Some(ChangeStatus::Untracked) {
        let target = resolve_inside(project_path, &relative)?;
        return tokio::task::spawn_blocking(move || {
            fill_untracked_diff(&target, &mut diff)?;
            Ok(diff)
        })
        .await
        .map_err(|error| AppError::Message(format!("Diff read failed: {error}")))?;
    }

    let args = [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "-U3",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        repo.base.as_str(),
        "--",
        repo_path.as_str(),
    ];
    let output = run_git(&repo.git, &repo.root, &args, MAX_FILE_DIFF_BYTES).await?;
    if output.truncated {
        diff.too_large = true;
        return Ok(diff);
    }
    ensure_success(&output, "read the git diff")?;
    apply_parsed_patch(&mut diff, parse_file_patch(&output.stdout));
    Ok(diff)
}

/// Discards one file's working-tree change. The current content always goes to the Windows
/// Recycle Bin first, so nothing is lost without a recovery path, and git never hard-resets.
pub async fn discard_file(project_path: &Path, relative: &str) -> AppResult<()> {
    let relative = validate_relative_path(relative)?;
    let repo = require_repo(project_path).await?;
    let repo_path = repo.repo_path(&relative);
    let entry = repo
        .status_of(&repo_path)
        .await?
        .ok_or_else(|| AppError::Message("This file has no changes to discard".into()))?;
    let status = status_kind(entry.index, entry.worktree)
        .ok_or_else(|| AppError::Message("This file has no changes to discard".into()))?;
    let target = resolve_inside(project_path, &relative)?;

    match plan_discard(status, entry.index, repo.has_head) {
        DiscardPlan::Refuse(message) => Err(AppError::Message(message.into())),
        DiscardPlan::TrashOnly => trash_existing(&target).await,
        DiscardPlan::TrashAndUnstage => {
            trash_existing(&target).await?;
            let args = [
                "rm",
                "--cached",
                "--quiet",
                "--ignore-unmatch",
                "--",
                repo_path.as_str(),
            ];
            let output = run_git(&repo.git, &repo.root, &args, MAX_STDERR_BYTES).await?;
            ensure_success(&output, "unstage the new file")
        }
        DiscardPlan::TrashAndRestore => {
            trash_existing(&target).await?;
            let args = ["checkout", "HEAD", "--", repo_path.as_str()];
            let output = run_git(&repo.git, &repo.root, &args, MAX_STDERR_BYTES).await?;
            ensure_success(&output, "restore the committed version").map_err(|error| {
                AppError::Message(format!(
                    "{error}. The previous content is in the Recycle Bin."
                ))
            })
        }
    }
}

/// Resolves an existing changed file for "open in editor", refusing paths outside the project.
pub fn resolve_existing_file(project_path: &Path, relative: &str) -> AppResult<PathBuf> {
    let relative = validate_relative_path(relative)?;
    let target = resolve_inside(project_path, &relative)?;
    if !target.is_file() {
        return Err(AppError::Message(
            "This file no longer exists in the project".into(),
        ));
    }
    Ok(target)
}

/// Extensions Windows executes, rather than opens for editing, through the default association.
pub fn is_shell_executable(path: &Path) -> bool {
    const EXECUTABLE: &[&str] = &[
        "appref-ms",
        "bat",
        "cmd",
        "com",
        "cpl",
        "exe",
        "hta",
        "jar",
        "js",
        "jse",
        "lnk",
        "msc",
        "msi",
        "msp",
        "pif",
        "ps1",
        "psm1",
        "py",
        "pyw",
        "reg",
        "scr",
        "url",
        "vbe",
        "vbs",
        "ws",
        "wsc",
        "wsf",
        "wsh",
    ];
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            EXECUTABLE
                .iter()
                .any(|candidate| candidate.eq_ignore_ascii_case(extension))
        })
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

/// Validates a project-relative path supplied by the WebView and returns it `/`-separated.
pub fn validate_relative_path(input: &str) -> AppResult<String> {
    let invalid = |reason: &str| AppError::Message(format!("Invalid file path: {reason}"));
    if input.is_empty() {
        return Err(invalid("empty"));
    }
    if input.len() > MAX_PATH_LENGTH {
        return Err(invalid("too long"));
    }
    if input.chars().any(char::is_control) {
        return Err(invalid("control characters"));
    }
    let normalized = input.replace('\\', "/");
    if normalized.starts_with('/') {
        return Err(invalid("must be relative to the project"));
    }
    // Rejects drive letters (`C:`) and NTFS alternate data streams (`file:stream`).
    if normalized.contains(':') {
        return Err(invalid("must be relative to the project"));
    }
    for segment in normalized.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(invalid("must not contain empty, '.', or '..' segments"));
        }
    }
    let first = normalized.split('/').next().unwrap_or_default();
    if first.eq_ignore_ascii_case(".git") {
        return Err(invalid("git metadata cannot be changed here"));
    }
    Ok(normalized)
}

/// Joins a validated relative path to the project and confirms that symlinks or junctions do
/// not lead outside it.
pub(crate) fn resolve_inside(project_path: &Path, relative: &str) -> AppResult<PathBuf> {
    let root = std::fs::canonicalize(project_path)?;
    let candidate = relative
        .split('/')
        .fold(project_path.to_path_buf(), |path, segment| {
            path.join(segment)
        });
    let mut existing = candidate.as_path();
    loop {
        if std::fs::symlink_metadata(existing).is_ok() {
            break;
        }
        existing = existing
            .parent()
            .ok_or_else(|| AppError::Message("Invalid file path".into()))?;
    }
    let resolved = std::fs::canonicalize(existing)?;
    if !resolved.starts_with(&root) {
        return Err(AppError::Message(
            "This file resolves outside the project folder".into(),
        ));
    }
    Ok(candidate)
}

// ---------------------------------------------------------------------------------------------
// Git process plumbing
// ---------------------------------------------------------------------------------------------

async fn discover(project_path: &Path) -> AppResult<Discovery> {
    let Ok(git) = which::which("git") else {
        return Ok(Discovery::Unavailable(
            "Git was not found on PATH. Showing files Pi edited in this chat.".into(),
        ));
    };
    let cwd = simplify_path(project_path);
    let output = run_git(
        &git,
        &cwd,
        &["rev-parse", "--show-toplevel", "--show-prefix"],
        64 * 1024,
    )
    .await?;
    if !output.status.success() {
        let stderr = output.stderr.to_ascii_lowercase();
        let message = if stderr.contains("not a git repository") {
            "Not a git repository. Showing files Pi edited in this chat.".to_owned()
        } else if stderr.contains("dubious ownership") {
            "Git refused this folder because of its ownership (safe.directory). Showing files Pi edited in this chat.".to_owned()
        } else {
            format!(
                "Git could not read this folder: {}",
                first_line(&output.stderr)
            )
        };
        return Ok(Discovery::Unavailable(message));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut lines = text.split('\n').map(|line| line.trim_end_matches('\r'));
    let root = lines.next().unwrap_or_default();
    if root.is_empty() {
        return Ok(Discovery::Unavailable(
            "Git did not report a working tree for this folder.".into(),
        ));
    }
    let prefix = normalize_prefix(lines.next().unwrap_or_default());
    let root = PathBuf::from(root);

    let head = run_git(
        &git,
        &root,
        &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
        4 * 1024,
    )
    .await?;
    let has_head = head.status.success();
    let base = if has_head {
        "HEAD".to_owned()
    } else {
        // Hash of the empty tree for this repository's object format, computed without writing.
        let empty = run_git(
            &git,
            &root,
            &["hash-object", "-t", "tree", "--stdin"],
            4 * 1024,
        )
        .await?;
        ensure_success(&empty, "prepare a repository without commits")?;
        let hash = String::from_utf8_lossy(&empty.stdout).trim().to_owned();
        if hash.is_empty() || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(AppError::Message(
                "Git returned an unexpected empty-tree id".into(),
            ));
        }
        hash
    };

    Ok(Discovery::Repo(GitRepo {
        git,
        root,
        prefix,
        base,
        has_head,
    }))
}

async fn require_repo(project_path: &Path) -> AppResult<GitRepo> {
    match discover(project_path).await? {
        Discovery::Repo(repo) => Ok(repo),
        Discovery::Unavailable(message) => Err(AppError::Message(message)),
    }
}

impl GitRepo {
    fn repo_path(&self, relative: &str) -> String {
        format!("{}{relative}", self.prefix)
    }

    fn scope_pathspec(&self) -> Option<String> {
        let trimmed = self.prefix.trim_end_matches('/');
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    }

    async fn status_of(&self, repo_path: &str) -> AppResult<Option<StatusEntry>> {
        let args = [
            "status",
            "--porcelain=v1",
            "-z",
            "--no-renames",
            "--untracked-files=all",
            "--",
            repo_path,
        ];
        let output = run_git(&self.git, &self.root, &args, 64 * 1024).await?;
        ensure_success(&output, "read git status")?;
        Ok(parse_status(&output.stdout)
            .into_iter()
            .find(|entry| entry.path == repo_path))
    }
}

async fn run_git(git: &Path, cwd: &Path, args: &[&str], limit: usize) -> AppResult<GitOutput> {
    let mut command = Command::new(git);
    command
        .current_dir(cwd)
        .args(GIT_GLOBAL_ARGS)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .env("LANGUAGE", "C");
    for variable in GIT_REDIRECT_VARIABLES {
        command.env_remove(variable);
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = command
        .spawn()
        .map_err(|error| AppError::Message(format!("Unable to start git: {error}")))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let work = async move {
        let stderr_task = tokio::spawn(async move {
            match stderr {
                Some(stream) => read_limited(stream, MAX_STDERR_BYTES, true).await.0,
                None => Vec::new(),
            }
        });
        let (stdout, truncated) = match stdout {
            Some(stream) => read_limited(stream, limit, false).await,
            None => (Vec::new(), false),
        };
        if truncated {
            let _ = child.start_kill();
        }
        let status = child.wait().await?;
        let stderr = stderr_task.await.unwrap_or_default();
        Ok::<_, AppError>(GitOutput {
            status,
            stdout,
            stderr: String::from_utf8_lossy(&stderr).into_owned(),
            truncated,
        })
    };
    tokio::time::timeout(GIT_TIMEOUT, work)
        .await
        .map_err(|_| AppError::Message("Git took too long to respond".into()))?
}

/// Reads at most `limit` bytes. When `drain` is set, the remainder is discarded so the child can
/// never block on a full pipe; otherwise reading stops and the caller kills the process.
async fn read_limited(
    mut stream: impl AsyncRead + Unpin,
    limit: usize,
    drain: bool,
) -> (Vec<u8>, bool) {
    let mut buffer = Vec::new();
    let mut chunk = [0_u8; 16 * 1024];
    let mut truncated = false;
    while let Ok(read) = stream.read(&mut chunk).await {
        if read == 0 {
            break;
        }
        let room = limit.saturating_sub(buffer.len());
        if read > room {
            buffer.extend_from_slice(&chunk[..room]);
            truncated = true;
            if !drain {
                break;
            }
        } else {
            buffer.extend_from_slice(&chunk[..read]);
        }
    }
    (buffer, truncated)
}

fn ensure_success(output: &GitOutput, action: &str) -> AppResult<()> {
    if output.status.success() {
        return Ok(());
    }
    let detail = first_line(&output.stderr);
    Err(AppError::Message(if detail.is_empty() {
        format!("Git could not {action}")
    } else {
        format!("Git could not {action}: {detail}")
    }))
}

fn first_line(text: &str) -> String {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default()
        .chars()
        .take(300)
        .collect()
}

/// Removes the `\\?\` verbatim prefix that `canonicalize` adds on Windows; git expects a
/// conventional drive or UNC path as its working directory.
fn simplify_path(path: &Path) -> PathBuf {
    let text = path.as_os_str().to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\")
        && rest.as_bytes().get(1) == Some(&b':')
    {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

fn normalize_prefix(prefix: &str) -> String {
    let trimmed = prefix.trim().trim_matches('/');
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("{trimmed}/")
    }
}

async fn trash_existing(target: &Path) -> AppResult<()> {
    if std::fs::symlink_metadata(target).is_err() {
        return Ok(());
    }
    let target = target.to_path_buf();
    tokio::task::spawn_blocking(move || {
        trash::delete(&target).map_err(|error| {
            AppError::Message(format!(
                "Unable to move the file to the Recycle Bin: {error}"
            ))
        })
    })
    .await
    .map_err(|error| AppError::Message(format!("Discard failed: {error}")))?
}

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

/// Splits NUL-terminated records. The final segment is either empty (complete output) or a
/// partial record cut by the byte cap, so it is always dropped.
fn nul_fields(bytes: &[u8]) -> Vec<String> {
    let mut fields: Vec<String> = bytes
        .split(|byte| *byte == 0)
        .map(|field| String::from_utf8_lossy(field).into_owned())
        .collect();
    fields.pop();
    fields
}

fn parse_status(bytes: &[u8]) -> Vec<StatusEntry> {
    let fields = nul_fields(bytes);
    let mut entries = Vec::new();
    let mut index = 0;
    while index < fields.len() {
        let field = &fields[index];
        index += 1;
        let mut chars = field.chars();
        let (Some(x), Some(y), Some(' ')) = (chars.next(), chars.next(), chars.next()) else {
            continue;
        };
        // Rename and copy records carry the original path in the next field.
        if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            index += 1;
        }
        let path = chars.as_str();
        if path.is_empty() || x == '!' {
            continue;
        }
        entries.push(StatusEntry {
            path: path.to_owned(),
            index: x,
            worktree: y,
        });
    }
    entries
}

fn parse_numstat(bytes: &[u8]) -> Vec<NumstatEntry> {
    let fields = nul_fields(bytes);
    let mut entries = Vec::new();
    let mut index = 0;
    while index < fields.len() {
        let field = &fields[index];
        index += 1;
        let mut parts = field.splitn(3, '\t');
        let (Some(added), Some(removed), Some(path)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let path = if path.is_empty() {
            // Rename form: `added\tremoved\t\0old\0new\0`.
            let new_path = fields.get(index + 1).cloned().unwrap_or_default();
            index += 2;
            new_path
        } else {
            path.to_owned()
        };
        if path.is_empty() {
            continue;
        }
        entries.push(NumstatEntry {
            path,
            added: added.parse().ok(),
            removed: removed.parse().ok(),
        });
    }
    entries
}

fn status_kind(index: char, worktree: char) -> Option<ChangeStatus> {
    match (index, worktree) {
        ('?', '?') => Some(ChangeStatus::Untracked),
        ('!', _) => None,
        // Added to the index and then deleted from disk: no net change against HEAD.
        ('A', 'D') => None,
        ('U', _) | (_, 'U') | ('A', 'A') | ('D', 'D') => Some(ChangeStatus::Conflicted),
        ('T', _) | (_, 'T') => Some(ChangeStatus::Typechange),
        ('D', _) | (_, 'D') => Some(ChangeStatus::Deleted),
        ('A', _) => Some(ChangeStatus::Added),
        (' ', ' ') => None,
        _ => Some(ChangeStatus::Modified),
    }
}

/// Combines status and numstat records into project-relative files, sorted by path.
fn merge_entries(
    prefix: &str,
    status: Vec<StatusEntry>,
    numstat: Vec<NumstatEntry>,
) -> (Vec<ChangedFile>, bool) {
    let mut files: BTreeMap<String, ChangedFile> = BTreeMap::new();
    for entry in status {
        let Some(kind) = status_kind(entry.index, entry.worktree) else {
            continue;
        };
        let Some(path) = project_relative(prefix, &entry.path) else {
            continue;
        };
        files.insert(
            path.clone(),
            ChangedFile {
                path,
                status: kind,
                added: None,
                removed: None,
                binary: false,
            },
        );
    }
    for entry in numstat {
        let Some(path) = project_relative(prefix, &entry.path) else {
            continue;
        };
        let file = files.entry(path.clone()).or_insert_with(|| ChangedFile {
            path,
            status: ChangeStatus::Modified,
            added: None,
            removed: None,
            binary: false,
        });
        file.binary = entry.added.is_none() && entry.removed.is_none();
        file.added = entry.added;
        file.removed = entry.removed;
    }
    let truncated = files.len() > MAX_LISTED_FILES;
    (
        files.into_values().take(MAX_LISTED_FILES).collect(),
        truncated,
    )
}

fn project_relative(prefix: &str, repo_path: &str) -> Option<String> {
    // Nested repositories and untracked directories are reported with a trailing slash.
    if repo_path.ends_with('/') {
        return None;
    }
    let relative = repo_path.strip_prefix(prefix)?;
    (!relative.is_empty()).then(|| relative.to_owned())
}

fn count_untracked_lines(project_path: &Path, files: &mut [ChangedFile]) {
    let mut budget = MAX_UNTRACKED_COUNT_BUDGET;
    for file in files
        .iter_mut()
        .filter(|file| file.status == ChangeStatus::Untracked)
    {
        let Ok(target) = resolve_inside(project_path, &file.path) else {
            continue;
        };
        let Ok(metadata) = std::fs::metadata(&target) else {
            continue;
        };
        if !metadata.is_file()
            || metadata.len() > MAX_UNTRACKED_FILE_BYTES
            || metadata.len() > budget
        {
            continue;
        }
        budget -= metadata.len();
        let Ok(bytes) = std::fs::read(&target) else {
            continue;
        };
        if is_binary(&bytes) {
            file.binary = true;
            continue;
        }
        file.added = Some(count_lines(&bytes) as u64);
        file.removed = Some(0);
    }
}

fn is_binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(BINARY_SNIFF_BYTES)].contains(&0)
}

fn count_lines(bytes: &[u8]) -> usize {
    if bytes.is_empty() {
        return 0;
    }
    let newlines = bytes.iter().filter(|byte| **byte == b'\n').count();
    if bytes.last() == Some(&b'\n') {
        newlines
    } else {
        newlines + 1
    }
}

/// Extracts the hunks of a single-file `git diff` and counts added and removed lines.
fn parse_file_patch(bytes: &[u8]) -> ParsedPatch {
    let text = String::from_utf8_lossy(bytes);
    let mut parsed = ParsedPatch {
        binary: false,
        hunks: String::new(),
        added: 0,
        removed: 0,
        lines: 0,
    };
    let mut in_hunks = false;
    let mut headers_seen = 0;
    for line in text.split_inclusive('\n') {
        let content = line.trim_end_matches('\n');
        if content.starts_with("diff --git ") {
            headers_seen += 1;
            if headers_seen > 1 {
                break;
            }
            in_hunks = false;
            continue;
        }
        if !in_hunks {
            if content.starts_with("Binary files ") || content == "GIT binary patch" {
                parsed.binary = true;
            }
            if !content.starts_with("@@") {
                continue;
            }
            in_hunks = true;
        }
        if content.starts_with('+') {
            parsed.added += 1;
        } else if content.starts_with('-') {
            parsed.removed += 1;
        }
        parsed.lines += 1;
        parsed.hunks.push_str(line);
    }
    parsed
}

fn apply_parsed_patch(diff: &mut FileDiff, parsed: ParsedPatch) {
    diff.binary = parsed.binary;
    diff.added = parsed.added;
    diff.removed = parsed.removed;
    if parsed.binary {
        return;
    }
    if parsed.lines > MAX_FILE_DIFF_LINES || parsed.hunks.len() > MAX_FILE_DIFF_BYTES {
        diff.too_large = true;
        return;
    }
    if parsed.hunks.is_empty() {
        diff.message = Some("No line changes (mode or metadata only)".into());
        return;
    }
    diff.patch = Some(parsed.hunks);
}

/// Builds an all-added patch for an untracked file, applying the same bounds as git diffs.
fn fill_untracked_diff(target: &Path, diff: &mut FileDiff) -> AppResult<()> {
    let metadata = std::fs::metadata(target)?;
    if !metadata.is_file() {
        diff.message = Some("Not a regular file".into());
        return Ok(());
    }
    if metadata.len() > MAX_FILE_DIFF_BYTES as u64 {
        diff.too_large = true;
        return Ok(());
    }
    let bytes = std::fs::read(target)?;
    if is_binary(&bytes) {
        diff.binary = true;
        return Ok(());
    }
    apply_parsed_patch(diff, synthesize_added_patch(&bytes));
    Ok(())
}

fn synthesize_added_patch(bytes: &[u8]) -> ParsedPatch {
    let text = String::from_utf8_lossy(bytes);
    let count = count_lines(bytes);
    let mut hunks = String::with_capacity(text.len() + count + 32);
    if count > 0 {
        hunks.push_str(&format!("@@ -0,0 +1,{count} @@\n"));
        for line in text.split_inclusive('\n') {
            hunks.push('+');
            hunks.push_str(line);
        }
        if !text.ends_with('\n') {
            hunks.push_str("\n\\ No newline at end of file\n");
        }
    }
    ParsedPatch {
        binary: false,
        lines: if count > 0 { count + 1 } else { 0 },
        hunks,
        added: count as u64,
        removed: 0,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DiscardPlan {
    Refuse(&'static str),
    /// Untracked file: move it to the Recycle Bin.
    TrashOnly,
    /// New file staged in the index: move it to the Recycle Bin and unstage it.
    TrashAndUnstage,
    /// Tracked file: move the current content to the Recycle Bin and check out `HEAD`.
    TrashAndRestore,
}

fn plan_discard(status: ChangeStatus, index: char, has_head: bool) -> DiscardPlan {
    match status {
        ChangeStatus::Conflicted => {
            DiscardPlan::Refuse("Resolve the merge conflict in git before discarding this file")
        }
        ChangeStatus::Untracked => DiscardPlan::TrashOnly,
        _ if !has_head || index == 'A' => DiscardPlan::TrashAndUnstage,
        _ => DiscardPlan::TrashAndRestore,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_relative_paths() {
        assert_eq!(
            validate_relative_path("src/app.tsx").unwrap(),
            "src/app.tsx"
        );
        assert_eq!(
            validate_relative_path(r"src\lib\types.ts").unwrap(),
            "src/lib/types.ts"
        );
        assert_eq!(
            validate_relative_path("docs/a file (1).md").unwrap(),
            "docs/a file (1).md"
        );
        assert_eq!(validate_relative_path("-rf").unwrap(), "-rf");
        for invalid in [
            "",
            "/etc/passwd",
            r"\\server\share\x",
            "C:/Windows/win.ini",
            "C:relative",
            "file.txt:stream",
            "../outside.txt",
            "src/../../outside",
            "src/./app.tsx",
            "src//app.tsx",
            "src/",
            ".git/config",
            ".GIT/hooks/pre-commit",
            "bad\0name",
            "bad\nname",
        ] {
            assert!(
                validate_relative_path(invalid).is_err(),
                "{invalid:?} should be rejected"
            );
        }
        assert!(validate_relative_path(&"a".repeat(MAX_PATH_LENGTH + 1)).is_err());
    }

    #[test]
    fn refuses_symlinks_that_escape_the_project() {
        let outside = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "secret").unwrap();
        std::fs::write(project.path().join("inside.txt"), "inside").unwrap();

        assert!(resolve_inside(project.path(), "inside.txt").is_ok());
        assert!(resolve_inside(project.path(), "missing/new.txt").is_ok());

        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(outside.path(), project.path().join("link"));
        #[cfg(not(windows))]
        let linked = std::os::unix::fs::symlink(outside.path(), project.path().join("link"));
        if linked.is_ok() {
            assert!(resolve_inside(project.path(), "link/secret.txt").is_err());
        }
    }

    #[test]
    fn parses_porcelain_status_records() {
        let output = b" M src/app.tsx\0?? new file.ts\0A  staged.rs\0 D gone.txt\0UU conflict.txt\0R  new.rs\0old.rs\0!! ignored\0AM partial";
        let entries = parse_status(output);
        let summary: Vec<_> = entries
            .iter()
            .map(|entry| {
                (
                    entry.path.as_str(),
                    status_kind(entry.index, entry.worktree),
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                ("src/app.tsx", Some(ChangeStatus::Modified)),
                ("new file.ts", Some(ChangeStatus::Untracked)),
                ("staged.rs", Some(ChangeStatus::Added)),
                ("gone.txt", Some(ChangeStatus::Deleted)),
                ("conflict.txt", Some(ChangeStatus::Conflicted)),
                ("new.rs", Some(ChangeStatus::Modified)),
            ]
        );
    }

    #[test]
    fn parses_numstat_including_binary_and_rename_forms() {
        let output = b"3\t1\tsrc/app.tsx\0-\t-\timage.png\0" as &[u8];
        let rename = b"2\t0\t\0old.rs\0new.rs\0";
        let mut bytes = output.to_vec();
        bytes.extend_from_slice(rename);
        assert_eq!(
            parse_numstat(&bytes),
            vec![
                NumstatEntry {
                    path: "src/app.tsx".into(),
                    added: Some(3),
                    removed: Some(1)
                },
                NumstatEntry {
                    path: "image.png".into(),
                    added: None,
                    removed: None
                },
                NumstatEntry {
                    path: "new.rs".into(),
                    added: Some(2),
                    removed: Some(0)
                },
            ]
        );
    }

    #[test]
    fn merges_entries_relative_to_the_project_prefix() {
        let status = parse_status(
            b" M app/src/main.rs\0?? app/notes.md\0 M other/readme.md\0?? app/vendor/\0",
        );
        let numstat = parse_numstat(b"4\t2\tapp/src/main.rs\0-\t-\tapp/logo.png\0");
        let (files, truncated) = merge_entries("app/", status, numstat);
        assert!(!truncated);
        assert_eq!(
            files,
            vec![
                ChangedFile {
                    path: "logo.png".into(),
                    status: ChangeStatus::Modified,
                    added: None,
                    removed: None,
                    binary: true,
                },
                ChangedFile {
                    path: "notes.md".into(),
                    status: ChangeStatus::Untracked,
                    added: None,
                    removed: None,
                    binary: false,
                },
                ChangedFile {
                    path: "src/main.rs".into(),
                    status: ChangeStatus::Modified,
                    added: Some(4),
                    removed: Some(2),
                    binary: false,
                },
            ]
        );
    }

    #[test]
    fn bounds_the_file_list() {
        let mut output = Vec::new();
        for index in 0..(MAX_LISTED_FILES + 5) {
            output.extend_from_slice(format!("?? file-{index:05}.txt\0").as_bytes());
        }
        let (files, truncated) = merge_entries("", parse_status(&output), Vec::new());
        assert!(truncated);
        assert_eq!(files.len(), MAX_LISTED_FILES);
    }

    #[test]
    fn drops_a_partial_record_cut_by_the_byte_cap() {
        let entries = parse_status(b" M complete.rs\0 M partial-na");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "complete.rs");
    }

    #[test]
    fn extracts_hunks_and_counts_from_a_git_patch() {
        let patch = b"diff --git a/src/app.tsx b/src/app.tsx\nindex 1111111..2222222 100644\n--- a/src/app.tsx\n+++ b/src/app.tsx\n@@ -1,3 +1,3 @@\n context\n--- removed dashes\n+++ added pluses\n@@ -10 +10,2 @@\n-old\n+new\n+more\n\\ No newline at end of file\n";
        let parsed = parse_file_patch(patch);
        assert!(!parsed.binary);
        assert_eq!(parsed.added, 3);
        assert_eq!(parsed.removed, 2);
        assert!(parsed.hunks.starts_with("@@ -1,3 +1,3 @@\n"));
        assert!(!parsed.hunks.contains("+++ b/src/app.tsx"));
        assert_eq!(parsed.lines, 9);
    }

    #[test]
    fn recognizes_binary_patches() {
        let parsed = parse_file_patch(
            b"diff --git a/logo.png b/logo.png\nindex 1..2 100644\nBinary files a/logo.png and b/logo.png differ\n",
        );
        assert!(parsed.binary);
        let mut diff = empty_diff();
        apply_parsed_patch(&mut diff, parsed);
        assert!(diff.binary);
        assert_eq!(diff.patch, None);
    }

    #[test]
    fn marks_oversized_patches_too_large() {
        let mut patch = String::from("@@ -1 +1,30000 @@\n");
        for index in 0..(MAX_FILE_DIFF_LINES + 10) {
            patch.push_str(&format!("+line {index}\n"));
        }
        let mut diff = empty_diff();
        apply_parsed_patch(&mut diff, parse_file_patch(patch.as_bytes()));
        assert!(diff.too_large);
        assert_eq!(diff.patch, None);
    }

    #[test]
    fn synthesizes_untracked_file_patches() {
        let parsed = synthesize_added_patch(b"one\ntwo");
        assert_eq!(parsed.added, 2);
        assert_eq!(
            parsed.hunks,
            "@@ -0,0 +1,2 @@\n+one\n+two\n\\ No newline at end of file\n"
        );
        assert_eq!(synthesize_added_patch(b"").hunks, "");
        assert!(is_binary(b"PNG\0data"));
        assert_eq!(count_lines(b"a\nb\n"), 2);
        assert_eq!(count_lines(b"a\nb"), 2);
    }

    #[test]
    fn refuses_untracked_files_over_the_size_limit() {
        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("huge.txt");
        std::fs::write(&target, vec![b'a'; MAX_FILE_DIFF_BYTES + 1]).unwrap();
        let mut diff = empty_diff();
        fill_untracked_diff(&target, &mut diff).unwrap();
        assert!(diff.too_large);
        assert_eq!(diff.patch, None);
    }

    #[test]
    fn plans_recoverable_discards() {
        assert_eq!(
            plan_discard(ChangeStatus::Untracked, '?', true),
            DiscardPlan::TrashOnly
        );
        assert_eq!(
            plan_discard(ChangeStatus::Added, 'A', true),
            DiscardPlan::TrashAndUnstage
        );
        assert_eq!(
            plan_discard(ChangeStatus::Modified, ' ', false),
            DiscardPlan::TrashAndUnstage
        );
        assert_eq!(
            plan_discard(ChangeStatus::Modified, ' ', true),
            DiscardPlan::TrashAndRestore
        );
        assert_eq!(
            plan_discard(ChangeStatus::Deleted, ' ', true),
            DiscardPlan::TrashAndRestore
        );
        assert!(matches!(
            plan_discard(ChangeStatus::Conflicted, 'U', true),
            DiscardPlan::Refuse(_)
        ));
    }

    #[test]
    fn normalizes_prefixes_and_windows_paths() {
        assert_eq!(normalize_prefix(""), "");
        assert_eq!(normalize_prefix("packages/app/\n"), "packages/app/");
        assert_eq!(
            simplify_path(Path::new(r"\\?\D:\Work\repo")),
            PathBuf::from(r"D:\Work\repo")
        );
        assert_eq!(
            simplify_path(Path::new(r"\\?\UNC\server\share")),
            PathBuf::from(r"\\server\share")
        );
    }

    #[test]
    fn flags_extensions_windows_would_execute() {
        assert!(is_shell_executable(Path::new("scripts/build.BAT")));
        assert!(is_shell_executable(Path::new("tool.js")));
        assert!(!is_shell_executable(Path::new("src/app.tsx")));
        assert!(!is_shell_executable(Path::new("README")));
    }

    #[tokio::test]
    async fn reads_bounded_output() {
        let data = [b'x'; 100];
        let (buffer, truncated) = read_limited(&data[..], 10, false).await;
        assert_eq!(buffer.len(), 10);
        assert!(truncated);
        let (buffer, truncated) = read_limited(&data[..], 100, false).await;
        assert_eq!(buffer.len(), 100);
        assert!(!truncated);
    }

    #[tokio::test]
    async fn reports_real_git_changes_scoped_to_the_project() {
        if which::which("git").is_err() {
            return;
        }
        let repo = tempfile::tempdir().unwrap();
        let project = repo.path().join("app");
        std::fs::create_dir_all(project.join("src")).unwrap();
        std::fs::write(
            project.join("src/main.rs"),
            "fn main() {}
keep
",
        )
        .unwrap();
        std::fs::write(
            repo.path().join("outside.txt"),
            "outside
",
        )
        .unwrap();
        let git = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .current_dir(repo.path())
                .args([
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                ])
                .args(["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false"])
                .args(args)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        git(&["init", "--quiet"]);
        git(&["add", "."]);
        git(&["commit", "--quiet", "-m", "initial"]);

        std::fs::write(
            project.join("src/main.rs"),
            "fn main() { run(); }
keep
",
        )
        .unwrap();
        std::fs::write(
            project.join("notes.md"),
            "one
two
",
        )
        .unwrap();
        std::fs::write(
            repo.path().join("outside.txt"),
            "changed
",
        )
        .unwrap();

        let report = list_changes(&project).await.unwrap();
        assert_eq!(report.source, ChangesSource::Git);
        let summary: Vec<_> = report
            .files
            .iter()
            .map(|file| (file.path.as_str(), file.status, file.added, file.removed))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("notes.md", ChangeStatus::Untracked, Some(2), Some(0)),
                ("src/main.rs", ChangeStatus::Modified, Some(1), Some(1)),
            ]
        );

        let diff = file_diff(&project, "src/main.rs").await.unwrap();
        assert_eq!((diff.added, diff.removed), (1, 1));
        let patch = diff.patch.unwrap();
        assert!(patch.contains("-fn main() {}"));
        assert!(patch.contains("+fn main() { run(); }"));

        let untracked = file_diff(&project, "notes.md").await.unwrap();
        assert_eq!(untracked.status, Some(ChangeStatus::Untracked));
        assert_eq!(
            untracked.patch.as_deref(),
            Some(
                "@@ -0,0 +1,2 @@
+one
+two
"
            )
        );

        let clean = file_diff(&project, "src/missing.rs").await.unwrap();
        assert_eq!(clean.status, None);
        assert!(clean.message.is_some());
    }

    #[tokio::test]
    async fn reports_non_git_folders_without_failing() {
        let directory = tempfile::tempdir().unwrap();
        let report = list_changes(directory.path()).await.unwrap();
        assert_eq!(report.source, ChangesSource::None);
        assert!(report.files.is_empty());
        assert!(report.message.is_some());
    }

    fn empty_diff() -> FileDiff {
        FileDiff {
            path: "file".into(),
            status: Some(ChangeStatus::Modified),
            binary: false,
            too_large: false,
            patch: None,
            added: 0,
            removed: 0,
            message: None,
        }
    }
}
