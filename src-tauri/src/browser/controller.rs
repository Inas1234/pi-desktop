//! Desktop-only browser controller: owns the WebView2 child webviews.
//!
//! Locking rule: `inner` is a short synchronous lock and is never held while
//! calling a webview method, because those calls block on the main thread and
//! main-thread callbacks (page load, title) take the same lock.

use std::{sync::Arc, time::Duration};

use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, Url, Webview, WebviewBuilder, WebviewUrl,
    Wry,
    ipc::Channel,
    webview::{NewWindowResponse, PageLoadEvent},
};
use tokio::{
    sync::{Mutex as AsyncMutex, oneshot, watch},
    time::timeout,
};

use super::{
    AgentAction, BrowserBounds, BrowserEvent, BrowserSnapshot, BrowserTabInfo, BrowserUiCommand,
    HistoryDirection, MAX_SCREENSHOT_BASE64_BYTES, MAX_SCREENSHOT_DIMENSION, MAX_TABS,
    NAVIGATION_TIMEOUT, SCREENSHOT_TIMEOUT, SCRIPT_TIMEOUT, TabOp, bridge::AgentDriver,
    is_allowed_page, normalize_user_url, page_text_limit, parse_agent_url, truncate_chars,
};

const MAIN_WINDOW: &str = "main";
/// How long to wait after a click or Enter for a navigation to begin. Form
/// posts can take a while before WebView2 reports the navigation start.
const INTERACTION_SETTLE: Duration = Duration::from_millis(1_500);

struct Tab {
    id: String,
    label: String,
    url: String,
    title: String,
    loading: bool,
    loads: watch::Sender<u64>,
    starts: watch::Sender<u64>,
}

#[derive(Default)]
struct Inner {
    tabs: Vec<Tab>,
    active: Option<String>,
    bounds: Option<BrowserBounds>,
    visible: bool,
    next_id: u64,
}

pub struct BrowserController {
    app: AppHandle,
    inner: Mutex<Inner>,
    channel: RwLock<Option<Channel<BrowserEvent>>>,
    /// Serializes tab creation and removal.
    tab_ops: AsyncMutex<()>,
    /// Serializes agent actions so indicator state stays accurate.
    agent: AsyncMutex<()>,
}

type BrowserResult<T> = Result<T, String>;
/// One-shot reply slot shared between the DevTools callback and its error path.
type DevtoolsReply = Arc<Mutex<Option<oneshot::Sender<Result<String, String>>>>>;

impl BrowserController {
    pub fn new(app: AppHandle) -> Arc<Self> {
        Arc::new(Self {
            app,
            inner: Mutex::new(Inner {
                visible: true,
                ..Inner::default()
            }),
            channel: RwLock::new(None),
            tab_ops: AsyncMutex::new(()),
            agent: AsyncMutex::new(()),
        })
    }

    pub fn subscribe(&self, channel: Channel<BrowserEvent>) -> BrowserSnapshot {
        *self.channel.write() = Some(channel);
        self.snapshot()
    }

    pub fn snapshot(&self) -> BrowserSnapshot {
        let inner = self.inner.lock();
        BrowserSnapshot {
            tabs: inner
                .tabs
                .iter()
                .map(|tab| BrowserTabInfo {
                    id: tab.id.clone(),
                    url: tab.url.clone(),
                    title: tab.title.clone(),
                    loading: tab.loading,
                })
                .collect(),
            active_tab_id: inner.active.clone(),
        }
    }

    fn emit(&self, event: BrowserEvent) {
        if let Some(channel) = self.channel.read().as_ref() {
            let _ = channel.send(event);
        }
    }

    fn emit_state(&self) {
        self.emit(BrowserEvent::State {
            snapshot: self.snapshot(),
        });
    }

    fn webview(&self, label: &str) -> BrowserResult<Webview<Wry>> {
        self.app
            .get_webview(label)
            .ok_or_else(|| "The browser tab is no longer open".to_owned())
    }

    fn active_label(&self) -> Option<(String, String)> {
        let inner = self.inner.lock();
        let active = inner.active.as_ref()?;
        inner
            .tabs
            .iter()
            .find(|tab| &tab.id == active)
            .map(|tab| (tab.id.clone(), tab.label.clone()))
    }

    fn label_for(&self, tab_id: &str) -> Option<String> {
        self.inner
            .lock()
            .tabs
            .iter()
            .find(|tab| tab.id == tab_id)
            .map(|tab| tab.label.clone())
    }

