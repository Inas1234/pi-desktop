//! Pin and archive marks for Pi-owned sessions.
//!
//! Pi has no notion of pinned or archived sessions, so the desktop keeps these
//! marks in its own non-secret config keyed by project and session file path.
//! Session files themselves are never touched.

use crate::{
    config::ConfigStore,
    error::{AppError, AppResult},
    models::ChatMarks,
};

const MAX_MARKS_PER_KIND: usize = 500;
const MAX_MARK_PATH_CHARS: usize = 4_096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatMark {
    Pinned,
    Archived,
}

impl ChatMark {
    pub fn parse(value: &str) -> AppResult<Self> {
        match value {
            "pinned" => Ok(Self::Pinned),
            "archived" => Ok(Self::Archived),
            _ => Err(AppError::Message("Unknown chat mark".into())),
        }
    }
}

pub fn set_mark(
    config: &ConfigStore,
    project_id: &str,
    session_path: &str,
    mark: ChatMark,
    enabled: bool,
) -> AppResult<ChatMarks> {
    if session_path.is_empty() || session_path.chars().count() > MAX_MARK_PATH_CHARS {
        return Err(AppError::Message("Invalid session path".into()));
    }
    config.mutate(|config| {
        if !config
            .projects
            .iter()
            .any(|project| project.id == project_id)
        {
            return Err(AppError::ProjectNotFound);
        }
        let marks = config.chat_marks.entry(project_id.to_owned()).or_default();
        apply_mark(marks, session_path, mark, enabled);
        let result = marks.clone();
        if marks.pinned.is_empty() && marks.archived.is_empty() {
            config.chat_marks.remove(project_id);
        }
        Ok(result)
    })
}

/// Drops marks that point at a session which is no longer on disk, e.g. after
/// it was moved to the Recycle Bin.
pub fn forget_session(config: &ConfigStore, project_id: &str, session_path: &str) {
    let has_mark = config
        .snapshot()
        .chat_marks
        .get(project_id)
        .is_some_and(|marks| {
            marks
                .pinned
                .iter()
                .any(|path| same_mark(path, session_path))
                || marks
                    .archived
                    .iter()
                    .any(|path| same_mark(path, session_path))
        });
    if !has_mark {
        return;
    }
    let _ = config.mutate(|config| {
        if let Some(marks) = config.chat_marks.get_mut(project_id) {
            marks.pinned.retain(|path| !same_mark(path, session_path));
            marks.archived.retain(|path| !same_mark(path, session_path));
            if marks.pinned.is_empty() && marks.archived.is_empty() {
                config.chat_marks.remove(project_id);
            }
        }
        Ok(())
    });
}

pub fn forget_project(config: &ConfigStore, project_id: &str) {
    if !config.snapshot().chat_marks.contains_key(project_id) {
        return;
    }
    let _ = config.mutate(|config| {
        config.chat_marks.remove(project_id);
        Ok(())
    });
}

fn apply_mark(marks: &mut ChatMarks, session_path: &str, mark: ChatMark, enabled: bool) {
    let (target, other) = match mark {
        ChatMark::Pinned => (&mut marks.pinned, &mut marks.archived),
        ChatMark::Archived => (&mut marks.archived, &mut marks.pinned),
    };
    target.retain(|path| !same_mark(path, session_path));
    if enabled {
        // A chat is either pinned or archived; archiving unpins and vice versa.
        other.retain(|path| !same_mark(path, session_path));
        target.push(session_path.to_owned());
        let overflow = target.len().saturating_sub(MAX_MARKS_PER_KIND);
        if overflow > 0 {
            target.drain(..overflow);
        }
    }
}

fn same_mark(left: &str, right: &str) -> bool {
    let normalize = |value: &str| {
        let value = value.replace('/', "\\");
        let value = value
            .strip_prefix(r"\\?\")
            .map(str::to_owned)
            .unwrap_or(value);
        value.to_lowercase()
    };
    normalize(left) == normalize(right)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{AppConfig, ProjectRecord};

    fn store() -> (tempfile::TempDir, ConfigStore) {
        let directory = tempfile::tempdir().unwrap();
        let store = ConfigStore::for_test(
            directory.path().join("config.json"),
            AppConfig {
                projects: vec![ProjectRecord {
                    id: "project".into(),
                    name: "Project".into(),
                    path: directory.path().to_path_buf(),
                    trusted: false,
                    active_session: None,
                    created_at: String::new(),
                    last_opened_at: String::new(),
                }],
                ..AppConfig::default()
            },
        );
        (directory, store)
    }

    #[test]
    fn pinning_and_archiving_are_mutually_exclusive() {
        let (_directory, store) = store();
        let marks = set_mark(&store, "project", r"C:\s\a.jsonl", ChatMark::Pinned, true).unwrap();
        assert_eq!(marks.pinned, vec![r"C:\s\a.jsonl".to_owned()]);

        let marks = set_mark(&store, "project", "C:/s/A.jsonl", ChatMark::Archived, true).unwrap();
        assert!(marks.pinned.is_empty());
        assert_eq!(marks.archived, vec!["C:/s/A.jsonl".to_owned()]);

        let marks = set_mark(
            &store,
            "project",
            r"\\?\C:\s\a.jsonl",
            ChatMark::Archived,
            false,
        )
        .unwrap();
        assert_eq!(marks, ChatMarks::default());
        assert!(store.snapshot().chat_marks.is_empty());
    }

    #[test]
    fn marks_are_bounded_and_require_a_known_project() {
        let (_directory, store) = store();
        for index in 0..(MAX_MARKS_PER_KIND + 3) {
            set_mark(
                &store,
                "project",
                &format!("s-{index}.jsonl"),
                ChatMark::Pinned,
                true,
            )
            .unwrap();
        }
        let marks = store.snapshot().chat_marks["project"].clone();
        assert_eq!(marks.pinned.len(), MAX_MARKS_PER_KIND);
        assert_eq!(marks.pinned[0], "s-3.jsonl");
        assert!(set_mark(&store, "missing", "a.jsonl", ChatMark::Pinned, true).is_err());
    }

    #[test]
    fn forgetting_a_session_removes_its_marks() {
        let (_directory, store) = store();
        set_mark(&store, "project", "a.jsonl", ChatMark::Pinned, true).unwrap();
        set_mark(&store, "project", "b.jsonl", ChatMark::Archived, true).unwrap();
        forget_session(&store, "project", "A.JSONL");
        let marks = store.snapshot().chat_marks["project"].clone();
        assert!(marks.pinned.is_empty());
        assert_eq!(marks.archived, vec!["b.jsonl".to_owned()]);
        forget_project(&store, "project");
        assert!(store.snapshot().chat_marks.is_empty());
    }
}
