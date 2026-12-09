//! View and edit the context files Pi loads for a project.
//!
//! Pi reads `AGENTS.md`/`CLAUDE.md` from `~/.pi/agent`, from parent folders and
//! from the project folder, plus optional `SYSTEM.md`/`APPEND_SYSTEM.md`
//! prompt files. The desktop only ever reads or writes one of the paths this
//! module enumerates; the frontend cannot name an arbitrary file.

use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

use crate::{
    credentials::pi_agent_dir,
    error::{AppError, AppResult},
    models::{ContextFile, ProjectRecord},
};

pub const MAX_CONTEXT_FILE_BYTES: u64 = 1024 * 1024;
const MAX_PARENT_LEVELS: usize = 12;
const CONTEXT_NAMES: [&str; 2] = ["AGENTS.md", "CLAUDE.md"];

pub fn list(project: &ProjectRecord) -> Vec<ContextFile> {
    candidates(&project.path, &pi_agent_dir())
}

fn candidates(project_path: &Path, agent_dir: &Path) -> Vec<ContextFile> {
    let mut files = Vec::new();

    let project_context = existing_context_files(project_path);
    if project_context.is_empty() {
        files.push(context_file(
            project_path.join("AGENTS.md"),
            "AGENTS.md",
            "project",
        ));
    } else {
        for path in project_context {
            let label = file_label(&path);
            files.push(context_file(path, &label, "project"));
        }
    }
    for name in ["SYSTEM.md", "APPEND_SYSTEM.md"] {
        let path = project_path.join(".pi").join(name);
        if path.is_file() {
            files.push(context_file(path, &format!(".pi/{name}"), "project"));
        }
    }

    let mut parent = project_path.parent();
    let mut levels = 0;
    while let Some(directory) = parent {
        if levels >= MAX_PARENT_LEVELS {
            break;
        }
        for path in existing_context_files(directory) {
            let label = path.display().to_string();
            files.push(context_file(path, &label, "parent"));
        }
        parent = directory.parent();
        levels += 1;
    }

    files.push(context_file(
        agent_dir.join("AGENTS.md"),
        "~/.pi/agent/AGENTS.md",
        "global",
    ));
    for name in ["SYSTEM.md", "APPEND_SYSTEM.md"] {
        let path = agent_dir.join(name);
        if path.is_file() {
            files.push(context_file(path, &format!("~/.pi/agent/{name}"), "global"));
        }
    }
    files
}

fn existing_context_files(directory: &Path) -> Vec<PathBuf> {
    CONTEXT_NAMES
        .iter()
        .map(|name| directory.join(name))
        .filter(|path| path.is_file())
        .collect()
}

fn file_label(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn context_file(path: PathBuf, label: &str, scope: &str) -> ContextFile {
    ContextFile {
        exists: path.is_file(),
        path,
        label: label.to_owned(),
        scope: scope.to_owned(),
    }
}

fn resolve(project: &ProjectRecord, requested: &Path) -> AppResult<PathBuf> {
    resolve_in(&list(project), requested)
}

fn resolve_in(files: &[ContextFile], requested: &Path) -> AppResult<PathBuf> {
    files
        .iter()
        .find(|file| same_path(&file.path, requested))
        .map(|file| file.path.clone())
        .ok_or_else(|| AppError::Message("That file is not one of Pi's context files".into()))
}

pub fn read(project: &ProjectRecord, requested: &Path) -> AppResult<String> {
    read_path(&resolve(project, requested)?)
}

fn read_path(path: &Path) -> AppResult<String> {
    if !path.exists() {
        return Ok(String::new());
    }
    let file = fs::File::open(path)?;
    if file.metadata()?.len() > MAX_CONTEXT_FILE_BYTES {
        return Err(AppError::Message(
            "This context file is larger than 1 MB; edit it in your editor".into(),
        ));
    }
    let mut text = String::new();
    file.take(MAX_CONTEXT_FILE_BYTES)
        .read_to_string(&mut text)
        .map_err(|_| AppError::Message("This context file is not valid UTF-8 text".into()))?;
    Ok(text)
}

pub fn write(project: &ProjectRecord, requested: &Path, content: &str) -> AppResult<()> {
    write_path(&resolve(project, requested)?, content)
}

fn write_path(path: &Path, content: &str) -> AppResult<()> {
    if content.len() as u64 > MAX_CONTEXT_FILE_BYTES {
        return Err(AppError::Message(
            "Context files are limited to 1 MB".into(),
        ));
    }
    let parent = path
        .parent()
        .ok_or_else(|| AppError::Message("Invalid context file path".into()))?;
    fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    std::io::Write::write_all(temp.as_file_mut(), content.as_bytes())?;
    temp.as_file_mut().sync_all()?;
    temp.persist(path)
        .map_err(|error| AppError::Io(error.error))?;
    Ok(())
}

fn same_path(left: &Path, right: &Path) -> bool {
    let normalize = |path: &Path| {
        let raw = path.to_string_lossy().replace('/', "\\");
        raw.strip_prefix(r"\\?\")
            .map(str::to_owned)
            .unwrap_or(raw)
            .to_lowercase()
    };
    normalize(left) == normalize(right)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_project_and_global_agents_files_and_lists_existing_extras() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("work").join("app");
        let agent = root.path().join("agent");
        fs::create_dir_all(project.join(".pi")).unwrap();
        fs::create_dir_all(&agent).unwrap();
        fs::write(root.path().join("work").join("CLAUDE.md"), "parent").unwrap();
        fs::write(project.join(".pi").join("SYSTEM.md"), "system").unwrap();

        let files = candidates(&project, &agent);
        let labels = files
            .iter()
            .map(|file| (file.scope.as_str(), file.exists))
            .collect::<Vec<_>>();
        assert_eq!(files[0].label, "AGENTS.md");
        assert!(!files[0].exists);
        assert_eq!(files[1].label, ".pi/SYSTEM.md");
        assert!(labels.contains(&("parent", true)));
        assert_eq!(files.last().unwrap().label, "~/.pi/agent/AGENTS.md");
    }

    #[test]
    fn lists_existing_claude_md_instead_of_offering_agents_md() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("CLAUDE.md"), "rules").unwrap();
        let files = candidates(root.path(), &root.path().join("agent"));
        assert_eq!(files[0].label, "CLAUDE.md");
        assert!(files[0].exists);
    }

    #[test]
    fn only_enumerated_files_can_be_resolved_and_writes_are_atomic() {
        let root = tempfile::tempdir().unwrap();
        let files = candidates(root.path(), &root.path().join("agent"));
        assert!(resolve_in(&files, &root.path().join("secrets.txt")).is_err());
        let target = resolve_in(&files, &root.path().join("agents.md")).unwrap();

        write_path(&target, "# Rules\n").unwrap();
        assert_eq!(read_path(&target).unwrap(), "# Rules\n");
        assert!(write_path(&target, &"x".repeat(MAX_CONTEXT_FILE_BYTES as usize + 1)).is_err());
        assert_eq!(read_path(&root.path().join("missing.md")).unwrap(), "");
    }
}
