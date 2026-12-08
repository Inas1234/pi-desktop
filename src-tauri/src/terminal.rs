//! Embedded terminal sessions.
//!
//! Security model: this is not a generic "run a command" surface. The frontend
//! can only (1) start one shell from the fixed `TerminalShell` allow-list in the
//! directory of a project already registered in app config, (2) send keystrokes
//! to a session Rust created, (3) resize it, and (4) close it. Rust resolves the
//! shell executable and validates the working directory; no program path,
//! argument, or directory from the WebView is ever executed.
//!
//! Resource model: nothing runs until a terminal is opened. Each session owns a
//! reader thread blocked in `ReadFile`, a watcher thread blocked in
//! `WaitForSingleObject`, and one parked async task that forwards output in
//! frames of at most ~30 per second. Every buffer in between is bounded.

use std::{
    collections::HashMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use parking_lot::Mutex;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::{
    config::ConfigStore,
    error::{AppError, AppResult},
    models::{TerminalEvent, TerminalInfo, TerminalShell, TerminalShellOption},
    pty::{self, ChildProcess, PseudoConsole, PtySize},
};

/// Concurrent terminal sessions across all projects.
pub const MAX_TERMINALS: usize = 8;
/// Largest single keystroke/paste payload accepted from the WebView.
pub const MAX_WRITE_BYTES: usize = 64 * 1024;
/// Minimum spacing between output frames (≤ 30 frames per second).
pub const FRAME_INTERVAL: Duration = Duration::from_millis(34);
/// Upper bound on one output frame before it is sent.
pub const MAX_FRAME_BYTES: usize = 128 * 1024;
const READ_CHUNK_BYTES: usize = 8 * 1024;
/// Chunks queued between the reader thread and the frame task. When full the
/// reader blocks, which back-pressures the shell instead of growing memory.
const CHUNK_QUEUE: usize = 16;
const MIN_COLS: u16 = 2;
const MAX_COLS: u16 = 500;
const MIN_ROWS: u16 = 1;
const MAX_ROWS: u16 = 200;
const THREAD_STACK_BYTES: usize = 128 * 1024;

pub type EventSink = Arc<dyn Fn(TerminalEvent) + Send + Sync>;

struct TerminalSession {
    project_id: String,
    console: Arc<PseudoConsole>,
    child: Arc<ChildProcess>,
    input: Mutex<std::fs::File>,
}

impl TerminalSession {
    fn shutdown(&self) {
        self.child.terminate();
        self.console.close();
    }
}

pub struct TerminalManager {
    config: Arc<ConfigStore>,
    sessions: Mutex<HashMap<String, Arc<TerminalSession>>>,
}

pub fn clamp_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.clamp(MIN_COLS, MAX_COLS),
        rows: rows.clamp(MIN_ROWS, MAX_ROWS),
    }
}

/// Strip the `\\?\` verbatim prefix that `canonicalize` adds to local drive
/// paths. Shells such as cmd.exe refuse UNC-style working directories.
pub fn display_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return PathBuf::from(rest);
        }
        if let Some(share) = rest.strip_prefix(r"UNC\") {
            return PathBuf::from(format!(r"\\{share}"));
        }
    }
    path.to_path_buf()
}

/// Resolve a project's working directory from Rust-owned config only.
pub fn resolve_project_cwd(config: &ConfigStore, project_id: &str) -> AppResult<PathBuf> {
    if project_id.is_empty() || project_id.len() > 128 {
        return Err(AppError::ProjectNotFound);
    }
    let project = config
        .project(project_id)
        .ok_or(AppError::ProjectNotFound)?;
    let path = std::fs::canonicalize(&project.path).map_err(|_| {
        AppError::Message(format!(
            "The project folder {} is no longer available",
            project.path.display()
        ))
    })?;
    if !path.is_dir() {
        return Err(AppError::Message("The project path is not a folder".into()));
    }
    Ok(display_path(&path))
}

