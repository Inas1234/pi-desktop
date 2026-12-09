//! Full-text search across a project's Pi sessions.
//!
//! Nothing is indexed or cached: each call streams a bounded window of session
//! files (newest first) and returns a page of hits plus a cursor into the file
//! list. Memory stays proportional to one JSONL record at a time.

use std::{
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    time::SystemTime,
};

use serde_json::Value;

use crate::{
    error::{AppError, AppResult},
    models::{ProjectRecord, SessionSearchHit, SessionSearchPage},
    sessions::{extract_text, project_session_dir, read_summary},
};

const MAX_QUERY_CHARS: usize = 200;
const MAX_FILES_PER_PAGE: usize = 60;
const MAX_HITS_PER_PAGE: usize = 50;
const MAX_LINE_BYTES: usize = 32 * 1024 * 1024;
const MAX_COUNTED_MATCHES: usize = 999;
const SNIPPET_CONTEXT_CHARS: usize = 48;

pub fn search_sessions(
    project: &ProjectRecord,
    query: &str,
    cursor: usize,
    limit: usize,
) -> AppResult<SessionSearchPage> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(SessionSearchPage {
            hits: Vec::new(),
            next_cursor: None,
        });
    }
    if needle.chars().count() > MAX_QUERY_CHARS {
        return Err(AppError::Message("Search text is too long".into()));
    }
    let directory = project_session_dir(project);
    if !directory.exists() {
        return Ok(SessionSearchPage {
            hits: Vec::new(),
            next_cursor: None,
        });
    }
    let files = session_files_newest_first(&directory)?;
    search_files(
        &files,
        &needle,
        cursor,
        limit,
        project.active_session.as_deref(),
    )
}

fn session_files_newest_first(directory: &Path) -> AppResult<Vec<PathBuf>> {
    let mut files = Vec::new();
    for item in fs::read_dir(directory)? {
        let Ok(item) = item else { continue };
        let path = item.path();
        if path.extension().and_then(|value| value.to_str()) != Some("jsonl") {
            continue;
        }
        let modified = item
            .metadata()
            .and_then(|metadata| metadata.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        files.push((modified, path));
    }
    files.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));
    Ok(files.into_iter().map(|(_, path)| path).collect())
}

fn search_files(
    files: &[PathBuf],
    needle: &str,
    cursor: usize,
    limit: usize,
    active_session: Option<&Path>,
) -> AppResult<SessionSearchPage> {
    let limit = limit.clamp(1, MAX_HITS_PER_PAGE);
    let mut hits = Vec::new();
    let mut index = cursor.min(files.len());
    let scan_end = (index + MAX_FILES_PER_PAGE).min(files.len());
    while index < scan_end && hits.len() < limit {
        let path = &files[index];
        index += 1;
        let Ok(Some(found)) = search_file(path, needle) else {
            continue;
        };
        let Ok(summary) = read_summary(path, active_session) else {
            continue;
        };
        hits.push(SessionSearchHit {
            id: summary.id,
            path: summary.path,
            name: summary.name,
            preview: summary.preview,
            snippet: found.snippet,
            match_count: found.count,
            updated_at: summary.updated_at,
        });
    }
    Ok(SessionSearchPage {
        hits,
        next_cursor: (index < files.len()).then_some(index),
    })
}

#[derive(Debug, PartialEq, Eq)]
struct FileMatch {
    snippet: String,
    count: usize,
}

fn search_file(path: &Path, needle: &str) -> AppResult<Option<FileMatch>> {
    let mut reader = BufReader::new(File::open(path)?);
    let mut buffer = Vec::new();
    let mut snippet = None;
    let mut count = 0usize;
    loop {
        buffer.clear();
        let mut limited = Read::take(&mut reader, (MAX_LINE_BYTES + 1) as u64);
        let length = limited.read_until(b'\n', &mut buffer)?;
        if length == 0 {
            break;
        }
        if length > MAX_LINE_BYTES {
            // Skip the remainder of an oversized record instead of buffering it.
            let mut sink = Vec::new();
            loop {
                sink.clear();
                let mut limited = Read::take(&mut reader, 1024 * 1024);
                let read = limited.read_until(b'\n', &mut sink)?;
                if read == 0 || sink.ends_with(b"\n") {
                    break;
                }
            }
            continue;
        }
        let Ok(value) = serde_json::from_slice::<Value>(&buffer) else {
            continue;
        };
        for text in searchable_text(&value) {
            let haystack = text.to_lowercase();
            let mut start = 0;
            while let Some(offset) = haystack[start..].find(needle) {
                let position = start + offset;
                if snippet.is_none() {
                    snippet = Some(make_snippet(&haystack, &text, position, needle.len()));
                }
                count += 1;
                if count >= MAX_COUNTED_MATCHES {
                    break;
                }
                start = position + needle.len().max(1);
            }
            if count >= MAX_COUNTED_MATCHES {
                break;
            }
        }
        if count >= MAX_COUNTED_MATCHES {
            break;
        }
    }
    Ok(snippet.map(|snippet| FileMatch { snippet, count }))
}