    fn update_tab(&self, label: &str, update: impl FnOnce(&mut Tab)) {
        let changed = {
            let mut inner = self.inner.lock();
            match inner.tabs.iter_mut().find(|tab| tab.label == label) {
                Some(tab) => {
                    update(tab);
                    true
                }
                None => false,
            }
        };
        if changed {
            self.emit_state();
        }
    }

    fn load_receiver(&self, tab_id: &str) -> Option<watch::Receiver<u64>> {
        self.inner
            .lock()
            .tabs
            .iter()
            .find(|tab| tab.id == tab_id)
            .map(|tab| tab.loads.subscribe())
    }

    fn default_bounds(&self) -> BrowserBounds {
        let size = self.app.get_window(MAIN_WINDOW).and_then(|window| {
            let scale = window.scale_factor().ok()?;
            Some(window.inner_size().ok()?.to_logical::<f64>(scale))
        });
        let (width, height) = size.map_or((1180.0, 780.0), |size| (size.width, size.height));
        BrowserBounds {
            x: (width * 0.55).round(),
            y: 72.0,
            width: (width * 0.45).round(),
            height: (height - 72.0).max(0.0),
        }
    }

    /// Shows only the active tab, and only while the pane is visible.
    fn apply_visibility(&self) {
        let (labels, active, visible, bounds) = {
            let inner = self.inner.lock();
            let active = inner.active.as_ref().and_then(|id| {
                inner
                    .tabs
                    .iter()
                    .find(|tab| &tab.id == id)
                    .map(|tab| tab.label.clone())
            });
            (
                inner
                    .tabs
                    .iter()
                    .map(|tab| tab.label.clone())
                    .collect::<Vec<_>>(),
                active,
                inner.visible,
                inner.bounds,
            )
        };
        let has_area = bounds.is_none_or(|bounds| bounds.width >= 1.0 && bounds.height >= 1.0);
        for label in labels {
            let Some(webview) = self.app.get_webview(&label) else {
                continue;
            };
            if visible && has_area && Some(&label) == active.as_ref() {
                if let Some(bounds) = bounds {
                    let _ = webview.set_position(LogicalPosition::new(bounds.x, bounds.y));
                    let _ = webview.set_size(LogicalSize::new(bounds.width, bounds.height));
                }
                let _ = webview.show();
            } else {
                let _ = webview.hide();
            }
        }
    }

