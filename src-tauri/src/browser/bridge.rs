//! Loopback bridge between the bundled Pi extension and the browser controller.
//!
//! Protocol: one request per TCP connection. The client writes one JSON line
//! `{"token": "...", "client": "...", "action": {"type": "...", ...}}` and the
//! server answers with one JSON line `{"ok": true, "result": ...}` or
//! `{"ok": false, "error": "..."}` before closing the connection.
//!
//! Security:
//! - the listener binds to 127.0.0.1 only, on an OS-assigned port;
//! - every request must carry the random per-launch token, compared in
//!   constant time; the token is only handed to Pi processes the app spawns;
//! - HTTP requests (what a web page could send to a loopback port) are not
//!   valid requests and are rejected without reaching the browser;
//! - request lines, concurrent connections, and read time are bounded.

use std::{future::Future, net::SocketAddr, sync::Arc, time::Duration};

use serde::Deserialize;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::Semaphore,
    time::timeout,
};
use uuid::Uuid;

use super::AgentAction;

/// Largest accepted request line, including the trailing LF.
pub const MAX_REQUEST_BYTES: usize = 64 * 1024;
/// Time a client has to send its request line.
pub const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(5);
/// Upper bound on any single action, as a backstop for the per-action limits.
pub const ACTION_TIMEOUT: Duration = Duration::from_secs(60);
/// Simultaneous connections; extra connections are closed immediately.
pub const MAX_CONNECTIONS: usize = 8;
const MAX_CLIENT_CHARS: usize = 128;

/// Executes authenticated agent actions.
pub trait AgentDriver: Send + Sync + 'static {
    fn execute(
        &self,
        action: AgentAction,
        client: Option<String>,
    ) -> impl Future<Output = Result<Value, String>> + Send;
}

/// A fresh random token for one app launch (two v4 UUIDs: 244 random bits).
pub fn generate_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

/// Constant-time token comparison.
pub fn token_matches(expected: &str, provided: &str) -> bool {
    let expected = expected.as_bytes();
    let provided = provided.as_bytes();
    let mut difference = expected.len() ^ provided.len();
    for (index, byte) in expected.iter().enumerate() {
        let other = provided.get(index).copied().unwrap_or(0);
        difference |= usize::from(byte ^ other);
    }
    difference == 0 && !expected.is_empty()
}

#[derive(Deserialize)]
struct Envelope {
    token: String,
    client: Option<String>,
    action: Value,
}

/// Parses and authenticates one request line.
fn parse_request(token: &str, line: &[u8]) -> Result<(AgentAction, Option<String>), String> {
    let envelope: Envelope =
        serde_json::from_slice(line).map_err(|_| "malformed request".to_owned())?;
    if !token_matches(token, &envelope.token) {
        return Err("unauthorized".into());
    }
    let action: AgentAction = serde_json::from_value(envelope.action)
        .map_err(|error| format!("invalid action: {error}"))?;
    action.validate()?;
    let client = envelope
        .client
        .filter(|value| !value.is_empty())
        .map(|value| super::truncate_chars(&value, MAX_CLIENT_CHARS).0);
    Ok((action, client))
}