fn existing(path: PathBuf) -> Option<PathBuf> {
    path.is_file().then_some(path)
}

fn git_bash() -> Option<PathBuf> {
    // Never resolve plain `bash` from PATH: System32\bash.exe is the WSL launcher.
    if let Ok(git) = which::which("git") {
        for ancestor in git.ancestors().skip(1).take(3) {
            if let Some(bash) = existing(ancestor.join("bin").join("bash.exe")) {
                return Some(bash);
            }
        }
    }
    ["ProgramFiles", "ProgramW6432", "LOCALAPPDATA"]
        .into_iter()
        .filter_map(std::env::var_os)
        .flat_map(|root| {
            let root = PathBuf::from(root);
            [
                root.join("Git").join("bin").join("bash.exe"),
                root.join("Programs")
                    .join("Git")
                    .join("bin")
                    .join("bash.exe"),
            ]
        })
        .find(|path| path.is_file())
}

fn system32(file: &str) -> Option<PathBuf> {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    existing(PathBuf::from(root).join("System32").join(file))
}

/// Resolve the executable and fixed arguments for an allow-listed shell.
pub fn resolve_shell(shell: TerminalShell) -> Option<(PathBuf, &'static [&'static str])> {
    match shell {
        TerminalShell::Powershell => system32(r"WindowsPowerShell\v1.0\powershell.exe")
            .or_else(|| which::which("powershell").ok())
            .map(|path| (path, &["-NoLogo"][..])),
        TerminalShell::Pwsh => which::which("pwsh")
            .ok()
            .map(|path| (path, &["-NoLogo"][..])),
        TerminalShell::Cmd => std::env::var_os("ComSpec")
            .map(PathBuf::from)
            .and_then(existing)
            .or_else(|| system32("cmd.exe"))
            .map(|path| (path, &[][..])),
        TerminalShell::GitBash => git_bash().map(|path| (path, &["--login", "-i"][..])),
    }
}

pub fn shell_options() -> Vec<TerminalShellOption> {
    TerminalShell::ALL
        .into_iter()
        .map(|shell| TerminalShellOption {
            id: shell,
            label: shell.label(),
            available: resolve_shell(shell).is_some(),
        })
        .collect()
}

/// Incrementally decodes a UTF-8 byte stream whose chunks may split a
/// multi-byte sequence. Invalid bytes become U+FFFD.
#[derive(Default)]
pub struct Utf8Stream {
    carry: Vec<u8>,
}

impl Utf8Stream {
    pub fn decode(&mut self, input: &[u8]) -> String {
        let mut bytes = std::mem::take(&mut self.carry);
        bytes.extend_from_slice(input);
        let mut output = String::with_capacity(bytes.len());
        let mut rest = bytes.as_slice();
        loop {
            match std::str::from_utf8(rest) {
                Ok(text) => {
                    output.push_str(text);
                    break;
                }
                Err(error) => {
                    let (valid, after) = rest.split_at(error.valid_up_to());
                    output.push_str(&String::from_utf8_lossy(valid));
                    match error.error_len() {
                        Some(length) => {
                            output.push('\u{FFFD}');
                            rest = &after[length..];
                        }
                        None => {
                            self.carry = after.to_vec();
                            break;
                        }
                    }
                }
            }
        }
        output
    }

    pub fn finish(&mut self) -> String {
        let rest = std::mem::take(&mut self.carry);
        String::from_utf8_lossy(&rest).into_owned()
    }
}

