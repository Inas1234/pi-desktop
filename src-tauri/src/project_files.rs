//! Reading and writing project files for the Files dock tab.
//!
//! Every path comes from the WebView (or from chat text the agent wrote), so it is normalised to
//! a project-relative path and validated with the same rules as the changes panel before any
//! file is touched. Reads and writes are bounded, and a write is refused when the file changed
//! on disk since it was read, so an edit never silently overwrites one Pi made meanwhile.

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::UNIX_EPOCH,
};

use serde::{Deserialize, Serialize};

use crate::{
    attachments,
    changes::{resolve_inside, validate_relative_path},
    error::{AppError, AppResult},
};

/// Largest text file the viewer shows or the editor saves.
pub const MAX_VIEW_BYTES: u64 = 2 * 1024 * 1024;
/// Largest image the viewer shows.
pub const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
/// Prefix of the error a stale write returns; the frontend turns it into a conflict state.
pub const CHANGED_ON_DISK: &str = "FILE_CHANGED_ON_DISK:";
const SNIFF_BYTES: usize = 8 * 1024;
const BOM: &[u8] = b"\xEF\xBB\xBF";

/// Whether the Files tab holds unsaved edits; the WebView reports it when it changes.
static UNSAVED_EDITS: AtomicBool = AtomicBool::new(false);

pub fn set_unsaved_edits(unsaved: bool) {
    UNSAVED_EDITS.store(unsaved, Ordering::Relaxed);
}

#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
pub fn has_unsaved_edits() -> bool {
    UNSAVED_EDITS.load(Ordering::Relaxed)
}

/// What closing the main window does.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// Minimise to tray: the window and its drafts stay alive.
    Hide,
    /// Ask before closing, because unsaved edits would be lost.
    Confirm,
    Close,
}

