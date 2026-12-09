//! Windowless provider sign-in through Pi's own SDK.
//!
//! Pi (0.80 and 1.x) has no RPC login, and its interactive `/login` needs a console. Instead, Pi
//! Desktop runs a short-lived Node helper (`pi-helpers/pi-login.mjs`) that imports the user's installed Pi
//! package and calls `ModelRuntime.login`, the same flow `/login` uses. Pi performs the OAuth
//! exchange and writes its own `auth.json`; the helper relays Pi's prompts and events as JSON lines,
//! which this module validates and forwards to the frontend. The helper exits when the login ends.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::Duration,
};

use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    sync::mpsc,
};

use crate::error::{AppError, AppResult};

const HELPER_SOURCE: &str = include_str!("../pi-helpers/pi-login.mjs");
const HELPER_FILE: &str = "pi-login.mjs";
/// Longest JSON line accepted from the helper.
const MAX_LINE_BYTES: usize = 64 * 1024;
const MAX_TEXT_CHARS: usize = 4_000;
const MAX_OPTIONS: usize = 50;
const MAX_STDERR_BYTES: usize = 8 * 1024;
/// A sign-in left open longer than this is abandoned.
const LOGIN_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// What the sign-in UI renders. Built only from validated helper output.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum LoginEvent {
    Info {
        message: String,
        links: Vec<LoginLink>,
    },
    /// Pi wants the user to authorize in the browser. The frontend opens `url`.
    AuthUrl {
        url: String,
        instructions: Option<String>,
    },
    DeviceCode {
        user_code: String,
        verification_uri: String,
    },
    Progress {
        message: String,
    },
    Prompt {
        id: u64,
        kind: PromptKind,
        message: String,
        placeholder: Option<String>,
        options: Vec<PromptOption>,
    },
    PromptCancelled {
        id: u64,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoginLink {
    pub url: String,
    pub label: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PromptKind {
    Text,
    Secret,
    Select,
    ManualCode,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromptOption {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
}

/// One line from the helper, after validation.
#[derive(Debug, PartialEq, Eq)]
enum HelperLine {
    Event(LoginEvent),
    Done,
    Failed(String),
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum RawLine {
    Event { event: Value },
    Prompt { id: u64, prompt: Value },
    PromptCancelled { id: u64 },
    Done,
    Error { message: Option<String> },
}

fn text(value: Option<&Value>) -> Option<String> {
    let value = value?.as_str()?.trim();
    (!value.is_empty()).then(|| value.chars().take(MAX_TEXT_CHARS).collect())
}

/// Only absolute https links reach the UI or the browser.
fn https_url(value: Option<&Value>) -> Option<String> {
    let url = Url::parse(value?.as_str()?.trim()).ok()?;
    (url.scheme() == "https" && url.host_str().is_some()).then(|| url.to_string())
}

/// Parses one helper line. Unknown or malformed lines are ignored (`None`), never fatal.
fn parse_line(line: &str) -> Option<HelperLine> {
    let raw = serde_json::from_str::<RawLine>(line).ok()?;
    Some(match raw {
        RawLine::Done => HelperLine::Done,
        RawLine::Error { message } => HelperLine::Failed(
            message
                .map(|message| message.chars().take(MAX_TEXT_CHARS).collect())
                .unwrap_or_else(|| "Sign-in failed.".into()),
        ),
        RawLine::PromptCancelled { id } => HelperLine::Event(LoginEvent::PromptCancelled { id }),
        RawLine::Prompt { id, prompt } => {
            let kind = match prompt.get("type")?.as_str()? {
                "text" => PromptKind::Text,
                "secret" => PromptKind::Secret,
                "select" => PromptKind::Select,
                "manual_code" => PromptKind::ManualCode,
                _ => return None,
            };
            let options = prompt
                .get("options")
                .and_then(Value::as_array)
                .map(|options| {
                    options
                        .iter()
                        .take(MAX_OPTIONS)
                        .filter_map(|option| {
                            Some(PromptOption {
                                id: text(option.get("id"))?,
                                label: text(option.get("label"))?,
                                description: text(option.get("description")),
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            if kind == PromptKind::Select && options.is_empty() {
                return None;
            }
            HelperLine::Event(LoginEvent::Prompt {
                id,
                kind,
                message: text(prompt.get("message")).unwrap_or_default(),
                placeholder: text(prompt.get("placeholder")),
                options,
            })
        }
        RawLine::Event { event } => HelperLine::Event(match event.get("type")?.as_str()? {
            "info" => LoginEvent::Info {
                message: text(event.get("message"))?,
                links: event
                    .get("links")
                    .and_then(Value::as_array)
                    .map(|links| {
                        links
                            .iter()
                            .take(8)
                            .filter_map(|link| {
                                Some(LoginLink {
                                    url: https_url(link.get("url"))?,
                                    label: text(link.get("label")),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
            },
            "auth_url" => LoginEvent::AuthUrl {
                url: https_url(event.get("url"))?,
                instructions: text(event.get("instructions")),
            },
            "device_code" => LoginEvent::DeviceCode {
                user_code: text(event.get("userCode"))?,
                verification_uri: https_url(event.get("verificationUri"))?,
            },
            "progress" => LoginEvent::Progress {
                message: text(event.get("message"))?,
            },
            _ => return None,
        }),
    })
}

/// Writes the embedded sign-in helper next to the app configuration.
pub fn install_helper(directory: &Path) -> AppResult<PathBuf> {
    install_helper_file(directory, HELPER_FILE, HELPER_SOURCE)
}

/// Writes an embedded Node helper under `<directory>/helpers`, rewriting it only when it changed.
pub fn install_helper_file(directory: &Path, file: &str, source: &str) -> AppResult<PathBuf> {
    let directory = directory.join("helpers");
    std::fs::create_dir_all(&directory)?;
    let path = directory.join(file);
    if !std::fs::read(&path).is_ok_and(|current| current == source.as_bytes()) {
        std::fs::write(&path, source)?;
    }
    Ok(path)
}

fn active() -> &'static Mutex<HashMap<String, mpsc::UnboundedSender<String>>> {
    static ACTIVE: OnceLock<Mutex<HashMap<String, mpsc::UnboundedSender<String>>>> =
        OnceLock::new();
    ACTIVE.get_or_init(Default::default)
}

fn send_to(account_id: &str, line: String) -> AppResult<()> {
    let sender = active()
        .lock()
        .map_err(|_| AppError::Message("Sign-in state is unavailable".into()))?
        .get(account_id)
        .cloned()
        .ok_or_else(|| AppError::Message("That sign-in is no longer running".into()))?;
    sender
        .send(line)
        .map_err(|_| AppError::Message("That sign-in is no longer running".into()))
}

/// Answers a prompt of a running sign-in. The value is passed to Pi and never logged.
pub fn answer(account_id: &str, prompt_id: u64, value: &str) -> AppResult<()> {
    if value.len() > 16 * 1024 {
        return Err(AppError::Message("That answer is too long".into()));
    }
    let line = serde_json::json!({ "type": "answer", "id": prompt_id, "value": value }).to_string();
    send_to(account_id, line)
}

pub fn cancel(account_id: &str) -> AppResult<()> {
    send_to(account_id, r#"{"type":"cancel"}"#.into())
}

struct ActiveEntry(String);

impl Drop for ActiveEntry {
    fn drop(&mut self) {
        if let Ok(mut map) = active().lock() {
            map.remove(&self.0);
        }
    }
}

pub struct LoginRequest<'a> {
    pub account_id: &'a str,
    pub node: &'a Path,
    pub helper: &'a Path,
    pub pi_root: &'a Path,
    pub provider: &'a str,
    pub agent_dir: &'a Path,
    /// Provider variables to clear so an inherited key cannot stand in for the login.
    pub cleared_env: Vec<String>,
}

/// Runs one sign-in to completion, forwarding events to `sink`.
pub async fn run(request: LoginRequest<'_>, sink: impl Fn(LoginEvent)) -> AppResult<()> {
    if !request
        .provider
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || character == '-')
    {
        return Err(AppError::Message("Unsupported sign-in provider".into()));
    }
    let mut command = tokio::process::Command::new(request.node);
    command
        .arg(request.helper)
        .arg(request.pi_root)
        .arg(request.provider)
        .arg(request.agent_dir)
        .current_dir(request.agent_dir)
        .env("PI_CODING_AGENT_DIR", request.agent_dir)
        .env("PI_SKIP_VERSION_CHECK", "1")
        .env("PI_TELEMETRY", "0")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    for name in &request.cleared_env {
        command.env_remove(name);
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = command.spawn().map_err(|error| {
        AppError::Message(format!("Unable to start Pi sign-in with Node.js: {error}"))
    })?;
    #[cfg(windows)]
    let _job = match child
        .id()
        .map(crate::windows_job::JobGuard::attach)
        .transpose()
    {
        Ok(job) => job,
        Err(error) => {
            let _ = child.kill().await;
            return Err(AppError::Message(format!(
                "Unable to secure the sign-in process: {error}"
            )));
        }
    };

    let (sender, mut receiver) = mpsc::unbounded_channel::<String>();
    {
        let mut map = active()
            .lock()
            .map_err(|_| AppError::Message("Sign-in state is unavailable".into()))?;
        if map.contains_key(request.account_id) {
            return Err(AppError::Message(
                "This account is already signing in".into(),
            ));
        }
        map.insert(request.account_id.to_owned(), sender);
    }
    let _entry = ActiveEntry(request.account_id.to_owned());

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| AppError::Message("Sign-in helper input is unavailable".into()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::Message("Sign-in helper output is unavailable".into()))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| AppError::Message("Sign-in helper output is unavailable".into()))?;
    let stderr_task = tokio::spawn(async move {
        let mut buffer = Vec::new();
        let mut chunk = [0_u8; 1024];
        while let Ok(read) = stderr.read(&mut chunk).await {
            if read == 0 {
                break;
            }
            if buffer.len() < MAX_STDERR_BYTES {
                let take = read.min(MAX_STDERR_BYTES - buffer.len());
                buffer.extend_from_slice(&chunk[..take]);
            }
        }
        String::from_utf8_lossy(&buffer).trim().to_owned()
    });

    let mut lines = BufReader::new(stdout);
    let mut outcome: Option<Result<(), String>> = None;
    let deadline = tokio::time::sleep(LOGIN_TIMEOUT);
    tokio::pin!(deadline);
    let mut line = Vec::new();
    loop {
        tokio::select! {
            read = lines.read_until(b'\n', &mut line) => {
                match read {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if line.len() <= MAX_LINE_BYTES
                            && let Ok(text) = std::str::from_utf8(&line)
                        {
                            match parse_line(text.trim_end_matches(['\r', '\n'])) {
                                Some(HelperLine::Event(event)) => sink(event),
                                Some(HelperLine::Done) => outcome = Some(Ok(())),
                                Some(HelperLine::Failed(message)) => outcome = Some(Err(message)),
                                None => {}
                            }
                        }
                        line.clear();
                    }
                }
            }
            Some(message) = receiver.recv() => {
                let _ = stdin.write_all(message.as_bytes()).await;
                let _ = stdin.write_all(b"\n").await;
                let _ = stdin.flush().await;
            }
            () = &mut deadline => {
                let _ = child.kill().await;
                return Err(AppError::Message(
                    "Sign-in timed out after 15 minutes. Try again.".into(),
                ));
            }
        }
    }
    drop(stdin);
    let status = tokio::time::timeout(Duration::from_secs(5), child.wait()).await;
    if status.is_err() {
        let _ = child.kill().await;
    }
    let stderr = stderr_task.await.unwrap_or_default();
    match outcome {
        Some(Ok(())) => Ok(()),
        Some(Err(message)) => Err(AppError::Message(message)),
        None => Err(AppError::Message(if stderr.is_empty() {
            "Pi sign-in ended without a result.".into()
        } else {
            format!(
                "Pi sign-in failed: {}",
                stderr.lines().last().unwrap_or_default()
            )
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_events_and_rejects_unsafe_links() {
        assert_eq!(
            parse_line(
                r#"{"type":"event","event":{"type":"auth_url","url":"https://claude.ai/oauth/authorize?x=1","instructions":"Finish in the browser"}}"#
            ),
            Some(HelperLine::Event(LoginEvent::AuthUrl {
                url: "https://claude.ai/oauth/authorize?x=1".into(),
                instructions: Some("Finish in the browser".into()),
            }))
        );
        assert_eq!(
            parse_line(
                r#"{"type":"event","event":{"type":"auth_url","url":"javascript:alert(1)"}}"#
            ),
            None
        );
        assert_eq!(
            parse_line(
                r#"{"type":"event","event":{"type":"auth_url","url":"http://example.com"}}"#
            ),
            None
        );
        assert_eq!(
            parse_line(
                r#"{"type":"event","event":{"type":"device_code","userCode":"ABCD-1234","verificationUri":"https://github.com/login/device"}}"#
            ),
            Some(HelperLine::Event(LoginEvent::DeviceCode {
                user_code: "ABCD-1234".into(),
                verification_uri: "https://github.com/login/device".into(),
            }))
        );
        assert_eq!(
            parse_line(
                r#"{"type":"event","event":{"type":"info","message":"Hi","links":[{"url":"file:///c:/x"},{"url":"https://pi.dev","label":"Docs"}]}}"#
            ),
            Some(HelperLine::Event(LoginEvent::Info {
                message: "Hi".into(),
                links: vec![LoginLink {
                    url: "https://pi.dev/".into(),
                    label: Some("Docs".into())
                }],
            }))
        );
    }

    #[test]
    fn parses_prompts_and_terminal_lines() {
        assert_eq!(
            parse_line(
                r#"{"type":"prompt","id":3,"prompt":{"type":"manual_code","message":"Paste the code","placeholder":"code#state"}}"#
            ),
            Some(HelperLine::Event(LoginEvent::Prompt {
                id: 3,
                kind: PromptKind::ManualCode,
                message: "Paste the code".into(),
                placeholder: Some("code#state".into()),
                options: Vec::new(),
            }))
        );
        // A select prompt needs at least one valid option.
        assert_eq!(
            parse_line(
                r#"{"type":"prompt","id":4,"prompt":{"type":"select","message":"Pick","options":[{"id":""}]}}"#
            ),
            None
        );
        assert_eq!(parse_line(r#"{"type":"done"}"#), Some(HelperLine::Done));
        assert_eq!(
            parse_line(r#"{"type":"error","message":"Denied"}"#),
            Some(HelperLine::Failed("Denied".into()))
        );
        assert_eq!(parse_line("not json"), None);
        assert_eq!(parse_line(r#"{"type":"future_thing"}"#), None);
    }

    #[test]
    fn bounds_text_from_the_helper() {
        let long = "x".repeat(MAX_TEXT_CHARS + 50);
        let line =
            format!(r#"{{"type":"event","event":{{"type":"progress","message":"{long}"}}}}"#);
        let Some(HelperLine::Event(LoginEvent::Progress { message })) = parse_line(&line) else {
            panic!("expected progress");
        };
        assert_eq!(message.chars().count(), MAX_TEXT_CHARS);
    }

    #[test]
    fn answers_require_a_running_login() {
        assert!(answer("nobody", 1, "x").is_err());
        assert!(cancel("nobody").is_err());
    }

    /// Runs the real helper against a fake Pi package, so the protocol is exercised end to end
    /// without the user's providers. Skipped when Node.js is not installed.
    #[tokio::test]
    async fn drives_a_fake_pi_login_end_to_end() {
        let Ok(node) = which::which("node") else {
            return;
        };
        let root = tempfile::tempdir().expect("temp dir");
        let pi_root = root.path().join("pi");
        std::fs::create_dir_all(pi_root.join("dist")).expect("dist");
        std::fs::write(
            pi_root.join("dist/index.js"),
            r#"
            import { writeFileSync } from "node:fs";
            export class ModelRuntime {
              static async create(options) { return new ModelRuntime(options); }
              constructor(options) { this.options = options; }
              getProvider(id) { return id === "anthropic" ? { auth: { oauth: { login() {} } } } : undefined; }
              async login(id, type, interaction) {
                interaction.notify({ type: "auth_url", url: "https://example.com/authorize" });
                const code = await interaction.prompt({ type: "manual_code", message: "Paste code" });
                writeFileSync(this.options.authPath, JSON.stringify({ [id]: { type, code } }));
              }
            }
            "#,
        )
        .expect("fake pi");
        let agent_dir = root.path().join("agent");
        std::fs::create_dir_all(&agent_dir).expect("agent dir");
        let helper = install_helper(root.path()).expect("helper");

        let events = std::sync::Arc::new(Mutex::new(Vec::new()));
        let recorded = events.clone();
        let login = run(
            LoginRequest {
                account_id: "test-account",
                node: &node,
                helper: &helper,
                pi_root: &pi_root,
                provider: "anthropic",
                agent_dir: &agent_dir,
                cleared_env: Vec::new(),
            },
            move |event| {
                if let LoginEvent::Prompt { id, .. } = &event {
                    answer("test-account", *id, "the-code").expect("answer");
                }
                recorded.lock().expect("events").push(event);
            },
        );
        tokio::time::timeout(Duration::from_secs(30), login)
            .await
            .expect("login finished in time")
            .expect("login succeeded");

        let auth =
            std::fs::read_to_string(agent_dir.join("auth.json")).expect("auth written by pi");
        assert!(auth.contains("the-code"));
        let events = events.lock().expect("events");
        assert!(matches!(events[0], LoginEvent::AuthUrl { .. }));
        assert!(matches!(
            events[1],
            LoginEvent::Prompt {
                kind: PromptKind::ManualCode,
                ..
            }
        ));
        assert!(active().lock().expect("map").get("test-account").is_none());
    }
}
