use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
};

use semver::Version;

use crate::{
    error::{AppError, AppResult},
    models::PiEnvironmentReport,
};

const PI_PACKAGE: &str = "@earendil-works/pi-coding-agent";
/// Pi's npm name before the move to `@earendil-works`. Recognized so older installs report their
/// version, but never updated in place: the update helper would reinstall the old package name.
const LEGACY_PI_PACKAGE: &str = "@mariozechner/pi-coding-agent";
const OH_MY_PI_PACKAGE: &str = "@oh-my-pi/pi-coding-agent";

/// The agent runtime an executable belongs to. Pi Desktop drives upstream Pi only; oh-my-pi is
/// detected so Settings can say exactly why it cannot be used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeKind {
    Pi,
    OhMyPi,
}

impl RuntimeKind {
    pub fn id(self) -> &'static str {
        match self {
            Self::Pi => "pi",
            Self::OhMyPi => "oh-my-pi",
        }
    }

    fn package(self) -> &'static str {
        match self {
            Self::Pi => PI_PACKAGE,
            Self::OhMyPi => OH_MY_PI_PACKAGE,
        }
    }
}

/// Finds the configured runtime: the manual override first, then upstream Pi on `PATH`, then
/// oh-my-pi (`omp`) on `PATH` so a lone oh-my-pi install is reported instead of "not found".
pub fn discover_runtime(override_path: Option<PathBuf>) -> Option<(PathBuf, RuntimeKind)> {
    if let Some(path) = override_path.filter(|path| path.is_file()) {
        let kind = runtime_kind(&path);
        return Some((path, kind));
    }

    #[cfg(windows)]
    if let Ok(path) = which::which("pi.cmd") {
        return Some((path, RuntimeKind::Pi));
    }
    if let Ok(path) = which::which("pi") {
        let kind = runtime_kind(&path);
        return Some((path, kind));
    }
    ["omp", "oh-my-pi"]
        .into_iter()
        .find_map(|name| which::which(name).ok())
        .map(|path| (path, RuntimeKind::OhMyPi))
}

/// The Pi executable the app may spawn. Never returns an oh-my-pi executable, and explains why
/// nothing can be spawned.
pub fn require_pi(override_path: Option<PathBuf>) -> AppResult<PathBuf> {
    match discover_runtime(override_path) {
        Some((path, RuntimeKind::Pi)) => Ok(path),
        Some((_, RuntimeKind::OhMyPi)) => Err(AppError::Message(oh_my_pi_message(None))),
        None => Err(AppError::Message(
            "Pi is not installed or configured".into(),
        )),
    }
}

pub fn runtime_kind(executable: &Path) -> RuntimeKind {
    if let Some((kind, _)) = installed_package(executable) {
        return kind;
    }
    let stem = executable
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if matches!(stem.as_str(), "omp" | "oh-my-pi") {
        RuntimeKind::OhMyPi
    } else {
        RuntimeKind::Pi
    }
}

pub fn diagnose(override_path: Option<PathBuf>) -> PiEnvironmentReport {
    let node_path = which::which("node").ok();
    let Some((path, kind)) = discover_runtime(override_path) else {
        return PiEnvironmentReport {
            status: "missing".into(),
            runtime: RuntimeKind::Pi.id().into(),
            path: None,
            version: None,
            compatible: false,
            validated: false,
            node_path,
            message: "Pi was not found. Install @earendil-works/pi-coding-agent or choose its executable in Settings.".into(),
        };
    };

    let (version, raw, started) = match installed_package(&path) {
        Some((_, version)) => (Some(version.clone()), Some(version.to_string()), true),
        None => match command_for(&path).arg("--version").output() {
            Ok(output) => {
                let raw = String::from_utf8_lossy(&output.stdout).trim().to_owned();
                let ok = output.status.success();
                (
                    parse_version_output(&raw).filter(|_| ok),
                    (!raw.is_empty()).then_some(raw),
                    ok,
                )
            }
            Err(_) => {
                return PiEnvironmentReport {
                    status: "unavailable".into(),
                    runtime: kind.id().into(),
                    path: Some(path),
                    version: None,
                    compatible: false,
                    validated: false,
                    node_path,
                    message: format!("{} was found but could not be started.", display_name(kind)),
                };
            }
        },
    };
    if kind == RuntimeKind::Pi && started {
        remember_version(&path, version.as_ref());
    }
    let verdict = verdict(kind, version.as_ref(), started);
    PiEnvironmentReport {
        status: verdict.status.into(),
        runtime: kind.id().into(),
        path: Some(path),
        version: version.map(|version| version.to_string()).or(raw),
        compatible: verdict.usable,
        validated: verdict.validated,
        node_path,
        message: verdict.message,
    }
}

