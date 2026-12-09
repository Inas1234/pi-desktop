use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

use semver::Version;

use crate::{
    error::{AppError, AppResult},
    models::PiEnvironmentReport,
};

const PI_PACKAGE: &str = "@earendil-works/pi-coding-agent";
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
                    node_path,
                    message: format!("{} was found but could not be started.", display_name(kind)),
                };
            }
        },
    };
    let (status, compatible, message) = verdict(kind, version.as_ref(), started);
    PiEnvironmentReport {
        status: status.into(),
        runtime: kind.id().into(),
        path: Some(path),
        version: version.map(|version| version.to_string()).or(raw),
        compatible,
        node_path,
        message,
    }
}

fn display_name(kind: RuntimeKind) -> &'static str {
    match kind {
        RuntimeKind::Pi => "Pi",
        RuntimeKind::OhMyPi => "oh-my-pi",
    }
}

/// Status, compatibility and user-facing message for a discovered runtime.
fn verdict(
    kind: RuntimeKind,
    version: Option<&Version>,
    started: bool,
) -> (&'static str, bool, String) {
    match kind {
        RuntimeKind::OhMyPi => ("incompatible_runtime", false, oh_my_pi_message(version)),
        RuntimeKind::Pi if !started => (
            "unavailable",
            false,
            "Pi was found, but its version check failed.".into(),
        ),
        RuntimeKind::Pi if version.is_some_and(is_compatible_version) => {
            ("ready", true, "Pi is ready.".into())
        }
        RuntimeKind::Pi => (
            "ready",
            false,
            version.map_or_else(
                || format!("Pi Desktop works with Pi {SUPPORTED_PI_VERSIONS}."),
                |version| {
                    format!("Pi Desktop works with Pi {SUPPORTED_PI_VERSIONS}, not Pi {version}.")
                },
            ),
        ),
    }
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
         {SUPPORTED_PI_VERSIONS} ({PI_PACKAGE}) alongside it, or choose pi.cmd in Settings."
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

/// The installed upstream Pi version and package folder (not oh-my-pi).
pub fn installed_pi(executable: &Path) -> Option<(Version, PathBuf)> {
    installed_package_root(executable)
        .filter(|(kind, _, _)| *kind == RuntimeKind::Pi)
        .map(|(_, version, root)| (version, root))
}

fn installed_package_root(executable: &Path) -> Option<(RuntimeKind, Version, PathBuf)> {
    let mut candidates = Vec::new();
    for kind in [RuntimeKind::Pi, RuntimeKind::OhMyPi] {
        let relative = Path::new("node_modules")
            .join(kind.package())
            .join("package.json");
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
            PI_PACKAGE => RuntimeKind::Pi,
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

/// The Pi releases this build drives, for messages and the updater: the 0.80 series, and Pi 1.x up
/// to the newest minor release whose RPC, session, login and updater surfaces were checked.
pub const SUPPORTED_PI_VERSIONS: &str = "0.80.x and 1.0–1.8";
/// The newest Pi 1.x minor release this build was validated against. A later minor release can
/// change the protocol (Pi ships breaking changes in minor releases), so it waits for a new build.
const NEWEST_VALIDATED_PI_1_MINOR: u64 = 8;

pub fn is_compatible_version(version: &Version) -> bool {
    match version.major {
        0 => version.minor == 80,
        1 => version.minor <= NEWEST_VALIDATED_PI_1_MINOR,
        _ => false,
    }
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
        RuntimeKind, installed_package, is_compatible_version, parse_version_output, require_pi,
        runtime_kind, verdict,
    };

    #[test]
    fn accepts_only_the_validated_pi_protocol_releases() {
        for supported in ["0.80.0", "0.80.10", "1.0.0", "1.5.2", "1.8.0", "1.8.9"] {
            assert!(
                is_compatible_version(&Version::parse(supported).unwrap()),
                "{supported}"
            );
        }
        // Between the two validated lines, and anything newer than the last validated minor.
        for unsupported in ["0.79.9", "0.81.0", "0.87.1", "0.99.2", "1.9.0", "2.0.0"] {
            assert!(
                !is_compatible_version(&Version::parse(unsupported).unwrap()),
                "{unsupported}"
            );
        }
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
    fn reports_runtime_specific_compatibility() {
        let pi = Version::parse("0.80.10").unwrap();
        let pi_one = Version::parse("1.8.0").unwrap();
        let newer_pi = Version::parse("1.9.0").unwrap();
        let old_pi = Version::parse("0.79.0").unwrap();
        let omp = Version::parse("19.4.9").unwrap();

        assert_eq!(verdict(RuntimeKind::Pi, Some(&pi), true).0, "ready");
        assert!(verdict(RuntimeKind::Pi, Some(&pi), true).1);
        assert!(verdict(RuntimeKind::Pi, Some(&pi_one), true).1);
        assert!(!verdict(RuntimeKind::Pi, Some(&old_pi), true).1);
        let (_, compatible, message) = verdict(RuntimeKind::Pi, Some(&newer_pi), true);
        assert!(!compatible);
        assert!(message.contains("not Pi 1.9.0"), "{message}");
        assert_eq!(verdict(RuntimeKind::Pi, None, false).0, "unavailable");

        let (status, compatible, message) = verdict(RuntimeKind::OhMyPi, Some(&omp), true);
        assert_eq!(status, "incompatible_runtime");
        assert!(!compatible);
        assert!(message.starts_with("oh-my-pi 19.4.9 is installed"));
    }
}