fn searchable_text(value: &Value) -> Vec<String> {
    match value.get("type").and_then(Value::as_str) {
        Some("session_info") => value
            .get("name")
            .and_then(Value::as_str)
            .map(|name| vec![name.to_owned()])
            .unwrap_or_default(),
        Some("message") => {
            let Some(message) = value.get("message") else {
                return Vec::new();
            };
            match message.get("role").and_then(Value::as_str) {
                Some("user" | "assistant") => message
                    .get("content")
                    .and_then(extract_text)
                    .filter(|text| !text.is_empty())
                    .map(|text| vec![text])
                    .unwrap_or_default(),
                _ => Vec::new(),
            }
        }
        _ => Vec::new(),
    }
}

/// Builds a short single-line excerpt around a match. `lowered` is the
/// lowercase copy that `position` indexes into; the excerpt is taken from the
/// original text when lowercasing preserved byte offsets.
fn make_snippet(lowered: &str, original: &str, position: usize, length: usize) -> String {
    let source = if lowered.len() == original.len()
        && original.is_char_boundary(position)
        && original.is_char_boundary(position + length)
    {
        original
    } else {
        lowered
    };
    let before = source[..position]
        .chars()
        .rev()
        .take(SNIPPET_CONTEXT_CHARS)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<String>();
    let matched = &source[position..position + length];
    let after = source[position + length..]
        .chars()
        .take(SNIPPET_CONTEXT_CHARS)
        .collect::<String>();
    let leading = if before.chars().count() == SNIPPET_CONTEXT_CHARS && position > before.len() {
        "…"
    } else {
        ""
    };
    let trailing = if source.len() > position + length + after.len() {
        "…"
    } else {
        ""
    };
    format!("{leading}{before}{matched}{after}{trailing}")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;

    fn write_session(directory: &Path, name: &str, lines: &[&str]) -> PathBuf {
        let path = directory.join(name);
        let mut file = File::create(&path).unwrap();
        for line in lines {
            writeln!(file, "{line}").unwrap();
        }
        path
    }

    #[test]
    fn finds_matches_in_names_and_message_text_but_not_tool_output() {
        let directory = tempfile::tempdir().unwrap();
        let path = write_session(
            directory.path(),
            "a.jsonl",
            &[
                r#"{"type":"session","id":"s1"}"#,
                r#"{"type":"message","id":"a","parentId":null,"message":{"role":"user","content":"Please fix the Login flow"}}"#,
                r#"{"type":"message","id":"b","parentId":"a","message":{"role":"toolResult","content":[{"type":"text","text":"login login login"}]}}"#,
                r#"{"type":"message","id":"c","parentId":"b","message":{"role":"assistant","content":[{"type":"text","text":"The login bug is fixed."}]}}"#,
                r#"{"type":"session_info","id":"d","parentId":"c","name":"Login work"}"#,
            ],
        );
        let found = search_file(&path, "login").unwrap().unwrap();
        assert_eq!(found.count, 3);
        assert_eq!(found.snippet, "Please fix the Login flow");
        assert!(search_file(&path, "missing").unwrap().is_none());
    }

    #[test]
    fn pages_through_files_with_a_cursor() {
        let directory = tempfile::tempdir().unwrap();
        let mut files = Vec::new();
        for index in 0..5 {
            files.push(write_session(
                directory.path(),
                &format!("{index}.jsonl"),
                &[
                    &format!(r#"{{"type":"session","id":"s{index}"}}"#),
                    r#"{"type":"message","id":"a","parentId":null,"message":{"role":"user","content":"needle here"}}"#,
                ],
            ));
        }
        let first = search_files(&files, "needle", 0, 2, None).unwrap();
        assert_eq!(first.hits.len(), 2);
        assert_eq!(first.hits[0].id, "s0");
        assert_eq!(first.next_cursor, Some(2));
        let rest = search_files(&files, "needle", 2, 10, None).unwrap();
        assert_eq!(rest.hits.len(), 3);
        assert_eq!(rest.next_cursor, None);
    }

    #[test]
    fn snippets_are_bounded_and_single_line() {
        let text = format!("{}\nfound it\n{}", "a".repeat(200), "b".repeat(200));
        let lowered = text.to_lowercase();
        let position = lowered.find("found").unwrap();
        let snippet = make_snippet(&lowered, &text, position, 5);
        assert!(snippet.starts_with('…'));
        assert!(snippet.ends_with('…'));
        assert!(snippet.contains("found it"));
        assert!(!snippet.contains('\n'));
        assert!(snippet.chars().count() < 120);
    }

    #[test]
    fn rejects_long_queries_and_treats_blank_queries_as_empty() {
        let directory = tempfile::tempdir().unwrap();
        let project = ProjectRecord {
            id: "p".into(),
            name: "p".into(),
            path: directory.path().to_path_buf(),
            trusted: false,
            active_session: None,
            created_at: String::new(),
            last_opened_at: String::new(),
        };
        assert!(
            search_sessions(&project, "   ", 0, 10)
                .unwrap()
                .hits
                .is_empty()
        );
        assert!(search_sessions(&project, &"x".repeat(201), 0, 10).is_err());
    }
}