fn display_name(kind: RuntimeKind) -> &'static str {
    match kind {
        RuntimeKind::Pi => "Pi",
        RuntimeKind::OhMyPi => "oh-my-pi",
    }
}

/// What Settings and the setup screen say about a discovered runtime.
#[derive(Debug, PartialEq, Eq)]
struct Verdict {
    status: &'static str,
    /// Pi Desktop can start and chat with it.
    usable: bool,
    /// The version is one this build was checked against; otherwise it runs with a warning.
    validated: bool,
    message: String,
}

/// Every upstream Pi that speaks the JSON RPC protocol is usable. A release outside the validated
/// set runs with a non-blocking warning, and an older one says which features it lacks.
fn verdict(kind: RuntimeKind, version: Option<&Version>, started: bool) -> Verdict {
    let verdict = |status, usable, validated, message| Verdict {
        status,
        usable,
        validated,
        message,
    };
    match kind {
        RuntimeKind::OhMyPi => verdict(
            "incompatible_runtime",
            false,
            false,
            oh_my_pi_message(version),
        ),
        RuntimeKind::Pi if !started => verdict(
            "unavailable",
            false,
            false,
            "Pi was found, but its version check failed.".into(),
        ),
        RuntimeKind::Pi => match version {
            None => verdict(
                "ready",
                true,
                false,
                format!(
                    "Pi is ready, but its version could not be read. Pi Desktop assumes a current \
                     Pi; it was validated with Pi {VALIDATED_PI_VERSIONS}."
                ),
            ),
            Some(version) if *version < MIN_RPC_PI_VERSION => verdict(
                "unsupported_version",
                false,
                false,
                format!(
                    "Pi {version} predates the JSON RPC protocol Pi Desktop drives (Pi \
                     {MIN_RPC_PI_VERSION} or newer). Update Pi to use it here."
                ),
            ),
            Some(version) if is_validated_version(version) => {
                verdict("ready", true, true, "Pi is ready.".into())
            }
            Some(version) => verdict("ready", true, false, unvalidated_message(version)),
        },
    }
}

fn unvalidated_message(version: &Version) -> String {
    if version > &NEWEST_VALIDATED_PI {
        return format!(
            "Pi {version} is newer than the releases this Pi Desktop was validated with \
             ({VALIDATED_PI_VERSIONS}). It should work; anything Pi changed shows up as a warning \
             in the chat."
        );
    }
    let features = PiFeatures::for_version(Some(version));
    let mut missing = Vec::new();
    if !features.trust_flags {
        missing.push(
            "untrusted projects cannot be opened, because this Pi always loads project-local files",
        );
    }
    if !features.agent_settled {
        missing.push("finished runs are detected from agent_end and Pi's state");
    }
    if !features.extension_flag {
        missing.push("MCP connectors and the browser tool are not loaded");
    }
    let mut message = format!(
        "Pi {version} has not been validated with this Pi Desktop ({VALIDATED_PI_VERSIONS}). It \
         runs, but some features may be missing."
    );
    if !missing.is_empty() {
        message.push_str(" With this version, ");
        message.push_str(&missing.join("; "));
        message.push('.');
    }
    message
}

