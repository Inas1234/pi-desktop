//! Session forking, renaming and attention reporting for desktop
//! quality-of-life features. Everything here goes through Pi's own RPC
//! (`fork`, `clone`, `get_fork_messages`, `set_session_name`) or Pi's session
//! file format; no parallel conversation store is introduced.

use super::*;
use crate::models::{ForkOutcome, ForkRequest};

const MAX_SESSION_NAME_CHARS: usize = 200;

/// Called when a run needs the user's attention: it finished, or an extension
/// is waiting for input. The desktop shell decides whether to show a toast.
pub type AttentionHook = Arc<dyn Fn(Attention) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttentionKind {
    Finished,
    NeedsInput,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attention {
    pub project_id: String,
    pub kind: AttentionKind,
    pub detail: Option<String>,
}

pub(super) fn attention_for(value: &Value) -> Option<(AttentionKind, Option<String>)> {
    match value.get("type").and_then(Value::as_str)? {
        // Pi 1.1+ marks a run the user stopped; that needs no "finished" notice.
        "agent_settled" if value.get("aborted").and_then(Value::as_bool) == Some(true) => None,
        "agent_settled" => Some((AttentionKind::Finished, None)),
        "extension_ui_request"
            if matches!(
                value.get("method").and_then(Value::as_str),
                Some("select" | "confirm" | "input" | "editor")
            ) =>
        {
            let detail = value
                .get("title")
                .or_else(|| value.get("message"))
                .and_then(Value::as_str)
                .map(|text| text.chars().take(160).collect::<String>());
            Some((AttentionKind::NeedsInput, detail))
        }
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ForkCandidate {
    pub entry_id: String,
    pub text: String,
}

pub(super) fn fork_candidates(response: &Value) -> Vec<ForkCandidate> {
    response
        .pointer("/data/messages")
        .and_then(Value::as_array)
        .map(|messages| {
            messages
                .iter()
                .filter_map(|message| {
                    Some(ForkCandidate {
                        entry_id: message.get("entryId")?.as_str()?.to_owned(),
                        text: message
                            .get("text")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Compares prompts as the transcript shows them: whitespace-insensitive, and without the
/// attachment text that projection strips before the frontend sees a message.
fn same_text(left: &str, right: &str) -> bool {
    let shown = |text| crate::projection::split_leading_file_blocks(text).1;
    shown(left)
        .split_whitespace()
        .eq(shown(right).split_whitespace())
}

/// Picks the user message to fork from. The transcript the frontend shows is a
/// suffix of the active branch, so an index counted from the end identifies
/// the same message Pi lists; the text guards against drift.
pub(super) fn resolve_fork_entry(
    candidates: &[ForkCandidate],
    request: &ForkRequest,
) -> Option<String> {
    if let Some(entry_id) = request.entry_id.as_deref()
        && let Some(candidate) = candidates
            .iter()
            .find(|candidate| candidate.entry_id == entry_id)
    {
        return Some(candidate.entry_id.clone());
    }
    let text_matches = |candidate: &ForkCandidate| {
        request
            .text
            .as_deref()
            .is_none_or(|text| same_text(&candidate.text, text))
    };
    if let Some(from_end) = request.user_index_from_end
        && let Some(index) = candidates.len().checked_sub(from_end + 1)
        && text_matches(&candidates[index])
    {
        return Some(candidates[index].entry_id.clone());
    }
    let text = request.text.as_deref()?;
    candidates
        .iter()
        .rev()
        .find(|candidate| same_text(&candidate.text, text))
        .map(|candidate| candidate.entry_id.clone())
}

impl ProjectManager {
    pub fn set_attention_hook(&self, hook: AttentionHook) {
        *self.attention.write() = Some(hook);
    }

    pub(super) fn report_attention(&self, project_id: &str, value: &Value) {
        let Some((kind, detail)) = attention_for(value) else {
            return;
        };
        let hook = self.attention.read().clone();
        if let Some(hook) = hook {
            hook(Attention {
                project_id: project_id.to_owned(),
                kind,
                detail,
            });
        }
    }

    /// Forks the active session with Pi's `fork` (history before a user
    /// message) or `clone` (the whole current branch). Pi switches its
    /// runtime to the new session; the snapshot that follows updates the UI.
    pub async fn fork_session(
        self: &Arc<Self>,
        project_id: &str,
        request: ForkRequest,
    ) -> AppResult<ForkOutcome> {
        let runtime = self.active_runtime(project_id).await?;
        let _session_transition = runtime.session_transition.lock().await;
        self.reconcile_runtime_idle(&runtime).await?;
        if !runtime.can_suspend() {
            return Err(AppError::Message(
                "Wait for Pi to finish the current run before forking".into(),
            ));
        }
        let _pending = SessionTransitionGuard::begin(runtime.clone())?;
        let mut command = if request.clone_current {
            object("clone")
        } else {
            let response = self
                .rpc_runtime(&runtime, &mut object("get_fork_messages"))
                .await?;
            let candidates = fork_candidates(&response);
            let entry_id = resolve_fork_entry(&candidates, &request).ok_or_else(|| {
                AppError::Message("Pi could not find that message on the current branch".into())
            })?;
            let mut command = object("fork");
            command.insert("entryId".into(), Value::String(entry_id));
            command
        };
        let response = self.rpc_runtime(&runtime, &mut command).await?;
        let outcome = ForkOutcome {
            cancelled: response.pointer("/data/cancelled").and_then(Value::as_bool) == Some(true),
            text: response
                .pointer("/data/text")
                .and_then(Value::as_str)
                .map(str::to_owned),
        };
        if outcome.cancelled {
            return Ok(outcome);
        }
        self.persist_active_session(project_id, None)?;
        self.bootstrap_runtime(project_id, &runtime).await?;
        Ok(outcome)
    }

    /// Renames any session of the project. Open sessions are renamed through
    /// their Pi process; closed ones get a `session_info` entry appended in
    /// Pi's own format.
    pub async fn rename_session_at(
        &self,
        project_id: &str,
        session_path: &Path,
        name: String,
    ) -> AppResult<()> {
        let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
        if name.is_empty() {
            return Err(AppError::Message("Enter a name for the chat".into()));
        }
        if name.chars().count() > MAX_SESSION_NAME_CHARS {
            return Err(AppError::Message(
                "Chat names are limited to 200 characters".into(),
            ));
        }
        let project = self
            .config
            .project(project_id)
            .ok_or(AppError::ProjectNotFound)?;
        let path = sessions::ensure_session_owned(&project, session_path)?;
        let matches_path = |runtime: &Arc<ProjectRuntime>| {
            runtime
                .session_path()
                .is_some_and(|current| same_session_path(&current, &path))
        };

        let active = self.runtimes.read().await.get(project_id).cloned();
        if let Some(runtime) = active.filter(matches_path) {
            let mut command = object("set_session_name");
            command.insert("name".into(), Value::String(name));
            self.rpc_runtime(&runtime, &mut command).await?;
            return self.bootstrap_runtime(project_id, &runtime).await;
        }
        let background = self
            .background_runtimes
            .read()
            .await
            .get(project_id)
            .and_then(|runtimes| {
                runtimes
                    .values()
                    .find(|runtime| matches_path(runtime))
                    .cloned()
            });
        if let Some(runtime) = background {
            let mut command = object("set_session_name");
            command.insert("name".into(), Value::String(name));
            self.rpc_runtime(&runtime, &mut command).await?;
            return Ok(());
        }
        tokio::task::spawn_blocking(move || sessions::append_session_name(&path, &name))
            .await
            .map_err(|error| AppError::Message(format!("Unable to rename the chat: {error}")))?
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn candidates() -> Vec<ForkCandidate> {
        fork_candidates(&json!({
            "data": {"messages": [
                {"entryId": "a", "text": "first"},
                {"entryId": "b", "text": "repeat"},
                {"entryId": "c", "text": "repeat"},
                {"entryId": "d", "text": "last  one"},
                {"text": "missing id"}
            ]}
        }))
    }

    fn request(entry_id: Option<&str>, text: Option<&str>, from_end: Option<usize>) -> ForkRequest {
        ForkRequest {
            entry_id: entry_id.map(str::to_owned),
            text: text.map(str::to_owned),
            user_index_from_end: from_end,
            clone_current: false,
        }
    }

    #[test]
    fn resolves_by_entry_id_then_position_then_text() {
        let candidates = candidates();
        assert_eq!(candidates.len(), 4);
        assert_eq!(
            resolve_fork_entry(&candidates, &request(Some("b"), None, None)).as_deref(),
            Some("b")
        );
        assert_eq!(
            resolve_fork_entry(
                &candidates,
                &request(Some("stream-1"), Some("repeat"), Some(2))
            )
            .as_deref(),
            Some("b")
        );
        assert_eq!(
            resolve_fork_entry(&candidates, &request(None, Some("last one"), Some(0))).as_deref(),
            Some("d")
        );
        // Position drifted: fall back to the newest message with the same text.
        assert_eq!(
            resolve_fork_entry(&candidates, &request(None, Some("repeat"), Some(0))).as_deref(),
            Some("c")
        );
        assert_eq!(
            resolve_fork_entry(&candidates, &request(None, Some("unknown"), Some(9))),
            None
        );
    }

    #[test]
    fn matches_text_without_inlined_attachments() {
        let candidates = vec![ForkCandidate {
            entry_id: "x".into(),
            text: "<file name=\"C:/a.md\">\nbody\n</file>\nsummarise it".into(),
        }];
        assert_eq!(
            resolve_fork_entry(&candidates, &request(None, Some("summarise it"), Some(5)))
                .as_deref(),
            Some("x")
        );
    }

    #[test]
    fn reports_attention_for_settled_runs_and_blocking_dialogs_only() {
        assert_eq!(
            attention_for(&json!({"type": "agent_settled"})),
            Some((AttentionKind::Finished, None))
        );
        // Pi 1.1+ fields: a finished run still notifies, a run the user aborted does not.
        assert_eq!(
            attention_for(&json!({"type": "agent_settled", "aborted": false})),
            Some((AttentionKind::Finished, None))
        );
        assert_eq!(
            attention_for(&json!({"type": "agent_settled", "aborted": true})),
            None
        );
        assert_eq!(
            attention_for(
                &json!({"type": "extension_ui_request", "method": "confirm", "title": "Allow?"})
            ),
            Some((AttentionKind::NeedsInput, Some("Allow?".into())))
        );
        assert_eq!(
            attention_for(&json!({"type": "extension_ui_request", "method": "notify"})),
            None
        );
        assert_eq!(attention_for(&json!({"type": "agent_end"})), None);
    }
}