    async fn create_tab(self: &Arc<Self>, url: Url) -> BrowserResult<String> {
        let _guard = self.tab_ops.lock().await;
        let window = self
            .app
            .get_window(MAIN_WINDOW)
            .ok_or_else(|| "The main window is unavailable".to_owned())?;
        let (id, label, bounds) = {
            let mut inner = self.inner.lock();
            if inner.tabs.len() >= MAX_TABS {
                return Err(format!(
                    "The browser is limited to {MAX_TABS} tabs; close one first"
                ));
            }
            inner.next_id += 1;
            let id = format!("tab-{}", inner.next_id);
            let label = format!("browser-{}", inner.next_id);
            let (loads, _) = watch::channel(0);
            let (starts, _) = watch::channel(0);
            inner.tabs.push(Tab {
                id: id.clone(),
                label: label.clone(),
                url: url.to_string(),
                title: String::new(),
                loading: true,
                loads,
                starts,
            });
            (id, label, inner.bounds)
        };
        let bounds = bounds.unwrap_or_else(|| self.default_bounds());

        let load_controller = self.clone();
        let title_controller = self.clone();
        let popup_controller = self.clone();
        let popup_tab = id.clone();
        let builder = WebviewBuilder::new(&label, WebviewUrl::External(url))
            .on_page_load(move |webview, payload| {
                let url = payload.url().to_string();
                match payload.event() {
                    PageLoadEvent::Started => {
                        load_controller.update_tab(webview.label(), |tab| {
                            tab.loading = true;
                            tab.url = url;
                            tab.starts.send_modify(|count| *count += 1);
                        });
                    }
                    PageLoadEvent::Finished => {
                        load_controller.update_tab(webview.label(), |tab| {
                            tab.loading = false;
                            tab.url = url;
                            tab.loads.send_modify(|count| *count += 1);
                        });
                    }
                }
            })
            .on_document_title_changed(move |webview, title| {
                let title = truncate_chars(&title, 300).0;
                title_controller.update_tab(webview.label(), |tab| tab.title = title);
            })
            .on_navigation(is_allowed_page)
            .on_new_window(move |url, _features| {
                // Popups and target=_blank links open in the same tab.
                if is_allowed_page(&url) {
                    let controller = popup_controller.clone();
                    let tab = popup_tab.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Some(label) = controller.label_for(&tab)
                            && let Ok(webview) = controller.webview(&label)
                        {
                            let _ = webview.navigate(url);
                        }
                    });
                }
                NewWindowResponse::Deny
            })
            .on_download({
                let controller = self.clone();
                move |_webview, _event| {
                    controller.emit(BrowserEvent::Notice {
                        message: "Downloads are disabled in the browser pane. Open the page externally to download files.".into(),
                    });
                    false
                }
            });

        let created = window.add_child(
            builder,
            LogicalPosition::new(bounds.x, bounds.y),
            LogicalSize::new(bounds.width.max(1.0), bounds.height.max(1.0)),
        );
        if let Err(error) = created {
            self.inner.lock().tabs.retain(|tab| tab.id != id);
            self.emit_state();
            return Err(format!("Unable to open a browser tab: {error}"));
        }
        self.inner.lock().active = Some(id.clone());
        self.apply_visibility();
        self.emit_state();
        Ok(id)
    }

    async fn close_tab(&self, tab_id: &str) -> BrowserResult<()> {
        let _guard = self.tab_ops.lock().await;
        let label = {
            let mut inner = self.inner.lock();
            let index = inner
                .tabs
                .iter()
                .position(|tab| tab.id == tab_id)
                .ok_or_else(|| "That tab is not open".to_owned())?;
            let tab = inner.tabs.remove(index);
            if inner.active.as_deref() == Some(tab_id) {
                inner.active = inner
                    .tabs
                    .get(index.min(inner.tabs.len().saturating_sub(1)))
                    .map(|tab| tab.id.clone());
            }
            tab.label
        };
        if let Some(webview) = self.app.get_webview(&label) {
            let _ = webview.close();
        }
        self.apply_visibility();
        self.emit_state();
        Ok(())
    }

    /// Destroys every child webview so a closed pane holds no browser memory.
    pub async fn close_all(&self) {
        let _guard = self.tab_ops.lock().await;
        let labels = {
            let mut inner = self.inner.lock();
            inner.active = None;
            inner
                .tabs
                .drain(..)
                .map(|tab| tab.label)
                .collect::<Vec<_>>()
        };
        for label in labels {
            if let Some(webview) = self.app.get_webview(&label) {
                let _ = webview.close();
            }
        }
        self.emit_state();
    }

    fn select_tab(&self, tab_id: &str) -> BrowserResult<()> {
        {
            let mut inner = self.inner.lock();
            if !inner.tabs.iter().any(|tab| tab.id == tab_id) {
                return Err("That tab is not open".into());
            }
            inner.active = Some(tab_id.to_owned());
        }
        self.apply_visibility();
        self.emit_state();
        Ok(())
    }

    /// Navigates a tab (or opens one) and waits for the load to finish.
    async fn navigate(
        self: &Arc<Self>,
        url: Url,
        tab_id: Option<String>,
        new_tab: bool,
        wait: bool,
    ) -> BrowserResult<(String, bool)> {
        let target = if new_tab {
            None
        } else {
            match tab_id {
                Some(id) => Some((
                    id.clone(),
                    self.label_for(&id)
                        .ok_or_else(|| "That tab is not open".to_owned())?,
                )),
                None => self.active_label(),
            }
        };
        let Some((id, label)) = target else {
            let id = self.create_tab(url).await?;
            let loaded = !wait || self.wait_for_load(&id, 0, NAVIGATION_TIMEOUT).await;
            return Ok((id, loaded));
        };
        let since = self
            .load_receiver(&id)
            .map(|receiver| *receiver.borrow())
            .unwrap_or_default();
        self.webview(&label)?
            .navigate(url)
            .map_err(|error| format!("Navigation failed: {error}"))?;
        let loaded = !wait || self.wait_for_load(&id, since, NAVIGATION_TIMEOUT).await;
        Ok((id, loaded))
    }

    async fn wait_for_load(&self, tab_id: &str, since: u64, limit: Duration) -> bool {
        let Some(mut receiver) = self.load_receiver(tab_id) else {
            return false;
        };
        matches!(
            timeout(limit, receiver.wait_for(|count| *count > since)).await,
            Ok(Ok(_))
        )
    }

    /// Load counters (started, finished) used to detect navigations an
    /// interaction triggers.
    fn load_marks(&self, tab_id: &str) -> (u64, u64) {
        self.inner
            .lock()
            .tabs
            .iter()
            .find(|tab| tab.id == tab_id)
            .map(|tab| (*tab.starts.borrow(), *tab.loads.borrow()))
            .unwrap_or_default()
    }

    /// After a click or key press, waits briefly for a navigation to start
    /// and, if one did, for it to finish.
    async fn settle(&self, tab_id: &str, (started, finished): (u64, u64)) {
        let Some(mut starts) = self
            .inner
            .lock()
            .tabs
            .iter()
            .find(|tab| tab.id == tab_id)
            .map(|tab| tab.starts.subscribe())
        else {
            return;
        };
        let navigated = matches!(
            timeout(
                INTERACTION_SETTLE,
                starts.wait_for(|count| *count > started)
            )
            .await,
            Ok(Ok(_))
        );
        if navigated {
            self.wait_for_load(tab_id, finished, NAVIGATION_TIMEOUT)
                .await;
        }
    }

    fn history(&self, direction: HistoryDirection) -> BrowserResult<()> {
        let (_, label) = self
            .active_label()
            .ok_or_else(|| "No browser tab is open".to_owned())?;
        let webview = self.webview(&label)?;
        let result = match direction {
            HistoryDirection::Back => webview.eval("history.back()"),
            HistoryDirection::Forward => webview.eval("history.forward()"),
            HistoryDirection::Reload => webview.reload(),
        };
        result.map_err(|error| error.to_string())
    }

    pub async fn handle_ui(
        self: &Arc<Self>,
        command: BrowserUiCommand,
    ) -> BrowserResult<BrowserSnapshot> {
        match command {
            BrowserUiCommand::Navigate { url, tab_id } => {
                let url = normalize_user_url(&url)?;
                self.navigate(url, tab_id, false, false).await?;
            }
            BrowserUiCommand::NewTab { url } => {
                let url = match url.as_deref().map(str::trim).filter(|url| !url.is_empty()) {
                    Some(url) => normalize_user_url(url)?,
                    None => Url::parse("about:blank").map_err(|error| error.to_string())?,
                };
                self.create_tab(url).await?;
            }
            BrowserUiCommand::SelectTab { tab_id } => self.select_tab(&tab_id)?,
            BrowserUiCommand::CloseTab { tab_id } => self.close_tab(&tab_id).await?,
            BrowserUiCommand::Back => self.history(HistoryDirection::Back)?,
            BrowserUiCommand::Forward => self.history(HistoryDirection::Forward)?,
            BrowserUiCommand::Reload => self.history(HistoryDirection::Reload)?,
            BrowserUiCommand::Stop => {
                if let Some((_, label)) = self.active_label() {
                    let _ = self.webview(&label)?.eval("window.stop()");
                }
            }
            BrowserUiCommand::SetBounds { bounds, visible } => {
                {
                    let mut inner = self.inner.lock();
                    inner.bounds = Some(bounds.sanitized());
                    inner.visible = visible;
                }
                self.apply_visibility();
            }
            BrowserUiCommand::CloseAll => self.close_all().await,
        }
        Ok(self.snapshot())
    }

    // ---- DevTools protocol ----------------------------------------------

    async fn cdp(
        &self,
        label: &str,
        method: &str,
        params: Value,
        limit: Duration,
    ) -> BrowserResult<Value> {
        let webview = self.webview(label)?;
        let (sender, receiver) = oneshot::channel::<Result<String, String>>();
        let sender = Arc::new(Mutex::new(Some(sender)));
        let method_name = method.to_owned();
        let params = params.to_string();
        let failure = sender.clone();
        webview
            .with_webview(move |platform| {
                if let Err(error) = call_devtools(&platform, &method_name, &params, sender)
                    && let Some(sender) = failure.lock().take()
                {
                    let _ = sender.send(Err(error));
                }
            })
            .map_err(|error| error.to_string())?;
        let json = match timeout(limit, receiver).await {
            Ok(Ok(result)) => result?,
            Ok(Err(_)) => return Err("The browser tab closed during the action".into()),
            Err(_) => return Err(format!("{method} timed out")),
        };
        let value: Value = serde_json::from_str(&json).unwrap_or(Value::Null);
        if let Some(message) = value.get("message").and_then(Value::as_str)
            && value.get("code").is_some()
        {
            return Err(format!("{method} failed: {message}"));
        }
        Ok(value)
    }

    /// Evaluates an expression in the page and returns its JSON value.
    async fn evaluate(&self, label: &str, expression: &str) -> BrowserResult<Value> {
        let response = self
            .cdp(
                label,
                "Runtime.evaluate",
                json!({
                    "expression": expression,
                    "returnByValue": true,
                    "awaitPromise": true,
                    "userGesture": true,
                }),
                SCRIPT_TIMEOUT,
            )
            .await?;
        if let Some(details) = response.get("exceptionDetails") {
            let message = details
                .pointer("/exception/description")
                .or_else(|| details.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("Script error");
            return Err(truncate_chars(message, 500).0);
        }
        let value = response
            .pointer("/result/value")
            .cloned()
            .unwrap_or(Value::Null);
        if let Some(error) = value.get("error").and_then(Value::as_str) {
            return Err(error.to_owned());
        }
        Ok(value)
    }

    fn require_active(&self) -> BrowserResult<(String, String)> {
        self.active_label()
            .ok_or_else(|| "No browser tab is open. Call browser_navigate first.".to_owned())
    }

    fn page_summary(&self, tab_id: &str) -> Value {
        let inner = self.inner.lock();
        inner
            .tabs
            .iter()
            .find(|tab| tab.id == tab_id)
            .map(|tab| {
                json!({
                    "tabId": tab.id,
                    "url": tab.url,
                    "title": tab.title,
                    "loading": tab.loading,
                })
            })
            .unwrap_or(Value::Null)
    }

    async fn agent_read(
        &self,
        max_chars: Option<usize>,
        selector: Option<String>,
    ) -> BrowserResult<Value> {
        let (id, label) = self.require_active()?;
        let limit = page_text_limit(max_chars);
        let script = format!(
            r#"(() => {{
  const selector = {selector};
  const root = selector ? document.querySelector(selector) : (document.body || document.documentElement);
  if (!root) return {{ error: "No element matches the selector " + selector }};
  const text = String(root.innerText ?? root.textContent ?? "").replace(/\n{{3,}}/g, "\n\n").trim();
  const links = selector ? [] : Array.from(document.links).slice(0, 40).map((link) => ({{
    text: String(link.innerText || link.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 80),
    href: String(link.href).slice(0, 300),
  }})).filter((link) => link.href.startsWith("http"));
  return {{ url: location.href, title: document.title, text: text.slice(0, {slice}), total: text.length, links }};
}})()"#,
            selector = serde_json::to_string(&selector).unwrap_or_else(|_| "null".into()),
            slice = limit.saturating_mul(2),
        );
        let mut value = self.evaluate(&label, &script).await?;
        let text = value
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let (text, cut) = truncate_chars(text, limit);
        let total = value.get("total").and_then(Value::as_u64).unwrap_or(0);
        let truncated = cut || total > limit as u64;
        if let Some(object) = value.as_object_mut() {
            object.insert("text".into(), Value::String(text));
            object.insert("truncated".into(), Value::Bool(truncated));
            object.insert("tabId".into(), Value::String(id));
        }
        Ok(value)
    }

    async fn agent_screenshot(&self) -> BrowserResult<Value> {
        let (id, label) = self.require_active()?;
        if !self.inner.lock().visible {
            return Err("The browser pane is covered by a dialog; close it and try again".into());
        }
        let viewport = self
            .evaluate(
                &label,
                "({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio || 1, x: visualViewport ? visualViewport.pageLeft : scrollX, y: visualViewport ? visualViewport.pageTop : scrollY })",
            )
            .await?;
        let width = viewport["w"].as_f64().unwrap_or(0.0).max(1.0);
        let height = viewport["h"].as_f64().unwrap_or(0.0).max(1.0);
        let ratio = viewport["dpr"].as_f64().unwrap_or(1.0).clamp(0.25, 8.0);
        let mut scale =
            (f64::from(MAX_SCREENSHOT_DIMENSION) / (width.max(height) * ratio)).min(1.0);
        let mut quality = 70;
        for _ in 0..3 {
            let response = self
                .cdp(
                    &label,
                    "Page.captureScreenshot",
                    json!({
                        "format": "jpeg",
                        "quality": quality,
                        "captureBeyondViewport": false,
                        "clip": {
                            "x": viewport["x"].as_f64().unwrap_or(0.0),
                            "y": viewport["y"].as_f64().unwrap_or(0.0),
                            "width": width,
                            "height": height,
                            "scale": scale,
                        },
                    }),
                    SCREENSHOT_TIMEOUT,
                )
                .await?;
            let data = response
                .get("data")
                .and_then(Value::as_str)
                .ok_or_else(|| "The page did not return a screenshot".to_owned())?;
            if data.len() <= MAX_SCREENSHOT_BASE64_BYTES {
                let mut summary = self.page_summary(&id);
                if let Some(object) = summary.as_object_mut() {
                    object.insert("mimeType".into(), json!("image/jpeg"));
                    object.insert("data".into(), json!(data));
                    object.insert("width".into(), json!((width * ratio * scale).round()));
                    object.insert("height".into(), json!((height * ratio * scale).round()));
                }
                return Ok(summary);
            }
            quality = (quality - 25).max(30);
            scale *= 0.7;
        }
        Err("The screenshot was too large to return".into())
    }

    async fn agent_click(&self, selector: &str) -> BrowserResult<Value> {
        let (id, label) = self.require_active()?;
        let since = self.load_marks(&id);
        let script = format!(
            r#"(() => {{
  const selector = {selector};
  const element = document.querySelector(selector);
  if (!element) return {{ error: "No element matches the selector " + selector }};
  element.scrollIntoView({{ block: "center", inline: "center" }});
  const rect = element.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const visible = rect.width > 0 && rect.height > 0 && x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight;
  const hit = visible ? document.elementFromPoint(x, y) : null;
  const reachable = Boolean(hit && (hit === element || element.contains(hit)));
  if (!reachable) element.click();
  const text = String(element.innerText || element.value || element.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 80);
  return {{ x, y, reachable, tag: element.tagName.toLowerCase(), text }};
}})()"#,
            selector = serde_json::to_string(selector).unwrap_or_default(),
        );
        let target = self.evaluate(&label, &script).await?;
        if target["reachable"].as_bool() == Some(true) {
            let x = target["x"].as_f64().unwrap_or(0.0);
            let y = target["y"].as_f64().unwrap_or(0.0);
            for kind in ["mouseMoved", "mousePressed", "mouseReleased"] {
                self.cdp(
                    &label,
                    "Input.dispatchMouseEvent",
                    json!({ "type": kind, "x": x, "y": y, "button": "left", "clickCount": 1 }),
                    SCRIPT_TIMEOUT,
                )
                .await?;
            }
        }
        self.settle(&id, since).await;
        let mut summary = self.page_summary(&id);
        if let Some(object) = summary.as_object_mut() {
            object.insert(
                "clicked".into(),
                json!({ "tag": target["tag"], "text": target["text"] }),
            );
        }
        Ok(summary)
    }

    async fn agent_type(
        &self,
        selector: &str,
        text: &str,
        submit: bool,
        clear: bool,
    ) -> BrowserResult<Value> {
        let (id, label) = self.require_active()?;
        let since = self.load_marks(&id);
        let script = format!(
            r#"(() => {{
  const selector = {selector};
  const element = document.querySelector(selector);
  if (!element) return {{ error: "No element matches the selector " + selector }};
  element.scrollIntoView({{ block: "center" }});
  element.focus();
  if (document.activeElement !== element && !element.contains(document.activeElement)) return {{ error: "The element cannot receive text" }};
  if ({clear}) {{
    if (typeof element.select === "function") element.select();
    else document.getSelection()?.selectAllChildren(element);
  }}
  return {{ tag: element.tagName.toLowerCase() }};
}})()"#,
            selector = serde_json::to_string(selector).unwrap_or_default(),
        );
        let target = self.evaluate(&label, &script).await?;
        if !text.is_empty() {
            self.cdp(
                &label,
                "Input.insertText",
                json!({ "text": text }),
                SCRIPT_TIMEOUT,
            )
            .await?;
        }
        if submit {
            for kind in ["keyDown", "keyUp"] {
                self.cdp(
                    &label,
                    "Input.dispatchKeyEvent",
                    json!({
                        "type": kind,
                        "key": "Enter",
                        "code": "Enter",
                        "windowsVirtualKeyCode": 13,
                        "nativeVirtualKeyCode": 13,
                        "text": if kind == "keyDown" { "\r" } else { "" },
                    }),
                    SCRIPT_TIMEOUT,
                )
                .await?;
            }
            self.settle(&id, since).await;
        }
        let mut summary = self.page_summary(&id);
        if let Some(object) = summary.as_object_mut() {
            object.insert("typedChars".into(), json!(text.chars().count()));
            object.insert("tag".into(), target["tag"].clone());
            object.insert("submitted".into(), json!(submit));
        }
        Ok(summary)
    }

    async fn agent_tabs(
        self: &Arc<Self>,
        op: TabOp,
        tab_id: Option<String>,
        url: Option<String>,
    ) -> BrowserResult<Value> {
        match op {
            TabOp::List => {}
            TabOp::New => {
                let url = match url {
                    Some(url) => parse_agent_url(&url)?,
                    None => Url::parse("about:blank").map_err(|error| error.to_string())?,
                };
                let blank = url.as_str() == "about:blank";
                let id = self.create_tab(url).await?;
                if !blank {
                    self.wait_for_load(&id, 0, NAVIGATION_TIMEOUT).await;
                }
            }
            TabOp::Select => self.select_tab(tab_id.as_deref().unwrap_or_default())?,
            TabOp::Close => {
                self.close_tab(tab_id.as_deref().unwrap_or_default())
                    .await?
            }
        }
        Ok(serde_json::to_value(self.snapshot()).unwrap_or(Value::Null))
    }

    async fn run_agent(self: &Arc<Self>, action: AgentAction) -> BrowserResult<Value> {
        match action {
            AgentAction::Navigate { url, new_tab } => {
                let url = parse_agent_url(&url)?;
                let (id, loaded) = self.navigate(url, None, new_tab, true).await?;
                let mut summary = self.page_summary(&id);
                if let Some(object) = summary.as_object_mut() {
                    object.insert("loaded".into(), json!(loaded));
                }
                Ok(summary)
            }
            AgentAction::Read {
                max_chars,
                selector,
            } => self.agent_read(max_chars, selector).await,
            AgentAction::Screenshot => self.agent_screenshot().await,
            AgentAction::Click { selector } => self.agent_click(&selector).await,
            AgentAction::Type {
                selector,
                text,
                submit,
                clear,
            } => self.agent_type(&selector, &text, submit, clear).await,
            AgentAction::Tabs { op, tab_id, url } => self.agent_tabs(op, tab_id, url).await,
        }
    }
}