#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
pub fn close_action(minimize_to_tray: bool, unsaved: bool) -> CloseAction {
    if minimize_to_tray {
        CloseAction::Hide
    } else if unsaved {
        CloseAction::Confirm
    } else {
        CloseAction::Close
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectFileKind {
    Text,
    Image,
    Binary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LineEnding {
    Lf,
    Crlf,
    Mixed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFile {
    pub path: String,
    pub kind: ProjectFileKind,
    pub content: Option<String>,
    pub line_ending: LineEnding,
    pub bom: bool,
    pub bytes: u64,
    pub modified_ms: u64,
    pub too_large: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedProjectFile {
    pub modified_ms: u64,
    pub bytes: u64,
}

/// Turns a path from the WebView or from chat into a validated project-relative `/` path.
/// Accepts `@path`, `file://` URLs, absolute paths inside the project (any slash style and
/// drive-letter case), and drops a trailing `:line[:col]` or `#Lline`.
pub fn to_project_relative(project: &Path, input: &str) -> AppResult<String> {
    let mut value = input.trim().trim_start_matches('@').replace('\\', "/");
    if let Some(rest) = value
        .get(..7)
        .filter(|scheme| scheme.eq_ignore_ascii_case("file://"))
        .map(|_| value[7..].replace("%20", " "))
    {
        value = rest;
        // `file:///D:/x` leaves `/D:/x`.
        if value.as_bytes().get(2) == Some(&b':') && value.starts_with('/') {
            value.remove(0);
        }
    }
    let value = strip_location(&value);
    let value = value.trim_start_matches("./");
    let relative = if is_absolute(value) {
        relative_to_root(project, value).ok_or_else(|| {
            AppError::Message("Only files inside the project can be opened here".into())
        })?
    } else {
        value.to_owned()
    };
    validate_relative_path(&relative)
}

/// Drops `#L12`, `#L12-L20`, `:12` or `:12:7` from the end of a path.
fn strip_location(value: &str) -> &str {
    let mut value = value;
    if let Some(index) = value.rfind("#L") {
        let tail = &value[index + 2..];
        if !tail.is_empty()
            && tail
                .chars()
                .all(|c| c.is_ascii_digit() || c == '-' || c == 'L')
        {
            value = &value[..index];
        }
    }
    for _ in 0..2 {
        if let Some(index) = value.rfind(':') {
            let tail = &value[index + 1..];
            // `D:` is a drive, not a line: require digits and something before the colon
            // other than a single drive letter.
            if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) && index > 1 {
                value = &value[..index];
            }
        }
    }
    value
}

fn is_absolute(value: &str) -> bool {
    let bytes = value.as_bytes();
    value.starts_with('/')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

fn root_forms(project: &Path) -> Vec<String> {
    let mut forms = vec![project.display().to_string()];
    if let Ok(canonical) = fs::canonicalize(project) {
        let text = canonical.display().to_string();
        forms.push(text.trim_start_matches(r"\\?\").to_owned());
    }
    forms
        .into_iter()
        .map(|form| form.replace('\\', "/").trim_end_matches('/').to_owned())
        .collect()
}

fn relative_to_root(project: &Path, value: &str) -> Option<String> {
    for root in root_forms(project) {
        let prefix = format!("{root}/");
        let matches = if cfg!(windows) {
            value.len() > prefix.len()
                && value.is_char_boundary(prefix.len())
                && value[..prefix.len()].eq_ignore_ascii_case(&prefix)
        } else {
            value.starts_with(&prefix)
        };
        if matches {
            return Some(value[prefix.len()..].to_owned());
        }
    }
    None
}

fn is_git_metadata(segment: &str) -> bool {
    segment.eq_ignore_ascii_case(".git")
}

/// Refuses paths that reach git metadata by another spelling. Windows drops a trailing `.` or
/// space from a name (`.git./config`), a nested repository has its own `.git`, and an 8.3 short
/// name or a link can lead there too, so the resolved path is checked as well as the input.
fn refuse_git_metadata(project: &Path, relative: &str, path: &Path) -> AppResult<()> {
    let refused =
        || AppError::Message("Invalid file path: git metadata cannot be opened here".into());
    for segment in relative.split('/') {
        if is_git_metadata(segment) {
            return Err(refused());
        }
        if segment.ends_with('.') || segment.ends_with(' ') {
            return Err(AppError::Message(format!(
                "{relative} was not found in this project"
            )));
        }
    }
    let (Ok(root), Ok(resolved)) = (fs::canonicalize(project), fs::canonicalize(path)) else {
        return Ok(());
    };
    let inside = resolved
        .strip_prefix(&root)
        .map_err(|_| AppError::Message("This file resolves outside the project folder".into()))?;
    if inside
        .components()
        .any(|part| is_git_metadata(&part.as_os_str().to_string_lossy()))
    {
        return Err(refused());
    }
    Ok(())
}

fn resolve(project: &Path, input: &str) -> AppResult<(String, PathBuf, fs::Metadata)> {
    let relative = to_project_relative(project, input)?;
    let path = resolve_inside(project, &relative)?;
    let metadata = fs::metadata(&path)
        .map_err(|_| AppError::Message(format!("{relative} was not found in this project")))?;
    if !metadata.is_file() {
        return Err(AppError::Message(format!("{relative} is not a file")));
    }
    refuse_git_metadata(project, &relative, &path)?;
    Ok((relative, path, metadata))
}

fn modified_ms(metadata: &fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |duration| {
            duration.as_millis().try_into().unwrap_or(u64::MAX)
        })
}

fn is_binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(SNIFF_BYTES)].contains(&0)
}

pub fn read_file(project: &Path, input: &str) -> AppResult<ProjectFile> {
    let (relative, path, metadata) = resolve(project, input)?;
    let mut file = ProjectFile {
        path: relative,
        kind: ProjectFileKind::Text,
        content: None,
        line_ending: LineEnding::Lf,
        bom: false,
        bytes: metadata.len(),
        modified_ms: modified_ms(&metadata),
        too_large: false,
    };
    let mut head = vec![0_u8; SNIFF_BYTES];
    let read = {
        use std::io::Read;
        let mut handle = fs::File::open(&path)?;
        let mut total = 0;
        loop {
            let count = handle.read(&mut head[total..])?;
            if count == 0 {
                break;
            }
            total += count;
            if total == head.len() {
                break;
            }
        }
        total
    };
    head.truncate(read);
    if attachments::image_extension(&head).is_some() {
        file.kind = ProjectFileKind::Image;
        file.too_large = metadata.len() > MAX_IMAGE_BYTES;
        return Ok(file);
    }
    if is_binary(&head) {
        file.kind = ProjectFileKind::Binary;
        return Ok(file);
    }
    if metadata.len() > MAX_VIEW_BYTES {
        file.too_large = true;
        return Ok(file);
    }
    let bytes = fs::read(&path)?;
    let (bom, body) = match bytes.strip_prefix(BOM) {
        Some(rest) => (true, rest),
        None => (false, bytes.as_slice()),
    };
    let Ok(text) = std::str::from_utf8(body) else {
        file.kind = ProjectFileKind::Binary;
        return Ok(file);
    };
    file.bom = bom;
    let crlf = text.matches("\r\n").count();
    if crlf > 0 {
        // A textarea turns every line break into LF, so a file that mixes CRLF and LF cannot be
        // saved without rewriting lines the user never touched: it is shown, not edited.
        let lf = text.matches('\n').count();
        file.line_ending = if crlf == lf {
            LineEnding::Crlf
        } else {
            LineEnding::Mixed
        };
        file.content = Some(text.replace("\r\n", "\n"));
    } else {
        file.content = Some(text.to_owned());
    }
    Ok(file)
}

pub fn read_image(project: &Path, input: &str) -> AppResult<Vec<u8>> {
    let (relative, path, metadata) = resolve(project, input)?;
    if metadata.len() > MAX_IMAGE_BYTES {
        return Err(AppError::Message(format!(
            "{relative} is larger than 20 MB and cannot be shown"
        )));
    }
    let bytes = fs::read(&path)?;
    if attachments::image_extension(&bytes).is_none() {
        return Err(AppError::Message(format!("{relative} is not an image")));
    }
    Ok(bytes)
}

pub fn write_file(
    project: &Path,
    input: &str,
    content: &str,
    expected_modified_ms: u64,
) -> AppResult<SavedProjectFile> {
    if content.len() as u64 > MAX_VIEW_BYTES {
        return Err(AppError::Message(
            "Files larger than 2 MB cannot be saved from the editor".into(),
        ));
    }
    let current = read_file(project, input)?;
    if current.kind != ProjectFileKind::Text || current.too_large {
        return Err(AppError::Message(format!(
            "{} is not a text file the editor can save",
            current.path
        )));
    }
    if current.line_ending == LineEnding::Mixed {
        return Err(AppError::Message(format!(
            "{} has mixed line endings; edit it in another editor so they are kept",
            current.path
        )));
    }
    if current.modified_ms != expected_modified_ms {
        return Err(AppError::Message(format!(
            "{CHANGED_ON_DISK} {} changed on disk since it was opened",
            current.path
        )));
    }
    let (_, path, _) = resolve(project, input)?;
    let mut bytes = Vec::with_capacity(content.len() + BOM.len());
    if current.bom {
        bytes.extend_from_slice(BOM);
    }
    match current.line_ending {
        LineEnding::Crlf => bytes.extend_from_slice(content.replace('\n', "\r\n").as_bytes()),
        LineEnding::Lf | LineEnding::Mixed => bytes.extend_from_slice(content.as_bytes()),
    }
    let directory = path
        .parent()
        .ok_or_else(|| AppError::Message("Invalid file path".into()))?;
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let temporary = directory.join(format!(".{name}.pi-tmp-{}", uuid::Uuid::new_v4().simple()));
    let written = (|| -> std::io::Result<()> {
        let mut handle = fs::File::create(&temporary)?;
        handle.write_all(&bytes)?;
        handle.sync_all()?;
        drop(handle);
        fs::rename(&temporary, &path)
    })();
    if let Err(error) = written {
        let _ = fs::remove_file(&temporary);
        return Err(AppError::Message(format!(
            "Unable to save {}: {error}",
            current.path
        )));
    }
    let metadata = fs::metadata(&path)?;
    Ok(SavedProjectFile {
        modified_ms: modified_ms(&metadata),
        bytes: metadata.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> tempfile::TempDir {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir_all(directory.path().join("src")).unwrap();
        fs::write(directory.path().join("src/a.ts"), "let a = 1;\n").unwrap();
        directory
    }

    #[test]
    fn normalizes_absolute_paths_inside_project() {
        let directory = project();
        let root = directory.path();
        let absolute = format!("{}\\src\\a.ts:12", root.display());
        assert_eq!(to_project_relative(root, &absolute).unwrap(), "src/a.ts");
        assert_eq!(
            to_project_relative(root, "src/a.ts:3:7").unwrap(),
            "src/a.ts"
        );
        assert_eq!(to_project_relative(root, "@src/a.ts").unwrap(), "src/a.ts");
        assert_eq!(
            to_project_relative(root, "./src/a.ts#L4").unwrap(),
            "src/a.ts"
        );
        let url = format!(
            "file:///{}/src/a.ts#L3",
            root.display().to_string().replace('\\', "/")
        );
        assert_eq!(to_project_relative(root, &url).unwrap(), "src/a.ts");
        #[cfg(windows)]
        {
            let text = root.display().to_string();
            let flipped = format!(
                "{}{}\\src\\a.ts",
                text[..1].to_ascii_lowercase(),
                &text[1..]
            );
            assert_eq!(to_project_relative(root, &flipped).unwrap(), "src/a.ts");
        }
        let elsewhere = tempfile::tempdir().unwrap();
        let outside = format!("{}\\x.ts", elsewhere.path().display());
        assert!(to_project_relative(root, &outside).is_err());
        assert!(to_project_relative(root, "../x.ts").is_err());
        assert!(to_project_relative(root, ".git/config").is_err());
        assert!(to_project_relative(root, "").is_err());
    }

    #[test]
    fn reads_text_with_crlf_and_bom() {
        let directory = project();
        fs::write(directory.path().join("w.txt"), b"\xEF\xBB\xBFa\r\nb\r\n").unwrap();
        let file = read_file(directory.path(), "w.txt").unwrap();
        assert_eq!(file.kind, ProjectFileKind::Text);
        assert_eq!(file.content.as_deref(), Some("a\nb\n"));
        assert_eq!(file.line_ending, LineEnding::Crlf);
        assert!(file.bom);
        assert_eq!(file.path, "w.txt");
        assert!(file.modified_ms > 0);
    }

    #[test]
    fn detects_binary_and_images() {
        let directory = project();
        fs::write(directory.path().join("b.bin"), b"ab\0cd").unwrap();
        fs::write(directory.path().join("i.png"), b"\x89PNG\r\n\x1a\n0000").unwrap();
        fs::write(directory.path().join("s.svg"), "<svg/>").unwrap();
        let binary = read_file(directory.path(), "b.bin").unwrap();
        assert_eq!(binary.kind, ProjectFileKind::Binary);
        assert!(binary.content.is_none());
        let image = read_file(directory.path(), "i.png").unwrap();
        assert_eq!(image.kind, ProjectFileKind::Image);
        assert!(image.content.is_none());
        assert_eq!(
            read_image(directory.path(), "i.png").unwrap(),
            b"\x89PNG\r\n\x1a\n0000"
        );
        assert!(read_image(directory.path(), "s.svg").is_err());
        assert_eq!(
            read_file(directory.path(), "s.svg").unwrap().kind,
            ProjectFileKind::Text
        );
    }

    #[test]
    fn flags_too_large() {
        let directory = project();
        let big = vec![b'a'; MAX_VIEW_BYTES as usize + 1];
        fs::write(directory.path().join("big.txt"), big).unwrap();
        let file = read_file(directory.path(), "big.txt").unwrap();
        assert!(file.too_large);
        assert!(file.content.is_none());
    }

    #[test]
    fn write_round_trips_crlf_and_bom() {
        let directory = project();
        fs::write(directory.path().join("w.txt"), b"\xEF\xBB\xBFa\r\nb\r\n").unwrap();
        let file = read_file(directory.path(), "w.txt").unwrap();
        let saved = write_file(directory.path(), "w.txt", "a\nc\n", file.modified_ms).unwrap();
        assert_eq!(
            fs::read(directory.path().join("w.txt")).unwrap(),
            b"\xEF\xBB\xBFa\r\nc\r\n"
        );
        assert_eq!(saved.bytes, 9);
        let leftovers = fs::read_dir(directory.path())
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().contains("pi-tmp"))
            .count();
        assert_eq!(leftovers, 0);
    }

    #[test]
    fn write_refuses_stale_mtime() {
        let directory = project();
        let file = read_file(directory.path(), "src/a.ts").unwrap();
        let error = write_file(directory.path(), "src/a.ts", "x", file.modified_ms - 1)
            .unwrap_err()
            .to_string();
        assert!(error.starts_with(CHANGED_ON_DISK), "{error}");
        assert_eq!(
            fs::read_to_string(directory.path().join("src/a.ts")).unwrap(),
            "let a = 1;\n"
        );
    }

    #[test]
    fn write_refuses_missing_and_oversized() {
        let directory = project();
        assert!(write_file(directory.path(), "nope.ts", "x", 0).is_err());
        let file = read_file(directory.path(), "src/a.ts").unwrap();
        let big = "a".repeat(MAX_VIEW_BYTES as usize + 1);
        assert!(write_file(directory.path(), "src/a.ts", &big, file.modified_ms).is_err());
    }

    #[test]
    fn closing_with_unsaved_edits_asks_first_unless_it_only_hides() {
        assert_eq!(close_action(true, true), CloseAction::Hide);
        assert_eq!(close_action(false, true), CloseAction::Confirm);
        assert_eq!(close_action(false, false), CloseAction::Close);
        set_unsaved_edits(true);
        assert!(has_unsaved_edits());
        set_unsaved_edits(false);
        assert!(!has_unsaved_edits());
    }

    #[test]
    fn multibyte_paths_do_not_panic() {
        let directory = project();
        fs::create_dir_all(directory.path().join("über")).unwrap();
        fs::write(directory.path().join("über/ä.ts"), "x").unwrap();
        assert_eq!(
            to_project_relative(directory.path(), "über/ä.ts").unwrap(),
            "über/ä.ts"
        );
        assert!(to_project_relative(directory.path(), "日本語/a.ts").is_ok());
        assert_eq!(
            read_file(directory.path(), "über/ä.ts").unwrap().path,
            "über/ä.ts"
        );
    }

    #[test]
    fn mixed_line_endings_are_view_only() {
        let directory = project();
        fs::write(directory.path().join("m.txt"), b"a\r\nb\nc\r\n").unwrap();
        let file = read_file(directory.path(), "m.txt").unwrap();
        assert_eq!(file.line_ending, LineEnding::Mixed);
        assert_eq!(file.content.as_deref(), Some("a\nb\nc\n"));
        let error = write_file(directory.path(), "m.txt", "x", file.modified_ms)
            .unwrap_err()
            .to_string();
        assert!(error.contains("mixed line endings"), "{error}");
        assert_eq!(
            fs::read(directory.path().join("m.txt")).unwrap(),
            b"a\r\nb\nc\r\n"
        );
    }

    #[test]
    fn refuses_git_metadata_however_it_is_spelled() {
        let directory = project();
        fs::create_dir_all(directory.path().join(".git")).unwrap();
        fs::write(directory.path().join(".git/config"), "[core]").unwrap();
        fs::create_dir_all(directory.path().join("sub/.git")).unwrap();
        fs::write(directory.path().join("sub/.git/config"), "[core]").unwrap();
        for path in [
            ".git/config",
            ".GIT/config",
            ".git./config",
            "sub/.git/config",
            "src./a.ts",
            "src /a.ts",
        ] {
            assert!(read_file(directory.path(), path).is_err(), "{path}");
        }
        #[cfg(windows)]
        {
            // The 8.3 short name resolves to the real `.git` folder.
            if let Ok(short) = short_name(&directory.path().join(".git")) {
                assert!(
                    read_file(directory.path(), &format!("{short}/config")).is_err(),
                    "{short}"
                );
            }
        }
    }

    #[cfg(windows)]
    fn short_name(path: &Path) -> Result<String, ()> {
        let output = std::process::Command::new("cmd")
            .args([
                "/C",
                "for %I in (\"",
                &path.display().to_string(),
                "\") do @echo %~snxI",
            ])
            .output()
            .map_err(|_| ())?;
        let name = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if name.is_empty() || name.eq_ignore_ascii_case(".git") {
            Err(())
        } else {
            Ok(name)
        }
    }
}
