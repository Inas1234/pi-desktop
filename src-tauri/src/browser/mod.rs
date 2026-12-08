//! Built-in browser: a lazily created WebView2 child webview that the user
//! browses through the browser pane and that Pi can drive through the bundled
//! `desktop-browser` Pi extension.
//!
//! Ownership:
//! - [`bridge`] is a loopback-only, token-authenticated line protocol that the
//!   Pi extension uses. It is runtime-agnostic so it can be tested without a
//!   webview.
//! - `controller` (desktop builds only) owns the child webviews, page-load
//!   state, and the DevTools-protocol calls used for reading, screenshots, and
//!   input.
//!
//! Everything that crosses a boundary here is bounded: request and response
//! lines, page text, screenshot dimensions and bytes, selectors, typed text,
//! URLs, and the time each action may take.

pub mod bridge;
#[cfg(feature = "desktop")]
pub mod controller;

use std::{path::PathBuf, sync::OnceLock, time::Duration};

use serde::{Deserialize, Serialize};
use tauri::Url;

/// Largest URL accepted from the user or the agent.
pub const MAX_URL_CHARS: usize = 4_096;
/// Largest CSS selector accepted from the agent.
pub const MAX_SELECTOR_CHARS: usize = 1_000;
/// Largest text the agent may type in one call.
pub const MAX_TYPE_CHARS: usize = 10_000;
/// Default and hard cap for page text returned to the agent (characters).
pub const DEFAULT_PAGE_TEXT_CHARS: usize = 20_000;
pub const MAX_PAGE_TEXT_CHARS: usize = 50_000;
/// Screenshots are scaled so neither side exceeds this many device pixels.
pub const MAX_SCREENSHOT_DIMENSION: u32 = 1_280;
/// Base64 screenshot payloads above this size are re-encoded at lower quality
/// and rejected if they still do not fit.
pub const MAX_SCREENSHOT_BASE64_BYTES: usize = 2 * 1024 * 1024;
/// Open tabs are capped so an agent loop cannot spawn unbounded webviews.
pub const MAX_TABS: usize = 6;
/// Per-action time limits.
pub const NAVIGATION_TIMEOUT: Duration = Duration::from_secs(30);
pub const SCRIPT_TIMEOUT: Duration = Duration::from_secs(10);
pub const SCREENSHOT_TIMEOUT: Duration = Duration::from_secs(15);

/// Launch details handed to every Pi process spawned by the desktop app.
#[derive(Clone)]
pub struct AgentLaunch {
    pub extension: PathBuf,
    pub address: String,
    pub token: String,
}

impl std::fmt::Debug for AgentLaunch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentLaunch")
            .field("extension", &self.extension)
            .field("address", &self.address)
            .field("token", &"<redacted>")
            .finish()
    }
}

static AGENT_LAUNCH: OnceLock<AgentLaunch> = OnceLock::new();

/// Records the bridge once it is listening. Later calls are ignored.
pub fn set_agent_launch(launch: AgentLaunch) {
    let _ = AGENT_LAUNCH.set(launch);
}

/// The bridge launch details, when the browser bridge is running.
pub fn agent_launch() -> Option<&'static AgentLaunch> {
    AGENT_LAUNCH.get()
}

/// Node cannot always resolve `\\?\` verbatim paths, so pass a plain path.
pub fn strip_verbatim_prefix(path: &std::path::Path) -> PathBuf {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\UNC\") {
        Some(rest) => PathBuf::from(format!(r"\\{rest}")),
        None => PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text)),
    }
}

/// Environment variable names shared with the Pi extension.
pub const ENV_ADDRESS: &str = "PI_DESKTOP_BROWSER_ADDR";
pub const ENV_TOKEN: &str = "PI_DESKTOP_BROWSER_TOKEN";
pub const ENV_CLIENT: &str = "PI_DESKTOP_BROWSER_CLIENT";