/// Thin newtype so the bridge can hold the controller behind an `Arc`.
pub struct AgentBrowser(pub Arc<BrowserController>);

impl AgentDriver for AgentBrowser {
    async fn execute(&self, action: AgentAction, client: Option<String>) -> Result<Value, String> {
        let controller = &self.0;
        let _turn = controller.agent.lock().await;
        let label = action.label().to_owned();
        controller.emit(BrowserEvent::Agent {
            active: true,
            action: label.clone(),
            detail: action.detail(),
            client: client.clone(),
        });
        let result = controller.run_agent(action).await;
        controller.emit(BrowserEvent::Agent {
            active: false,
            action: label,
            detail: None,
            client,
        });
        result
    }
}

#[cfg(windows)]
fn call_devtools(
    platform: &tauri::webview::PlatformWebview,
    method: &str,
    params: &str,
    sender: DevtoolsReply,
) -> Result<(), String> {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows_core::HSTRING;

    let handler =
        CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |result, json| {
            if let Some(sender) = sender.lock().take() {
                let _ = sender.send(match result {
                    Ok(()) => Ok(json),
                    Err(error) => {
                        let detail: Value = serde_json::from_str(&json).unwrap_or(Value::Null);
                        Err(detail
                            .get("message")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                            .unwrap_or_else(|| error.message()))
                    }
                });
            }
            Ok(())
        }));
    // SAFETY: called on the webview's UI thread by `with_webview`; the COM
    // objects are owned by WebView2 and outlive this call.
    unsafe {
        let core = platform
            .controller()
            .CoreWebView2()
            .map_err(|error| error.message())?;
        core.CallDevToolsProtocolMethod(&HSTRING::from(method), &HSTRING::from(params), &handler)
            .map_err(|error| error.message())
    }
}

#[cfg(not(windows))]
fn call_devtools(
    _platform: &tauri::webview::PlatformWebview,
    _method: &str,
    _params: &str,
    _sender: DevtoolsReply,
) -> Result<(), String> {
    Err("Agent browser control requires Windows (WebView2)".into())
}