fn oh_my_pi_message(version: Option<&Version>) -> String {
    let name = version.map_or_else(
        || "oh-my-pi".to_owned(),
        |version| format!("oh-my-pi {version}"),
    );
    format!(
        "{name} is installed, but Pi Desktop cannot drive it yet. Its RPC mode rejects the \
         --approve/--no-approve project-trust flags, never sends agent_settled, has no \
         get_commands catalog, and keeps logins in its own encrypted store. Install Pi \
         ({PI_PACKAGE}) alongside it, or choose pi.cmd in Settings."
    )
}

/// Reads a version from `--version` output such as `0.80.10`, `pi 0.80.10`, `omp/19.4.9`, or
/// `v19.4.9 (bun 1.4.4)`.
pub fn parse_version_output(raw: &str) -> Option<Version> {
    raw.split(|character: char| {
        character.is_whitespace() || matches!(character, '/' | '@' | '(' | ')' | ',')
    })
    .map(|part| part.trim_start_matches(['v', 'V']))
    .filter(|part| part.starts_with(|character: char| character.is_ascii_digit()))
    .find_map(|part| Version::parse(part).ok())
}

/// The runtime package an executable belongs to, read from `package.json` without launching it.
/// Covers npm/pnpm shims next to `node_modules`, bun's `~/.bun/bin` → `~/.bun/install/global`,
/// and symlinked `dist/cli.js` entries.
fn installed_package(executable: &Path) -> Option<(RuntimeKind, Version)> {
    installed_package_root(executable).map(|(kind, version, _)| (kind, version))
}

/// The installed upstream Pi package folder for an executable, used to load Pi's own SDK.
pub fn pi_package_root(executable: &Path) -> Option<PathBuf> {
    installed_pi(executable).map(|(_, root)| root)
}

/// The installed upstream Pi version and package folder (not oh-my-pi, and not a Pi still
/// published under its old npm name, whose package folder cannot update itself to a new release).
pub fn installed_pi(executable: &Path) -> Option<(Version, PathBuf)> {
    installed_package_root(executable)
        .filter(|(kind, _, root)| *kind == RuntimeKind::Pi && !is_legacy_package(root))
        .map(|(_, version, root)| (version, root))
}

fn is_legacy_package(root: &Path) -> bool {
    fs::read(root.join("package.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .is_some_and(|manifest| {
            manifest.get("name").and_then(serde_json::Value::as_str) == Some(LEGACY_PI_PACKAGE)
        })
}

fn installed_package_root(executable: &Path) -> Option<(RuntimeKind, Version, PathBuf)> {
    let mut candidates = Vec::new();
    for package in [
        RuntimeKind::Pi.package(),
        LEGACY_PI_PACKAGE,
        RuntimeKind::OhMyPi.package(),
    ] {
        let relative = Path::new("node_modules").join(package).join("package.json");
        if let Some(parent) = executable.parent() {
            candidates.push(parent.join(&relative));
            if let Some(bun_root) = parent.parent() {
                candidates.push(bun_root.join("install").join("global").join(&relative));
            }
        }
    }
    if let Ok(target) = fs::canonicalize(executable)
        && let Some(package_root) = target.parent().and_then(Path::parent)
    {
        candidates.push(package_root.join("package.json"));
    }

    candidates.into_iter().find_map(|candidate| {
        let bytes = fs::read(&candidate).ok()?;
        let manifest = serde_json::from_slice::<serde_json::Value>(&bytes).ok()?;
        let kind = match manifest.get("name").and_then(serde_json::Value::as_str)? {
            PI_PACKAGE | LEGACY_PI_PACKAGE => RuntimeKind::Pi,
            OH_MY_PI_PACKAGE => RuntimeKind::OhMyPi,
            _ => return None,
        };
        Some((
            kind,
            Version::parse(manifest.get("version")?.as_str()?).ok()?,
            candidate.parent()?.to_path_buf(),
        ))
    })
}