/// Reads one LF-terminated line of at most `MAX_REQUEST_BYTES`.
async fn read_request_line(stream: &mut TcpStream) -> Result<Vec<u8>, String> {
    let mut buffer = Vec::with_capacity(1024);
    let mut chunk = [0_u8; 4096];
    loop {
        let read = stream
            .read(&mut chunk)
            .await
            .map_err(|_| "read failed".to_owned())?;
        if read == 0 {
            return Err("connection closed before a request".into());
        }
        if let Some(position) = chunk[..read].iter().position(|byte| *byte == b'\n') {
            if buffer.len() + position + 1 > MAX_REQUEST_BYTES {
                return Err("request too large".into());
            }
            buffer.extend_from_slice(&chunk[..position]);
            if buffer.last() == Some(&b'\r') {
                buffer.pop();
            }
            return Ok(buffer);
        }
        if buffer.len() + read >= MAX_REQUEST_BYTES {
            return Err("request too large".into());
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
}

async fn write_response(stream: &mut TcpStream, response: &Value) {
    let mut bytes = serde_json::to_vec(response)
        .unwrap_or_else(|_| br#"{"ok":false,"error":"response could not be encoded"}"#.to_vec());
    bytes.push(b'\n');
    let _ = stream.write_all(&bytes).await;
    let _ = stream.shutdown().await;
}

async fn handle_connection<D: AgentDriver>(mut stream: TcpStream, token: Arc<str>, driver: Arc<D>) {
    let line = match timeout(REQUEST_READ_TIMEOUT, read_request_line(&mut stream)).await {
        Ok(Ok(line)) => line,
        Ok(Err(error)) => {
            write_response(&mut stream, &json!({ "ok": false, "error": error })).await;
            return;
        }
        Err(_) => {
            write_response(
                &mut stream,
                &json!({ "ok": false, "error": "request timed out" }),
            )
            .await;
            return;
        }
    };
    let response = match parse_request(&token, &line) {
        Ok((action, client)) => {
            match timeout(ACTION_TIMEOUT, driver.execute(action, client)).await {
                Ok(Ok(result)) => json!({ "ok": true, "result": result }),
                Ok(Err(error)) => json!({ "ok": false, "error": error }),
                Err(_) => json!({ "ok": false, "error": "browser action timed out" }),
            }
        }
        Err(error) => json!({ "ok": false, "error": error }),
    };
    write_response(&mut stream, &response).await;
}

/// A bound bridge listener. Call [`Bridge::serve`] to accept connections.
pub struct Bridge {
    listener: TcpListener,
    token: Arc<str>,
}

impl Bridge {
    /// Binds 127.0.0.1 on an OS-assigned port with a fresh token.
    pub async fn bind() -> std::io::Result<Self> {
        Self::bind_with_token(generate_token()).await
    }

    pub async fn bind_with_token(token: String) -> std::io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        Ok(Self {
            listener,
            token: token.into(),
        })
    }

    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    /// Accepts connections until the runtime shuts down. Idle cost is one
    /// pending `accept`.
    pub async fn serve<D: AgentDriver>(self, driver: Arc<D>) {
        let permits = Arc::new(Semaphore::new(MAX_CONNECTIONS));
        loop {
            let Ok((stream, peer)) = self.listener.accept().await else {
                // Persistent accept errors (for example handle exhaustion) must not spin.
                tokio::time::sleep(Duration::from_millis(250)).await;
                continue;
            };
            if !peer.ip().is_loopback() {
                continue;
            }
            let Ok(permit) = permits.clone().try_acquire_owned() else {
                drop(stream);
                continue;
            };
            let token = self.token.clone();
            let driver = driver.clone();
            tokio::spawn(async move {
                handle_connection(stream, token, driver).await;
                drop(permit);
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tokio::io::AsyncBufReadExt;

    use super::*;

    struct FakeDriver {
        calls: AtomicUsize,
    }

    impl AgentDriver for FakeDriver {
        async fn execute(
            &self,
            action: AgentAction,
            client: Option<String>,
        ) -> Result<Value, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(json!({ "action": action.label(), "client": client }))
        }
    }

    async fn start() -> (SocketAddr, String, Arc<FakeDriver>) {
        let bridge = Bridge::bind().await.unwrap();
        let address = bridge.local_addr().unwrap();
        let token = bridge.token().to_owned();
        let driver = Arc::new(FakeDriver {
            calls: AtomicUsize::new(0),
        });
        tokio::spawn(bridge.serve(driver.clone()));
        (address, token, driver)
    }

    async fn send(address: SocketAddr, payload: &[u8]) -> Value {
        let mut stream = TcpStream::connect(address).await.unwrap();
        stream.write_all(payload).await.unwrap();
        let mut reader = tokio::io::BufReader::new(stream);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        serde_json::from_str(&line).unwrap()
    }

    #[tokio::test]
    async fn binds_only_to_loopback() {
        let bridge = Bridge::bind().await.unwrap();
        assert!(bridge.local_addr().unwrap().ip().is_loopback());
        assert_eq!(bridge.token().len(), 64);
        assert_ne!(bridge.token(), generate_token());
    }

    #[tokio::test]
    async fn executes_authenticated_requests() {
        let (address, token, driver) = start().await;
        let request = format!(
            "{}\n",
            json!({ "token": token, "client": "project-1", "action": { "type": "navigate", "url": "https://example.com" } })
        );
        let response = send(address, request.as_bytes()).await;
        assert_eq!(response["ok"], true);
        assert_eq!(response["result"]["action"], "navigate");
        assert_eq!(response["result"]["client"], "project-1");
        assert_eq!(driver.calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn rejects_missing_wrong_and_truncated_tokens() {
        let (address, token, driver) = start().await;
        for candidate in ["", "nope", &token[..token.len() - 1], &format!("{token}x")] {
            let request = format!(
                "{}\n",
                json!({ "token": candidate, "action": { "type": "screenshot" } })
            );
            let response = send(address, request.as_bytes()).await;
            assert_eq!(response["ok"], false);
            assert_eq!(response["error"], "unauthorized");
        }
        let response = send(address, b"{\"action\":{\"type\":\"screenshot\"}}\n").await;
        assert_eq!(response["error"], "malformed request");
        assert_eq!(driver.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn rejects_http_requests_from_web_pages() {
        let (address, _token, driver) = start().await;
        let response = send(
            address,
            b"POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://evil.example\r\n\r\n{}",
        )
        .await;
        assert_eq!(response["ok"], false);
        assert_eq!(driver.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn rejects_oversized_and_invalid_actions() {
        let (address, token, driver) = start().await;
        // Exactly the limit with no LF: the server consumes it all, so the close is graceful.
        let oversized = vec![b'a'; MAX_REQUEST_BYTES];
        let response = send(address, &oversized).await;
        assert_eq!(response["error"], "request too large");

        let request = format!(
            "{}\n",
            json!({ "token": token, "action": { "type": "navigate", "url": "file:///C:/secret.txt" } })
        );
        let response = send(address, request.as_bytes()).await;
        assert_eq!(response["ok"], false);

        let request = format!(
            "{}\n",
            json!({ "token": token, "action": { "type": "format_disk" } })
        );
        let response = send(address, request.as_bytes()).await;
        assert!(
            response["error"]
                .as_str()
                .unwrap()
                .starts_with("invalid action")
        );
        assert_eq!(driver.calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn compares_tokens_exactly() {
        assert!(token_matches("abc", "abc"));
        assert!(!token_matches("abc", "abd"));
        assert!(!token_matches("abc", "ab"));
        assert!(!token_matches("abc", "abcd"));
        assert!(!token_matches("", ""));
    }

    #[test]
    fn truncates_client_labels() {
        let token = "t";
        let line = json!({ "token": token, "client": "x".repeat(500), "action": { "type": "screenshot" } });
        let (_, client) = parse_request(token, line.to_string().as_bytes()).unwrap();
        assert_eq!(client.unwrap().len(), MAX_CLIENT_CHARS);
    }
}
