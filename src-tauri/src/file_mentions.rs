//! Fuzzy `@`-mention completion over a project's files.
//!
//! The walk is bounded (entry count and depth), skips dependency/build trees
//! and hidden folders, and is cached for one project for a short time so a
//! user typing after `@` does not rescan the disk on every keystroke. The cache
//! is checked lazily; there is no background refresh.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};

use parking_lot::Mutex;

use crate::models::FileMention;

const MAX_WALK_ENTRIES: usize = 20_000;
const MAX_WALK_DEPTH: usize = 16;
const MAX_RESULTS: usize = 50;
const MAX_QUERY_CHARS: usize = 200;
const CACHE_TTL: Duration = Duration::from_secs(20);
const SKIPPED_DIRECTORIES: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "coverage",
    "vendor",
    "__pycache__",
    "venv",
    "bin",
    "obj",
];

#[derive(Debug, Clone, PartialEq, Eq)]
struct Entry {
    path: String,
    lower: String,
    basename_start: usize,
    is_dir: bool,
}

impl Entry {
    fn new(path: String, is_dir: bool) -> Self {
        let lower = path.to_lowercase();
        // Index into `lower`, whose byte length can differ from `path`.
        let basename_start = lower.rfind('/').map_or(0, |index| index + 1);
        Self {
            path,
            lower,
            basename_start,
            is_dir,
        }
    }
}

struct CachedWalk {
    root: PathBuf,
    built: Instant,
    entries: Arc<Vec<Entry>>,
}

static CACHE: OnceLock<Mutex<Option<CachedWalk>>> = OnceLock::new();

pub fn search(root: &Path, query: &str, limit: usize) -> Vec<FileMention> {
    let query = query.trim().replace('\\', "/");
    if query.chars().count() > MAX_QUERY_CHARS {
        return Vec::new();
    }
    let entries = cached_entries(root);
    rank(&entries, &query, limit.clamp(1, MAX_RESULTS))
}

fn cached_entries(root: &Path) -> Arc<Vec<Entry>> {
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    if let Some(cached) = cache.lock().as_ref()
        && cached.root == root
        && cached.built.elapsed() < CACHE_TTL
    {
        return cached.entries.clone();
    }
    let entries = Arc::new(walk(root));
    *cache.lock() = Some(CachedWalk {
        root: root.to_path_buf(),
        built: Instant::now(),
        entries: entries.clone(),
    });
    entries
}

fn walk(root: &Path) -> Vec<Entry> {
    let mut entries = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new(), 0usize)];
    while let Some((directory, prefix, depth)) = stack.pop() {
        let Ok(items) = fs::read_dir(&directory) else {
            continue;
        };
        let mut children = Vec::new();
        for item in items.flatten() {
            if entries.len() >= MAX_WALK_ENTRIES {
                return entries;
            }
            let name = item.file_name().to_string_lossy().into_owned();
            let Ok(file_type) = item.file_type() else {
                continue;
            };
            // Symlinks and junctions are listed but never followed.
            let is_dir = file_type.is_dir();
            if is_dir && skip_directory(&name) {
                continue;
            }
            let path = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            entries.push(Entry::new(path.clone(), is_dir));
            if is_dir && depth + 1 < MAX_WALK_DEPTH {
                children.push((item.path(), path, depth + 1));
            }
        }
        // Reverse so the stack visits children in directory order.
        stack.extend(children.into_iter().rev());
    }
    entries
}

fn skip_directory(name: &str) -> bool {
    (name.starts_with('.') && name != ".github")
        || SKIPPED_DIRECTORIES
            .iter()
            .any(|skipped| name.eq_ignore_ascii_case(skipped))
}

fn rank(entries: &[Entry], query: &str, limit: usize) -> Vec<FileMention> {
    let needle = query.to_lowercase();
    let mut scored = entries
        .iter()
        .filter_map(|entry| fuzzy_score(entry, &needle).map(|score| (score, entry)))
        .collect::<Vec<_>>();
    scored.sort_by(|left, right| {
        right
            .0
            .cmp(&left.0)
            .then_with(|| left.1.path.len().cmp(&right.1.path.len()))
            .then_with(|| left.1.path.cmp(&right.1.path))
    });
    scored
        .into_iter()
        .take(limit)
        .map(|(_, entry)| FileMention {
            path: entry.path.clone(),
            is_dir: entry.is_dir,
        })
        .collect()
}