/// The Pi releases this build was validated against: the RPC, session, login and updater surfaces
/// were checked on them. Every other Pi still runs, with a warning, adapting to what it supports.
pub const VALIDATED_PI_VERSIONS: &str = "0.80.x and 1.0–1.8";
/// The newest validated release line. Pi ships breaking changes in minor releases, so anything
/// later is flagged as unvalidated until a build is checked against it.
const NEWEST_VALIDATED_PI: Version = Version::new(1, 8, u64::MAX);
/// Pi 0.16 replaced the original `--rpc` mode with the JSON RPC protocol Pi Desktop speaks. Older
/// releases cannot be driven at all.
pub const MIN_RPC_PI_VERSION: Version = Version::new(0, 16, 0);

pub fn is_validated_version(version: &Version) -> bool {
    match version.major {
        0 => version.minor == 80,
        1 => version <= &NEWEST_VALIDATED_PI,
        _ => false,
    }
}

/// Why an untrusted project cannot run on a Pi without the project-trust flags.
pub const UNTRUSTED_NEEDS_TRUST_FLAGS: &str = "This Pi is older than 0.79 and always loads \
     project-local files, so it cannot keep an untrusted project's files out. Trust this project, \
     or update Pi to 0.79 or newer.";

/// The project-trust flag to launch Pi with, or none for a Pi that predates them. A Pi without the
/// flags always loads project-local files, so an untrusted project is refused instead.
pub fn trust_flag(features: PiFeatures, trusted: bool) -> AppResult<Option<&'static str>> {
    match (features.trust_flags, trusted) {
        (true, true) => Ok(Some("--approve")),
        (true, false) => Ok(Some("--no-approve")),
        (false, true) => Ok(None),
        (false, false) => Err(AppError::Message(UNTRUSTED_NEEDS_TRUST_FLAGS.into())),
    }
}

/// Protocol features that arrived in a known Pi release. Pi Desktop adapts to their absence
/// instead of refusing the release. An unknown version is assumed to be current.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PiFeatures {
    /// `--approve` / `--no-approve` project-trust flags (Pi 0.79). Older Pi rejects them as unknown
    /// options and always loads project-local files.
    pub trust_flags: bool,
    /// The `agent_settled` event (Pi 0.80.4). Older Pi ends a run with `agent_end` only.
    pub agent_settled: bool,
    /// `--extension` (Pi 0.35), used for MCP connectors and the browser tool.
    pub extension_flag: bool,
}

impl PiFeatures {
    pub const CURRENT: Self = Self {
        trust_flags: true,
        agent_settled: true,
        extension_flag: true,
    };

    pub fn for_version(version: Option<&Version>) -> Self {
        let Some(version) = version else {
            return Self::CURRENT;
        };
        // Ignore pre-release tags: a 0.80.4 beta already has what 0.80.4 has.
        let release = Version::new(version.major, version.minor, version.patch);
        Self {
            trust_flags: release >= Version::new(0, 79, 0),
            agent_settled: release >= Version::new(0, 80, 4),
            extension_flag: release >= Version::new(0, 35, 0),
        }
    }

    /// Features of the Pi behind an executable, without launching it: its package version, else
    /// the version the last diagnosis read from `--version`.
    pub fn for_executable(executable: &Path) -> Self {
        let version = installed_package(executable)
            .filter(|(kind, _)| *kind == RuntimeKind::Pi)
            .map(|(_, version)| version)
            .or_else(|| remembered_version(executable));
        Self::for_version(version.as_ref())
    }
}

/// The `--version` result of the last diagnosis, so starting a project never launches Pi twice.
static DIAGNOSED_VERSION: Mutex<Option<(PathBuf, Option<Version>)>> = Mutex::new(None);

fn remember_version(executable: &Path, version: Option<&Version>) {
    if let Ok(mut slot) = DIAGNOSED_VERSION.lock() {
        *slot = Some((executable.to_path_buf(), version.cloned()));
    }
}

fn remembered_version(executable: &Path) -> Option<Version> {
    DIAGNOSED_VERSION
        .lock()
        .ok()?
        .as_ref()
        .filter(|(path, _)| path == executable)
        .and_then(|(_, version)| version.clone())
}