/// Pane rectangle in logical (CSS) pixels relative to the main window's client area.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl BrowserBounds {
    /// Clamps untrusted bounds to finite, non-negative, window-sized values.
    pub fn sanitized(self) -> Self {
        fn clean(value: f64, max: f64) -> f64 {
            if value.is_finite() {
                value.clamp(0.0, max)
            } else {
                0.0
            }
        }
        const LIMIT: f64 = 16_384.0;
        Self {
            x: clean(self.x, LIMIT),
            y: clean(self.y, LIMIT),
            width: clean(self.width, LIMIT),
            height: clean(self.height, LIMIT),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabInfo {
    pub id: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct BrowserSnapshot {
    pub tabs: Vec<BrowserTabInfo>,
    pub active_tab_id: Option<String>,
}

/// Events pushed to the main window over a Tauri channel.
#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum BrowserEvent {
    State {
        snapshot: BrowserSnapshot,
    },
    Agent {
        active: bool,
        action: String,
        detail: Option<String>,
        client: Option<String>,
    },
    Notice {
        message: String,
    },
}

/// Commands the browser pane sends through `browser_command`.
#[derive(Debug, Clone, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum BrowserUiCommand {
    Navigate {
        url: String,
        tab_id: Option<String>,
    },
    NewTab {
        url: Option<String>,
    },
    SelectTab {
        tab_id: String,
    },
    CloseTab {
        tab_id: String,
    },
    Back,
    Forward,
    Reload,
    Stop,
    SetBounds {
        bounds: BrowserBounds,
        visible: bool,
    },
    CloseAll,
}

/// Actions the Pi extension may request over the loopback bridge.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AgentAction {
    Navigate {
        url: String,
        #[serde(default)]
        new_tab: bool,
    },
    Read {
        max_chars: Option<usize>,
        selector: Option<String>,
    },
    Screenshot,
    Click {
        selector: String,
    },
    Type {
        selector: String,
        text: String,
        #[serde(default)]
        submit: bool,
        #[serde(default)]
        clear: bool,
    },
    Tabs {
        op: TabOp,
        tab_id: Option<String>,
        url: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TabOp {
    List,
    New,
    Select,
    Close,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HistoryDirection {
    Back,
    Forward,
    Reload,
}

impl AgentAction {
    /// Short name shown in the "agent is browsing" indicator.
    pub fn label(&self) -> &'static str {
        match self {
            Self::Navigate { .. } => "navigate",
            Self::Read { .. } => "read",
            Self::Screenshot => "screenshot",
            Self::Click { .. } => "click",
            Self::Type { .. } => "type",
            Self::Tabs { .. } => "tabs",
        }
    }

    /// Non-secret one-line detail for the indicator.
    pub fn detail(&self) -> Option<String> {
        let text = match self {
            Self::Navigate { url, .. } => url.clone(),
            Self::Click { selector } | Self::Type { selector, .. } => selector.clone(),
            Self::Read {
                selector: Some(selector),
                ..
            } => selector.clone(),
            Self::Tabs { op, .. } => format!("{op:?}").to_lowercase(),
            _ => return None,
        };
        Some(truncate_chars(&text, 160).0)
    }

    /// Rejects oversized or malformed arguments before the webview is touched.
    pub fn validate(&self) -> Result<(), String> {
        match self {
            Self::Navigate { url, .. } => parse_agent_url(url).map(|_| ()),
            Self::Read {
                selector: Some(selector),
                ..
            } => check_selector(selector),
            Self::Click { selector } => check_selector(selector),
            Self::Type { selector, text, .. } => {
                check_selector(selector)?;
                if text.chars().count() > MAX_TYPE_CHARS {
                    return Err(format!("text is limited to {MAX_TYPE_CHARS} characters"));
                }
                Ok(())
            }
            Self::Tabs {
                op: TabOp::New,
                url: Some(url),
                ..
            } => parse_agent_url(url).map(|_| ()),
            Self::Tabs {
                op: TabOp::Select | TabOp::Close,
                tab_id,
                ..
            } if tab_id.as_deref().is_none_or(str::is_empty) => {
                Err("tabId is required for select and close".into())
            }
            _ => Ok(()),
        }
    }
}

fn check_selector(selector: &str) -> Result<(), String> {
    if selector.trim().is_empty() {
        return Err("selector must not be empty".into());
    }
    if selector.chars().count() > MAX_SELECTOR_CHARS {
        return Err(format!(
            "selector is limited to {MAX_SELECTOR_CHARS} characters"
        ));
    }
    Ok(())
}

/// Clamps the agent's requested page-text size.
pub fn page_text_limit(requested: Option<usize>) -> usize {
    requested
        .unwrap_or(DEFAULT_PAGE_TEXT_CHARS)
        .clamp(1, MAX_PAGE_TEXT_CHARS)
}

/// Truncates on a character boundary. Returns the text and whether it was cut.
pub fn truncate_chars(text: &str, limit: usize) -> (String, bool) {
    match text.char_indices().nth(limit) {
        Some((index, _)) => (text[..index].to_owned(), true),
        None => (text.to_owned(), false),
    }
}

/// Hosts that Tauri serves the app itself from on Windows, including the
/// artifacts panel's `pi-artifact` protocol. Child webviews must never load
/// them, because those origins are treated as local app content.
const RESERVED_HOSTS: &[&str] = &[
    "tauri.localhost",
    "ipc.localhost",
    "asset.localhost",
    "pi-artifact.localhost",
];

/// Whether a child webview may load this URL.
pub fn is_allowed_page(url: &Url) -> bool {
    match url.scheme() {
        "http" | "https" => !url
            .host_str()
            .map(|host| {
                let host = host.trim_end_matches('.').to_ascii_lowercase();
                RESERVED_HOSTS.contains(&host.as_str())
            })
            .unwrap_or(true),
        "about" => url.as_str() == "about:blank",
        _ => false,
    }
}

/// Agent URLs must be explicit absolute http(s) URLs.
pub fn parse_agent_url(input: &str) -> Result<Url, String> {
    let input = input.trim();
    if input.chars().count() > MAX_URL_CHARS {
        return Err(format!("URL is limited to {MAX_URL_CHARS} characters"));
    }
    let url = Url::parse(input).map_err(|_| format!("Not an absolute URL: {input}"))?;
    if !matches!(url.scheme(), "http" | "https") || !is_allowed_page(&url) {
        return Err("Only http and https pages can be opened".into());
    }
    Ok(url)
}

/// Turns address-bar input into a URL: explicit http(s) URLs pass through,
/// host-like input gets a scheme (http for local hosts), and anything else
/// becomes a web search.
pub fn normalize_user_url(input: &str) -> Result<Url, String> {
    let input = input.trim();
    if input.is_empty() {
        return Err("Enter an address".into());
    }
    if input.chars().count() > MAX_URL_CHARS {
        return Err(format!(
            "Addresses are limited to {MAX_URL_CHARS} characters"
        ));
    }
    if input.eq_ignore_ascii_case("about:blank") {
        return Url::parse("about:blank").map_err(|error| error.to_string());
    }
    let lower = input.to_ascii_lowercase();
    if let Some((scheme, _)) = lower.split_once("://") {
        if scheme == "http" || scheme == "https" {
            let url = Url::parse(input).map_err(|_| format!("Not a valid address: {input}"))?;
            return if is_allowed_page(&url) {
                Ok(url)
            } else {
                Err("This address cannot be opened in the browser pane".into())
            };
        }
        return Err("Only http and https pages can be opened".into());
    }
    if !input.contains(char::is_whitespace) {
        let host = lower
            .split(['/', '?', '#'])
            .next()
            .unwrap_or_default()
            .to_owned();
        let bare_host = host
            .strip_prefix('[')
            .and_then(|rest| rest.split_once(']').map(|(inner, _)| inner))
            .unwrap_or_else(|| host.rsplit_once(':').map_or(host.as_str(), |(h, _)| h));
        let is_local = bare_host == "localhost"
            || bare_host.ends_with(".localhost")
            || bare_host == "::1"
            || bare_host
                .parse::<std::net::Ipv4Addr>()
                .is_ok_and(|ip| ip.is_loopback() || ip.is_private() || ip.is_unspecified());
        let has_port = host
            .rsplit_once(':')
            .is_some_and(|(_, port)| !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()));
        if is_local || bare_host.contains('.') || has_port {
            let scheme = if is_local { "http" } else { "https" };
            if let Ok(url) = Url::parse(&format!("{scheme}://{input}")) {
                return if is_allowed_page(&url) {
                    Ok(url)
                } else {
                    Err("This address cannot be opened in the browser pane".into())
                };
            }
        }
    }
    let mut search = Url::parse("https://duckduckgo.com/").map_err(|error| error.to_string())?;
    search.query_pairs_mut().append_pair("q", input);
    Ok(search)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_address_bar_input() {
        assert_eq!(
            normalize_user_url("example.com").unwrap().as_str(),
            "https://example.com/"
        );
        assert_eq!(
            normalize_user_url("localhost:5173/app").unwrap().as_str(),
            "http://localhost:5173/app"
        );
        assert_eq!(
            normalize_user_url("127.0.0.1:8080").unwrap().as_str(),
            "http://127.0.0.1:8080/"
        );
        assert_eq!(
            normalize_user_url("https://Example.com/a?b=1")
                .unwrap()
                .as_str(),
            "https://example.com/a?b=1"
        );
        let search = normalize_user_url("rust webview2 docs").unwrap();
        assert_eq!(search.host_str(), Some("duckduckgo.com"));
        assert_eq!(search.query_pairs().next().unwrap().1, "rust webview2 docs");
    }

    #[test]
    fn rejects_non_web_and_app_origins() {
        assert!(normalize_user_url("file:///C:/Windows/win.ini").is_err());
        assert!(
            normalize_user_url("javascript:alert(1)")
                .is_ok_and(|url| url.host_str() == Some("duckduckgo.com"))
        );
        assert!(normalize_user_url("http://tauri.localhost/").is_err());
        assert!(normalize_user_url("ipc.localhost").is_err());
        assert!(parse_agent_url("http://asset.localhost/x").is_err());
        assert!(parse_agent_url("http://pi-artifact.localhost/x").is_err());
        assert!(parse_agent_url("data:text/html,hi").is_err());
        assert!(parse_agent_url("example.com").is_err());
        assert!(parse_agent_url("https://example.com").is_ok());
        assert!(is_allowed_page(&Url::parse("about:blank").unwrap()));
        assert!(!is_allowed_page(&Url::parse("about:config").unwrap()));
    }

    #[test]
    fn bounds_agent_arguments() {
        assert_eq!(page_text_limit(None), DEFAULT_PAGE_TEXT_CHARS);
        assert_eq!(page_text_limit(Some(0)), 1);
        assert_eq!(page_text_limit(Some(usize::MAX)), MAX_PAGE_TEXT_CHARS);
        let long_selector = "a".repeat(MAX_SELECTOR_CHARS + 1);
        assert!(
            AgentAction::Click {
                selector: long_selector
            }
            .validate()
            .is_err()
        );
        assert!(
            AgentAction::Type {
                selector: "#q".into(),
                text: "x".repeat(MAX_TYPE_CHARS + 1),
                submit: false,
                clear: false,
            }
            .validate()
            .is_err()
        );
        assert!(
            AgentAction::Navigate {
                url: format!("https://example.com/{}", "a".repeat(MAX_URL_CHARS)),
                new_tab: false
            }
            .validate()
            .is_err()
        );
        assert!(
            AgentAction::Tabs {
                op: TabOp::Close,
                tab_id: None,
                url: None
            }
            .validate()
            .is_err()
        );
    }

    #[test]
    fn strips_windows_verbatim_prefixes() {
        assert_eq!(
            strip_verbatim_prefix(std::path::Path::new(r"\\?\C:\Apps\ext\index.ts")),
            PathBuf::from(r"C:\Apps\ext\index.ts")
        );
        assert_eq!(
            strip_verbatim_prefix(std::path::Path::new(r"\\?\UNC\server\share\x.ts")),
            PathBuf::from(r"\\server\share\x.ts")
        );
    }

    #[test]
    fn truncates_on_character_boundaries() {
        assert_eq!(truncate_chars("héllo", 2), ("hé".into(), true));
        assert_eq!(truncate_chars("hi", 5), ("hi".into(), false));
    }

    #[test]
    fn sanitizes_untrusted_bounds() {
        let bounds = BrowserBounds {
            x: f64::NAN,
            y: -4.0,
            width: f64::INFINITY,
            height: 1e9,
        }
        .sanitized();
        assert_eq!(bounds.x, 0.0);
        assert_eq!(bounds.y, 0.0);
        assert_eq!(bounds.width, 0.0);
        assert_eq!(bounds.height, 16_384.0);
    }
}