/// Forward reader chunks to the sink in frames spaced at least
/// `FRAME_INTERVAL` apart, then report the exit code once output ends.
pub async fn pump_output(
    mut chunks: mpsc::Receiver<Vec<u8>>,
    sink: EventSink,
    exit_code: Arc<Mutex<Option<u32>>>,
) {
    let mut decoder = Utf8Stream::default();
    let mut last_frame: Option<tokio::time::Instant> = None;
    let mut frame = Vec::with_capacity(READ_CHUNK_BYTES);
    while let Some(chunk) = chunks.recv().await {
        frame.extend_from_slice(&chunk);
        if let Some(last) = last_frame {
            tokio::time::sleep_until(last + FRAME_INTERVAL).await;
        }
        while frame.len() < MAX_FRAME_BYTES {
            match chunks.try_recv() {
                Ok(chunk) => frame.extend_from_slice(&chunk),
                Err(_) => break,
            }
        }
        let data = decoder.decode(&frame);
        frame.clear();
        if frame.capacity() > MAX_FRAME_BYTES {
            frame.shrink_to(READ_CHUNK_BYTES);
        }
        if !data.is_empty() {
            sink(TerminalEvent::Output { data });
        }
        last_frame = Some(tokio::time::Instant::now());
    }
    let data = decoder.finish();
    if !data.is_empty() {
        sink(TerminalEvent::Output { data });
    }
    let code = *exit_code.lock();
    sink(TerminalEvent::Exit { code });
}

fn spawn_thread(name: &str, body: impl FnOnce() + Send + 'static) -> AppResult<()> {
    std::thread::Builder::new()
        .name(name.into())
        .stack_size(THREAD_STACK_BYTES)
        .spawn(body)
        .map(|_| ())
        .map_err(AppError::from)
}

impl TerminalManager {
    pub fn new(config: Arc<ConfigStore>) -> Arc<Self> {
        Arc::new(Self {
            config,
            sessions: Mutex::new(HashMap::new()),
        })
    }

    pub fn default_shell(&self) -> TerminalShell {
        self.config.settings().terminal_shell
    }