pub fn command_for(path: &PathBuf) -> Command {
    let mut command = Command::new(path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

#[cfg(test)]
mod tests {
    use std::fs;

    use semver::Version;

    use super::{
        PiFeatures, RuntimeKind, installed_package, installed_pi, is_validated_version,
        parse_version_output, require_pi, runtime_kind, verdict,
    };

    #[test]
    fn marks_only_the_checked_releases_as_validated() {
        for validated in ["0.80.0", "0.80.10", "1.0.0", "1.5.2", "1.8.0", "1.8.9"] {
            assert!(
                is_validated_version(&Version::parse(validated).unwrap()),
                "{validated}"
            );
        }
        for unvalidated in ["0.79.9", "0.81.0", "0.87.1", "0.99.2", "1.9.0", "2.0.0"] {
            assert!(
                !is_validated_version(&Version::parse(unvalidated).unwrap()),
                "{unvalidated}"
            );
        }
    }

    #[test]
    fn detects_protocol_features_by_release() {
        let features =
            |version: &str| PiFeatures::for_version(Some(&Version::parse(version).unwrap()));
        assert_eq!(features("1.8.0"), PiFeatures::CURRENT);
        assert_eq!(features("2.3.0"), PiFeatures::CURRENT);
        assert_eq!(PiFeatures::for_version(None), PiFeatures::CURRENT);
        assert_eq!(features("0.80.4-beta.1"), PiFeatures::CURRENT);

        let early_080 = features("0.80.3");
        assert!(early_080.trust_flags && !early_080.agent_settled);
        let pre_trust = features("0.78.2");
        assert!(!pre_trust.trust_flags && !pre_trust.agent_settled && pre_trust.extension_flag);
        assert!(!features("0.34.0").extension_flag);
    }

    #[test]
    fn reads_the_old_package_name_but_never_updates_it_in_place() {
        let directory = tempfile::tempdir().unwrap();
        let executable = directory.path().join("pi.cmd");
        let package = directory
            .path()
            .join("node_modules/@mariozechner/pi-coding-agent/package.json");
        fs::create_dir_all(package.parent().unwrap()).unwrap();
        fs::write(&executable, "@echo off").unwrap();
        fs::write(
            package,
            r#"{"name":"@mariozechner/pi-coding-agent","version":"0.60.1"}"#,
        )
        .unwrap();

        assert_eq!(
            installed_package(&executable),
            Some((RuntimeKind::Pi, Version::parse("0.60.1").unwrap()))
        );
        assert_eq!(installed_pi(&executable), None);
        let features = PiFeatures::for_executable(&executable);
        assert!(!features.trust_flags && features.extension_flag);
    }

    #[test]
    fn reads_the_standard_global_install_without_launching_pi() {
        let directory = tempfile::tempdir().unwrap();
        let executable = directory.path().join("pi.cmd");
        let package = directory
            .path()
            .join("node_modules/@earendil-works/pi-coding-agent/package.json");
        fs::create_dir_all(package.parent().unwrap()).unwrap();
        fs::write(&executable, "@echo off").unwrap();
        fs::write(
            package,
            r#"{"name":"@earendil-works/pi-coding-agent","version":"0.80.10"}"#,
        )
        .unwrap();

        assert_eq!(
            installed_package(&executable),
            Some((RuntimeKind::Pi, Version::parse("0.80.10").unwrap()))
        );
        assert_eq!(runtime_kind(&executable), RuntimeKind::Pi);
    }

    #[test]
    fn recognizes_a_bun_global_oh_my_pi_install() {
        let directory = tempfile::tempdir().unwrap();
        let bin = directory.path().join("bin");
        let executable = bin.join("omp.exe");
        let package = directory
            .path()
            .join("install/global/node_modules/@oh-my-pi/pi-coding-agent/package.json");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(package.parent().unwrap()).unwrap();
        fs::write(&executable, b"MZ").unwrap();
        fs::write(
            package,
            r#"{"name":"@oh-my-pi/pi-coding-agent","version":"19.4.9"}"#,
        )
        .unwrap();

        assert_eq!(
            installed_package(&executable),
            Some((RuntimeKind::OhMyPi, Version::parse("19.4.9").unwrap()))
        );
        assert_eq!(runtime_kind(&executable), RuntimeKind::OhMyPi);
    }

    #[test]
    fn falls_back_to_the_executable_name_for_standalone_oh_my_pi() {
        let directory = tempfile::tempdir().unwrap();
        for name in ["omp.exe", "OMP.cmd", "oh-my-pi"] {
            assert_eq!(
                runtime_kind(&directory.path().join(name)),
                RuntimeKind::OhMyPi,
                "{name}"
            );
        }
        assert_eq!(
            runtime_kind(&directory.path().join("pi.exe")),
            RuntimeKind::Pi
        );
    }

    #[test]
    fn an_oh_my_pi_override_is_reported_but_never_spawned() {
        let directory = tempfile::tempdir().unwrap();
        let executable = directory.path().join("omp.exe");
        fs::write(&executable, b"MZ").unwrap();

        let error = require_pi(Some(executable)).unwrap_err().to_string();
        assert!(error.contains("oh-my-pi"));
        assert!(error.contains("--approve"));
        assert!(error.contains("agent_settled"));
    }

    #[test]
    fn parses_version_output_from_both_runtimes() {
        for (raw, expected) in [
            ("0.80.10", "0.80.10"),
            ("pi 0.80.10", "0.80.10"),
            ("v0.80.10\n", "0.80.10"),
            ("omp/19.4.9", "19.4.9"),
            ("omp v19.4.9 (bun 1.4.4)", "19.4.9"),
            ("@oh-my-pi/pi-coding-agent@19.4.9", "19.4.9"),
        ] {
            assert_eq!(
                parse_version_output(raw),
                Some(Version::parse(expected).unwrap()),
                "{raw}"
            );
        }
        assert_eq!(parse_version_output("omp"), None);
        assert_eq!(parse_version_output(""), None);
    }

    #[test]
    fn runs_every_rpc_capable_pi_and_warns_outside_the_validated_set() {
        let check = |version: &str| {
            verdict(
                RuntimeKind::Pi,
                Some(&Version::parse(version).unwrap()),
                true,
            )
        };

        for validated in ["0.80.10", "1.8.0"] {
            let verdict = check(validated);
            assert_eq!(verdict.status, "ready");
            assert!(verdict.usable && verdict.validated, "{validated}");
            assert_eq!(verdict.message, "Pi is ready.");
        }

        let newer = check("1.9.0");
        assert!(newer.usable && !newer.validated);
        assert!(
            newer.message.contains("Pi 1.9.0 is newer"),
            "{}",
            newer.message
        );

        let between = check("0.87.1");
        assert!(between.usable && !between.validated);
        assert!(
            !between.message.contains("With this version"),
            "{}",
            between.message
        );

        let old = check("0.70.0");
        assert!(old.usable && !old.validated);
        assert!(
            old.message.contains("untrusted projects cannot be opened"),
            "{}",
            old.message
        );
        assert!(old.message.contains("agent_end"), "{}", old.message);

        let ancient = check("0.15.9");
        assert_eq!(ancient.status, "unsupported_version");
        assert!(!ancient.usable);

        let unknown = verdict(RuntimeKind::Pi, None, true);
        assert!(unknown.usable && !unknown.validated);
        assert_eq!(verdict(RuntimeKind::Pi, None, false).status, "unavailable");

        let omp = verdict(
            RuntimeKind::OhMyPi,
            Some(&Version::parse("19.4.9").unwrap()),
            true,
        );
        assert_eq!(omp.status, "incompatible_runtime");
        assert!(!omp.usable);
        assert!(omp.message.starts_with("oh-my-pi 19.4.9 is installed"));
    }
}