/// Subsequence match with bonuses for consecutive characters, word starts and
/// matches inside the file name. Returns `None` when `needle` is not a
/// subsequence of the path.
fn fuzzy_score(entry: &Entry, needle: &str) -> Option<i64> {
    if needle.is_empty() {
        // Without a query, prefer shallow, short paths.
        let depth = entry.path.matches('/').count() as i64;
        return Some(-(depth * 100) - entry.path.len() as i64);
    }
    let haystack = entry.lower.as_bytes();
    let mut score = 0i64;
    let mut position = 0usize;
    let mut previous_match: Option<usize> = None;
    for &wanted in needle.as_bytes() {
        let found = haystack[position..]
            .iter()
            .position(|&candidate| candidate == wanted)?;
        let index = position + found;
        score += 16;
        if previous_match.is_some_and(|previous| previous + 1 == index) {
            score += 24;
        } else if let Some(previous) = previous_match {
            score -= ((index - previous) as i64).min(24);
        }
        if index == 0 || matches!(haystack[index - 1], b'/' | b'_' | b'-' | b'.' | b' ') {
            score += 28;
        }
        if index >= entry.basename_start {
            score += 12;
        }
        previous_match = Some(index);
        position = index + 1;
    }
    if entry.lower[entry.basename_start..].starts_with(needle) {
        score += 64;
    }
    score -= (entry.path.len() as i64) / 8;
    Some(score)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(path: &str) -> Entry {
        Entry::new(path.into(), false)
    }

    #[test]
    fn tolerates_non_ascii_paths() {
        let entries = vec![entry("Straße/İstanbul.md")];
        assert_eq!(rank(&entries, "stan", 5).len(), 1);
    }

    #[test]
    fn ranks_basename_prefixes_above_scattered_matches() {
        let entries = vec![
            entry("src/components/composer.tsx"),
            entry("src/components/command-palette.tsx"),
            entry("docs/compose/overview.md"),
            entry("src/stores/app-store.ts"),
        ];
        let results = rank(&entries, "composer", 10);
        assert_eq!(results[0].path, "src/components/composer.tsx");
        assert!(
            results
                .iter()
                .all(|result| result.path != "src/stores/app-store.ts")
        );

        let results = rank(&entries, "cmpal", 10);
        assert_eq!(results[0].path, "src/components/command-palette.tsx");
    }

    #[test]
    fn empty_query_prefers_shallow_paths_and_respects_limit() {
        let entries = vec![entry("a/b/c.txt"), entry("README.md"), entry("src/x.ts")];
        let results = rank(&entries, "", 2);
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].path, "README.md");
    }

    #[test]
    fn walk_skips_dependency_and_hidden_directories() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        fs::create_dir_all(root.join("src/lib")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(root.join(".git/objects")).unwrap();
        fs::create_dir_all(root.join(".github/workflows")).unwrap();
        fs::write(root.join("src/lib/main.rs"), "").unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "").unwrap();
        fs::write(root.join(".github/workflows/ci.yml"), "").unwrap();
        fs::write(root.join(".env.example"), "").unwrap();

        let paths = walk(root)
            .into_iter()
            .map(|entry| entry.path)
            .collect::<Vec<_>>();
        assert!(paths.contains(&"src/lib/main.rs".to_owned()));
        assert!(paths.contains(&".github/workflows/ci.yml".to_owned()));
        assert!(paths.contains(&".env.example".to_owned()));
        assert!(!paths.iter().any(|path| path.starts_with("node_modules")));
        assert!(!paths.iter().any(|path| path.starts_with(".git/")));
    }

    #[test]
    fn rejects_overlong_queries() {
        let directory = tempfile::tempdir().unwrap();
        assert!(search(directory.path(), &"a".repeat(201), 10).is_empty());
    }
}