    /// Start a shell in a project's directory. Blocking: call from a blocking
    /// context. Must be called inside a Tokio runtime for the frame task.
    pub fn open(
        &self,
        project_id: &str,
        shell: Option<TerminalShell>,
        size: PtySize,
        sink: EventSink,
    ) -> AppResult<TerminalInfo> {
        if self.sessions.lock().len() >= MAX_TERMINALS {
            return Err(AppError::Message(format!(
                "Close a terminal first (limit {MAX_TERMINALS})"
            )));
        }
        let cwd = resolve_project_cwd(&self.config, project_id)?;
        let shell = shell.unwrap_or_else(|| self.default_shell());
        let (program, args) = resolve_shell(shell)
            .ok_or_else(|| AppError::Message(format!("{} was not found", shell.label())))?;
        let spawned = pty::spawn(&program, args, &cwd, clamp_size(size.cols, size.rows)).map_err(
            |error| AppError::Message(format!("Could not start {}: {error}", shell.label())),
        )?;

        let id = Uuid::new_v4().to_string();
        let console = Arc::new(spawned.console);
        let child = Arc::new(spawned.child);
        let exit_code = Arc::new(Mutex::new(None));
        let (sender, receiver) = mpsc::channel::<Vec<u8>>(CHUNK_QUEUE);

        let mut output = spawned.output;
        let reader = spawn_thread("pi-terminal-read", move || {
            let mut buffer = vec![0u8; READ_CHUNK_BYTES];
            loop {
                match output.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => {
                        if sender.blocking_send(buffer[..read].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        if let Err(error) = reader {
            child.terminate();
            return Err(error);
        }

        let watch_child = child.clone();
        let watch_console = console.clone();
        let watch_code = exit_code.clone();
        let watcher = spawn_thread("pi-terminal-wait", move || {
            let code = watch_child.wait();
            *watch_code.lock() = code;
            // Pre-24H2 ConPTY keeps the output pipe open after the shell
            // exits; closing it lets the reader reach end-of-file.
            watch_console.close();
        });
        if let Err(error) = watcher {
            child.terminate();
            console.close();
            return Err(error);
        }

        tokio::spawn(pump_output(receiver, sink, exit_code));

        let session = Arc::new(TerminalSession {
            project_id: project_id.to_owned(),
            console,
            child,
            input: Mutex::new(spawned.input),
        });
        self.sessions.lock().insert(id.clone(), session);
        Ok(TerminalInfo {
            id,
            project_id: project_id.to_owned(),
            shell,
            title: shell.label().to_owned(),
            cwd,
        })
    }

    fn session(&self, terminal_id: &str) -> AppResult<Arc<TerminalSession>> {
        self.sessions
            .lock()
            .get(terminal_id)
            .cloned()
            .ok_or_else(|| AppError::Message("Terminal is not running".into()))
    }

    /// Send keystrokes or pasted text. Blocking: the pipe may be full.
    pub fn write(&self, terminal_id: &str, data: &str) -> AppResult<()> {
        if data.len() > MAX_WRITE_BYTES {
            return Err(AppError::Message(format!(
                "Terminal input is limited to {} KiB at a time",
                MAX_WRITE_BYTES / 1024
            )));
        }
        let session = self.session(terminal_id)?;
        let mut input = session.input.lock();
        input
            .write_all(data.as_bytes())
            .and_then(|()| input.flush())
            .map_err(|_| AppError::Message("Terminal has exited".into()))
    }

    pub fn resize(&self, terminal_id: &str, cols: u16, rows: u16) -> AppResult<()> {
        self.session(terminal_id)?
            .console
            .resize(clamp_size(cols, rows))
            .map_err(AppError::from)
    }

    /// Kill a terminal's process tree and forget it. Blocking.
    pub fn close(&self, terminal_id: &str) {
        let session = self.sessions.lock().remove(terminal_id);
        if let Some(session) = session {
            session.shutdown();
        }
    }

    /// Kill every terminal started for a project (for example on removal).
    pub fn close_project(&self, project_id: &str) {
        let removed: Vec<_> = {
            let mut sessions = self.sessions.lock();
            let ids: Vec<_> = sessions
                .iter()
                .filter(|(_, session)| session.project_id == project_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.iter().filter_map(|id| sessions.remove(id)).collect()
        };
        for session in removed {
            session.shutdown();
        }
    }

    /// Kill every terminal. The Job Objects make this immediate.
    pub fn close_all(&self) {
        let sessions: Vec<_> = self.sessions.lock().drain().map(|(_, s)| s).collect();
        for session in sessions {
            session.child.terminate();
        }
    }

    #[cfg(test)]
    fn count(&self) -> usize {
        self.sessions.lock().len()
    }
}

#[cfg(test)]
mod tests {
    use std::{sync::Arc, time::Duration};

    use parking_lot::Mutex;
    use tokio::sync::mpsc;

    use super::*;
    use crate::models::{AppConfig, ProjectRecord};

    fn project(id: &str, path: PathBuf) -> ProjectRecord {
        ProjectRecord {
            id: id.into(),
            name: "Example".into(),
            path,
            trusted: false,
            active_session: None,
            created_at: String::new(),
            last_opened_at: String::new(),
        }
    }

    fn store(directory: &Path, projects: Vec<ProjectRecord>) -> Arc<ConfigStore> {
        Arc::new(ConfigStore::for_test(
            directory.join("config.json"),
            AppConfig {
                projects,
                ..AppConfig::default()
            },
        ))
    }

    #[test]
    fn shell_setting_defaults_and_rejects_unknown_shells() {
        let settings: crate::models::AppSettings = serde_json::from_value(serde_json::json!({
            "theme": "system",
            "idleTimeoutMinutes": 10,
            "sidebarCollapsed": false,
            "piPath": null,
            "activeProjectId": null,
            "showReasoning": true
        }))
        .unwrap();
        assert_eq!(settings.terminal_shell, TerminalShell::Powershell);
        assert_eq!(
            serde_json::to_value(TerminalShell::GitBash).unwrap(),
            serde_json::json!("gitBash")
        );
        assert!(serde_json::from_value::<TerminalShell>(serde_json::json!("C:/evil.exe")).is_err());
    }

    #[test]
    fn size_is_clamped_to_bounds() {
        assert_eq!(clamp_size(0, 0), PtySize { cols: 2, rows: 1 });
        assert_eq!(
            clamp_size(u16::MAX, u16::MAX),
            PtySize {
                cols: 500,
                rows: 200
            }
        );
        assert_eq!(
            clamp_size(120, 30),
            PtySize {
                cols: 120,
                rows: 30
            }
        );
    }

    #[test]
    fn verbatim_drive_and_unc_paths_are_simplified() {
        assert_eq!(
            display_path(Path::new(r"\\?\D:\work\repo")),
            PathBuf::from(r"D:\work\repo")
        );
        assert_eq!(
            display_path(Path::new(r"\\?\UNC\server\share\repo")),
            PathBuf::from(r"\\server\share\repo")
        );
        assert_eq!(
            display_path(Path::new(r"D:\repo")),
            PathBuf::from(r"D:\repo")
        );
    }

    #[test]
    fn cwd_resolves_only_registered_existing_folders() {
        let directory = tempfile::tempdir().unwrap();
        let folder = directory.path().join("repo");
        std::fs::create_dir(&folder).unwrap();
        let file = directory.path().join("file.txt");
        std::fs::write(&file, "x").unwrap();
        let config = store(
            directory.path(),
            vec![
                project("ok", folder.clone()),
                project("gone", directory.path().join("missing")),
                project("file", file),
            ],
        );

        let resolved = resolve_project_cwd(&config, "ok").unwrap();
        assert!(resolved.is_dir());
        assert!(!resolved.to_string_lossy().starts_with(r"\\?\"));
        assert!(matches!(
            resolve_project_cwd(&config, "unknown"),
            Err(AppError::ProjectNotFound)
        ));
        assert!(matches!(
            resolve_project_cwd(&config, ""),
            Err(AppError::ProjectNotFound)
        ));
        assert!(resolve_project_cwd(&config, "gone").is_err());
        assert!(resolve_project_cwd(&config, "file").is_err());
    }

    #[test]
    fn utf8_stream_handles_split_and_invalid_sequences() {
        let mut stream = Utf8Stream::default();
        let text = "a→b😀";
        let bytes = text.as_bytes();
        let mut output = String::new();
        for byte in bytes {
            output.push_str(&stream.decode(std::slice::from_ref(byte)));
        }
        output.push_str(&stream.finish());
        assert_eq!(output, text);

        let mut stream = Utf8Stream::default();
        assert_eq!(stream.decode(b"x\xffy"), "x\u{FFFD}y");
        assert_eq!(stream.decode(b"\xe2\x86"), "");
        assert_eq!(stream.finish(), "\u{FFFD}");
        // Unicode separators pass through untouched.
        assert_eq!(
            stream.decode("\u{2028}\u{2029}".as_bytes()),
            "\u{2028}\u{2029}"
        );
    }

    #[tokio::test]
    async fn output_frames_are_rate_limited_bounded_and_ordered() {
        let events = Arc::new(Mutex::new(Vec::<(std::time::Instant, TerminalEvent)>::new()));
        let sink_events = events.clone();
        let sink: EventSink = Arc::new(move |event| {
            sink_events.lock().push((std::time::Instant::now(), event));
        });
        let (sender, receiver) = mpsc::channel(CHUNK_QUEUE);
        let exit = Arc::new(Mutex::new(Some(7)));
        let pump = tokio::spawn(pump_output(receiver, sink, exit));

        let start = std::time::Instant::now();
        let mut index = 0u32;
        for _ in 0..10 {
            for _ in 0..20 {
                sender.send(format!("{index},").into_bytes()).await.unwrap();
                index += 1;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        drop(sender);
        pump.await.unwrap();

        let events = events.lock();
        let (exit_at, exit_event) = events.last().unwrap();
        assert_eq!(*exit_event, TerminalEvent::Exit { code: Some(7) });
        let outputs: Vec<_> = events[..events.len() - 1].iter().collect();
        let joined: String = outputs
            .iter()
            .map(|(_, event)| match event {
                TerminalEvent::Output { data } => data.as_str(),
                TerminalEvent::Exit { .. } => "",
            })
            .collect();
        let expected: String = (0..index).map(|index| format!("{index},")).collect();
        assert_eq!(joined, expected);

        // Bursty input must produce at most one frame per interval.
        let elapsed = exit_at.duration_since(start).as_millis() as usize;
        let allowed = elapsed / FRAME_INTERVAL.as_millis() as usize + 1;
        assert!(
            outputs.len() <= allowed,
            "{} frames in {elapsed} ms",
            outputs.len()
        );
        let tolerance = Duration::from_millis(2);
        for pair in outputs.windows(2) {
            assert!(pair[1].0.duration_since(pair[0].0) + tolerance >= FRAME_INTERVAL);
        }
    }

    #[test]
    fn write_rejects_oversized_input_and_unknown_terminals() {
        let directory = tempfile::tempdir().unwrap();
        let manager = TerminalManager::new(store(directory.path(), Vec::new()));
        let large = "x".repeat(MAX_WRITE_BYTES + 1);
        assert!(manager.write("missing", &large).is_err());
        assert!(manager.write("missing", "ls").is_err());
        assert!(manager.resize("missing", 80, 24).is_err());
        manager.close("missing");
    }

    #[test]
    fn open_rejects_unknown_projects_without_spawning() {
        let directory = tempfile::tempdir().unwrap();
        let manager = TerminalManager::new(store(directory.path(), Vec::new()));
        let sink: EventSink = Arc::new(|_| {});
        let result = manager.open(
            "missing",
            Some(TerminalShell::Cmd),
            clamp_size(80, 24),
            sink,
        );
        assert!(matches!(result, Err(AppError::ProjectNotFound)));
        assert_eq!(manager.count(), 0);
    }

    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cmd_runs_in_project_cwd_inside_a_job_and_is_killed_on_close() {
        let directory = tempfile::tempdir().unwrap();
        let folder = directory.path().join("terminal project");
        std::fs::create_dir(&folder).unwrap();
        let manager = TerminalManager::new(store(directory.path(), vec![project("p", folder)]));
        let (sender, mut receiver) = mpsc::unbounded_channel();
        let sink: EventSink = Arc::new(move |event| {
            let _ = sender.send(event);
        });

        let info = manager
            .open("p", Some(TerminalShell::Cmd), clamp_size(100, 30), sink)
            .unwrap();
        assert!(info.cwd.ends_with("terminal project"));
        assert_eq!(manager.count(), 1);
        {
            let session = manager.session(&info.id).unwrap();
            assert!(
                session.child.in_job(),
                "shell must be inside the Job Object"
            );
        }

        manager.write(&info.id, "cd\r").unwrap();
        manager.resize(&info.id, 120, 40).unwrap();
        let mut output = String::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        while !output.contains("terminal project") {
            let event = tokio::time::timeout_at(deadline, receiver.recv())
                .await
                .expect("cmd output")
                .expect("event");
            if let TerminalEvent::Output { data } = event {
                output.push_str(&data);
            }
        }

        let id = info.id.clone();
        let closer = manager.clone();
        tokio::task::spawn_blocking(move || closer.close(&id))
            .await
            .unwrap();
        assert_eq!(manager.count(), 0);
        let exited = tokio::time::timeout(Duration::from_secs(15), async {
            while let Some(event) = receiver.recv().await {
                if matches!(event, TerminalEvent::Exit { .. }) {
                    return true;
                }
            }
            false
        })
        .await
        .unwrap_or(false);
        assert!(exited, "closing must end the output stream");
        assert!(manager.write(&info.id, "dir\r").is_err());
    }
}
