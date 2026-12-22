//! Agent access (MCP, DESIGN §19).
//!
//! The running app serves MCP's Streamable HTTP transport on 127.0.0.1 (POST /mcp, JSON responses
//! only, bearer token). Each JSON-RPC message is handed to the window, where the tools run against
//! the open project and its undo history, and the window's answer goes back to the agent.
//! `rocket-studio mcp` is a stdio bridge for clients that launch servers as processes: it reads the
//! port and token from `mcp.json` in the app data folder and forwards each line to the endpoint.
//! Clients start the bridge whenever they start, so while the app is closed the bridge answers the
//! handshake and tool list itself; only an actual tool call asks the user to open the app.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::{to_bytes, Body, Bytes};
use axum::extract::Request;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, Response, StatusCode};
use axum::Router;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, mpsc, oneshot, watch, Semaphore};
use tokio::task::JoinSet;

use crate::commands::constant_time_eq;
use crate::error::AppError;

const APP_IDENTIFIER: &str = "com.rocketstudio.app";
const PREFERRED_PORT: u16 = 47830;
const MAX_BODY: usize = 1024 * 1024;
const MAX_BRIDGE_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const MAX_PENDING_REQUESTS: usize = 64;
const MAX_BRIDGE_CONCURRENCY: usize = 32;
const BODY_READ_TIMEOUT: Duration = Duration::from_secs(10);
const ANSWER_TIMEOUT: Duration = Duration::from_secs(120);
const SHUTDOWN_WAIT_TIMEOUT: Duration = Duration::from_secs(2);
const SSE_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(20);
const BRIDGE_WATCH_RETRY_INTERVAL: Duration = Duration::from_secs(2);
/// The handshake must not wait for a stuck window: clients give up on slow servers.
const BRIDGE_STARTUP_TIMEOUT: Duration = Duration::from_secs(5);
/// Same list as `SUPPORTED_PROTOCOL_VERSIONS` in shared/mcp/protocol.ts, newest first.
const SUPPORTED_PROTOCOL_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
pub const REQUEST_EVENT: &str = "mcp://request";
const TOOLS_VERSION_HEADER: &str = "x-rocket-tools-version";
const TOOLS_LIST_CHANGED_NOTIFICATION: &str =
    r#"{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigFile {
    pub port: u16,
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub enabled: bool,
    pub url: Option<String>,
    pub token: Option<String>,
    /// This executable: what a stdio client runs, with the argument `mcp`.
    pub executable: String,
}

#[derive(Debug, Clone, Serialize)]
struct RequestEvent {
    id: u64,
    body: String,
}

struct Running {
    port: u16,
    token: String,
    shutdown: oneshot::Sender<()>,
    shutdown_watch: watch::Sender<bool>,
    stopped: oneshot::Receiver<()>,
}

#[derive(Debug, Clone)]
struct SseNotification {
    id: Option<String>,
    data: String,
}

pub struct McpState {
    lifecycle: tokio::sync::Mutex<()>,
    running: Mutex<Option<Running>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<String>>>>,
    next_id: Arc<AtomicU64>,
    tools_version: Arc<Mutex<String>>,
    notify_tx: broadcast::Sender<SseNotification>,
}

impl Default for McpState {
    fn default() -> Self {
        let (notify_tx, _) = broadcast::channel(32);
        Self {
            lifecycle: tokio::sync::Mutex::new(()),
            running: Mutex::new(None),
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_id: Arc::new(AtomicU64::new(0)),
            tools_version: Arc::new(Mutex::new(String::new())),
            notify_tx,
        }
    }
}

impl Drop for McpState {
    fn drop(&mut self) {
        shutdown_sync(self);
    }
}

/// RAII guard that removes a pending request channel if the future times out,
/// panics, or is cancelled by a client disconnect.
struct PendingGuard {
    id: u64,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<String>>>>,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.pending.lock() {
            map.remove(&self.id);
        }
    }
}

/// Same folder as Tauri's app data dir, computed without Tauri so the bridge finds it too.
pub fn data_dir() -> Option<PathBuf> {
    let base = if cfg!(target_os = "windows") {
        std::env::var_os("APPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support"))
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
    };
    base.map(|b| b.join(APP_IDENTIFIER))
}

pub fn config_path() -> Option<PathBuf> {
    data_dir().map(|d| d.join("mcp.json"))
}

fn read_config_from(path: &Path) -> Option<McpConfigFile> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn read_config() -> Option<McpConfigFile> {
    read_config_from(&config_path()?)
}

fn write_config_to(path: &Path, cfg: &McpConfigFile) -> Result<(), AppError> {
    let text =
        serde_json::to_string_pretty(cfg).map_err(|e| AppError::new("MCP_CONFIG", e.to_string()))?;
    write_private_atomic(path, &text)
}

fn write_private_atomic(path: &Path, text: &str) -> Result<(), AppError> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::new("MCP_CONFIG", "MCP 配置路径无效"))?;
    fs::create_dir_all(parent).map_err(|e| AppError::new("MCP_CONFIG", e.to_string()))?;

    let mut rand_bytes = [0u8; 8];
    rand::rngs::OsRng.fill_bytes(&mut rand_bytes);
    let suffix: String = rand_bytes.iter().map(|b| format!("{b:02x}")).collect();
    let tmp = parent.join(format!(".mcp.{suffix}.tmp"));

    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(AppError::new("MCP_CONFIG", e.to_string()));
    }

    if let Err(e) = fs::rename(&tmp, path) {
        #[cfg(windows)]
        {
            if path.exists() {
                let _ = fs::remove_file(path);
                if fs::rename(&tmp, path).is_ok() {
                    return Ok(());
                }
            }
        }
        let _ = fs::remove_file(&tmp);
        return Err(AppError::new("MCP_CONFIG", e.to_string()));
    }
    Ok(())
}

fn write_config(cfg: &McpConfigFile) -> Result<(), AppError> {
    let path = config_path().ok_or_else(|| AppError::new("MCP_CONFIG", "找不到应用数据目录"))?;
    write_config_to(&path, cfg)
}

fn remove_config_port_at(path: &Path) {
    // Keep the token (clients configured with it keep working next time); drop the port atomically
    // with 0600 permissions so the bridge reports "not enabled" instead of knocking on a closed or reused port.
    if let Some(cfg) = read_config_from(path) {
        let _ = write_config_to(
            path,
            &McpConfigFile {
                port: 0,
                token: cfg.token,
            },
        );
    }
}

fn remove_config_port() {
    if let Some(path) = config_path() {
        remove_config_port_at(&path);
    }
}

fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn plain(status: StatusCode, msg: &str) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(msg.to_string()))
        .unwrap()
}

fn json_body(status: StatusCode, body: String) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(body))
        .unwrap()
}

fn parse_error_json() -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": null,
        "error": { "code": -32700, "message": "Parse error" }
    })
    .to_string()
}

fn invalid_request_json(message: &str) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": null,
        "error": { "code": -32600, "message": message }
    })
    .to_string()
}

fn rpc_error(id: &serde_json::Value, message: &str) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": INTERNAL_ERROR_CODE, "message": message }
    })
    .to_string()
}

fn single_header_str<'a>(headers: &'a HeaderMap, name: &header::HeaderName) -> Option<&'a str> {
    let mut iter = headers.get_all(name).iter();
    let first = iter.next()?;
    if iter.next().is_some() {
        return None;
    }
    first.to_str().ok()
}

/// Requests must come from a local program that knows the token: not from a web page
/// (any Origin header including `null` or non-UTF8, or DNS rebinding through a foreign Host)
/// and not from anyone else on the machine.
fn check_request(headers: &HeaderMap, port: u16, token: &str) -> Result<(), Response<Body>> {
    if token.is_empty() {
        return Err(plain(StatusCode::UNAUTHORIZED, "Missing or wrong token"));
    }
    let Some(host) = single_header_str(headers, &header::HOST) else {
        return Err(plain(StatusCode::FORBIDDEN, "Host not allowed"));
    };
    let allowed_hosts = [format!("127.0.0.1:{port}"), format!("localhost:{port}")];
    if !allowed_hosts.iter().any(|h| h.eq_ignore_ascii_case(host)) {
        return Err(plain(StatusCode::FORBIDDEN, "Host not allowed"));
    }
    if headers.contains_key(header::ORIGIN) {
        return Err(plain(
            StatusCode::FORBIDDEN,
            "Browser origins are not allowed",
        ));
    }
    let Some(auth) = single_header_str(headers, &header::AUTHORIZATION) else {
        return Err(plain(StatusCode::UNAUTHORIZED, "Missing or wrong token"));
    };
    let presented = if auth.len() > 7 && auth.is_char_boundary(7) && auth[..7].eq_ignore_ascii_case("bearer ") {
        &auth[7..]
    } else {
        ""
    };
    if !constant_time_eq(presented.as_bytes(), token.as_bytes()) {
        return Err(plain(StatusCode::UNAUTHORIZED, "Missing or wrong token"));
    }
    Ok(())
}

fn attach_tools_version(mut resp: Response<Body>, tools_version: &Mutex<String>) -> Response<Body> {
    if let Ok(ver) = tools_version.lock() {
        if !ver.is_empty() {
            if let Ok(val) = HeaderValue::from_str(&ver) {
                resp.headers_mut()
                    .insert(HeaderName::from_static(TOOLS_VERSION_HEADER), val);
            }
        }
    }
    resp
}

fn update_tools_version(
    tools_version: &Mutex<String>,
    notify_tx: &broadcast::Sender<SseNotification>,
    version: &str,
) -> bool {
    let trimmed = version.trim();
    if trimmed.is_empty() {
        return false;
    }
    let changed = {
        let Ok(mut guard) = tools_version.lock() else {
            return false;
        };
        let was_different = !guard.is_empty() && guard.as_str() != trimmed;
        if guard.as_str() != trimmed {
            *guard = trimmed.to_string();
        }
        was_different
    };
    if changed {
        let _ = notify_tx.send(SseNotification {
            id: Some(trimmed.to_string()),
            data: TOOLS_LIST_CHANGED_NOTIFICATION.to_string(),
        });
    }
    changed
}

struct ChannelSseStream {
    rx: mpsc::Receiver<Bytes>,
}

impl futures_core::Stream for ChannelSseStream {
    type Item = Result<Bytes, std::convert::Infallible>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        match self.rx.poll_recv(cx) {
            std::task::Poll::Ready(Some(chunk)) => std::task::Poll::Ready(Some(Ok(chunk))),
            std::task::Poll::Ready(None) => std::task::Poll::Ready(None),
            std::task::Poll::Pending => std::task::Poll::Pending,
        }
    }
}

fn build_sse_response(
    notify_tx: &broadcast::Sender<SseNotification>,
    mut shutdown_rx: watch::Receiver<bool>,
    tools_version: &Mutex<String>,
) -> Response<Body> {
    let (tx, rx) = mpsc::channel::<Bytes>(32);
    let mut notify_rx = notify_tx.subscribe();
    tokio::spawn(async move {
        if tx.send(Bytes::from_static(b": connected\n\n")).await.is_err() {
            return;
        }
        let mut keepalive = tokio::time::interval(SSE_KEEPALIVE_INTERVAL);
        keepalive.tick().await;
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = keepalive.tick() => {
                    if tx.send(Bytes::from_static(b": keepalive\n\n")).await.is_err() {
                        break;
                    }
                }
                recv = notify_rx.recv() => {
                    match recv {
                        Ok(note) => {
                            let mut frame = String::from("event: message\n");
                            if let Some(id) = note.id {
                                frame.push_str("id: ");
                                frame.push_str(&id);
                                frame.push('\n');
                            }
                            frame.push_str("data: ");
                            frame.push_str(&note.data);
                            frame.push_str("\n\n");
                            if tx.send(Bytes::from(frame)).await.is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    });

    let resp = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONNECTION, "keep-alive")
        .body(Body::from_stream(ChannelSseStream { rx }))
        .unwrap();
    attach_tools_version(resp, tools_version)
}

fn accepts_event_stream(headers: &HeaderMap) -> bool {
    headers
        .get_all(header::ACCEPT)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|s| s.to_ascii_lowercase().contains("text/event-stream"))
}

enum ParsedMcpBody {
    Request {
        body: String,
        rpc_id: serde_json::Value,
    },
    Notification {
        body: String,
    },
    SseStream,
}

async fn validate_and_parse_request(
    req: Request,
    port: u16,
    token: &str,
) -> Result<ParsedMcpBody, Response<Body>> {
    check_request(req.headers(), port, token)?;
    if req.uri().path() != "/mcp" {
        return Err(plain(StatusCode::NOT_FOUND, "Not found: use /mcp"));
    }
    if req.method() == Method::GET {
        if accepts_event_stream(req.headers()) {
            return Ok(ParsedMcpBody::SseStream);
        }
        return Err(plain(
            StatusCode::NOT_ACCEPTABLE,
            "GET /mcp requires Accept: text/event-stream",
        ));
    }
    if req.method() != Method::POST {
        return Err(Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .header(header::ALLOW, "GET, POST")
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::empty())
            .unwrap());
    }

    let bytes = match tokio::time::timeout(BODY_READ_TIMEOUT, to_bytes(req.into_body(), MAX_BODY))
        .await
    {
        Ok(Ok(b)) => b,
        Ok(Err(_)) => return Err(plain(StatusCode::PAYLOAD_TOO_LARGE, "Body too large")),
        Err(_) => return Err(plain(StatusCode::REQUEST_TIMEOUT, "Request body timed out")),
    };

    let body = match std::str::from_utf8(&bytes) {
        Ok(s) => s.to_string(),
        Err(_) => return Err(json_body(StatusCode::BAD_REQUEST, parse_error_json())),
    };

    let parsed: serde_json::Value = match serde_json::from_str(&body) {
        Ok(v) => v,
        Err(_) => return Err(json_body(StatusCode::BAD_REQUEST, parse_error_json())),
    };

    match &parsed {
        serde_json::Value::Array(_) => Err(json_body(
            StatusCode::BAD_REQUEST,
            invalid_request_json("Batch requests are not supported"),
        )),
        serde_json::Value::Object(map) => match map.get("id").cloned() {
            Some(rpc_id) => Ok(ParsedMcpBody::Request { body, rpc_id }),
            None => Ok(ParsedMcpBody::Notification { body }),
        },
        _ => Err(json_body(
            StatusCode::BAD_REQUEST,
            invalid_request_json("Invalid Request"),
        )),
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle(
    req: Request,
    app: AppHandle,
    port: u16,
    token: Arc<String>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<String>>>>,
    next_id: Arc<AtomicU64>,
    tools_version: Arc<Mutex<String>>,
    notify_tx: broadcast::Sender<SseNotification>,
    shutdown_watch: watch::Receiver<bool>,
) -> Response<Body> {
    let parsed = match validate_and_parse_request(req, port, &token).await {
        Ok(p) => p,
        Err(resp) => return resp,
    };

    if matches!(parsed, ParsedMcpBody::SseStream) {
        return build_sse_response(&notify_tx, shutdown_watch, &tools_version);
    }

    let id = next_id.fetch_add(1, Ordering::SeqCst);
    let resp = match parsed {
        ParsedMcpBody::SseStream => unreachable!(),
        ParsedMcpBody::Notification { body } => {
            // Notifications do not expect a response: never register in `pending`.
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.emit(REQUEST_EVENT, RequestEvent { id, body });
            }
            Response::builder()
                .status(StatusCode::ACCEPTED)
                .header(header::CACHE_CONTROL, "no-store")
                .body(Body::empty())
                .unwrap()
        }
        ParsedMcpBody::Request { body, rpc_id } => {
            let Some(win) = app.get_webview_window("main") else {
                return attach_tools_version(
                    json_body(
                        StatusCode::OK,
                        rpc_error(&rpc_id, "Rocket Studio 窗口不可用"),
                    ),
                    &tools_version,
                );
            };

            let (tx, rx) = oneshot::channel::<String>();
            {
                let Ok(mut map) = pending.lock() else {
                    return attach_tools_version(
                        json_body(StatusCode::OK, rpc_error(&rpc_id, "内部状态不可用")),
                        &tools_version,
                    );
                };
                if map.len() >= MAX_PENDING_REQUESTS {
                    return attach_tools_version(
                        json_body(
                            StatusCode::OK,
                            rpc_error(&rpc_id, "Rocket Studio 正在处理的请求过多，请稍后重试"),
                        ),
                        &tools_version,
                    );
                }
                map.insert(id, tx);
            }
            let _guard = PendingGuard {
                id,
                pending: Arc::clone(&pending),
            };

            if win.emit(REQUEST_EVENT, RequestEvent { id, body }).is_err() {
                return attach_tools_version(
                    json_body(
                        StatusCode::OK,
                        rpc_error(&rpc_id, "Rocket Studio 窗口不可用"),
                    ),
                    &tools_version,
                );
            }

            match tokio::time::timeout(ANSWER_TIMEOUT, rx).await {
                Ok(Ok(answer)) if !answer.is_empty() => json_body(StatusCode::OK, answer),
                Ok(Ok(_)) => Response::builder()
                    .status(StatusCode::ACCEPTED)
                    .header(header::CACHE_CONTROL, "no-store")
                    .body(Body::empty())
                    .unwrap(),
                Ok(Err(_)) => json_body(StatusCode::OK, rpc_error(&rpc_id, "Agent 接入已关闭")),
                Err(_) => json_body(
                    StatusCode::OK,
                    rpc_error(
                        &rpc_id,
                        "Rocket Studio 没有及时响应（窗口是否已关闭或卡住？）",
                    ),
                ),
            }
        }
    };
    attach_tools_version(resp, &tools_version)
}

fn status_of(state: &McpState) -> McpStatus {
    let executable = std::env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    match state
        .running
        .lock()
        .ok()
        .as_ref()
        .and_then(|g| g.as_ref().map(|r| (r.port, r.token.clone())))
    {
        Some((port, token)) => McpStatus {
            enabled: true,
            url: Some(format!("http://127.0.0.1:{port}/mcp")),
            token: Some(token),
            executable,
        },
        None => McpStatus {
            enabled: false,
            url: None,
            token: None,
            executable,
        },
    }
}

fn take_running_and_cleanup(state: &McpState) -> Option<oneshot::Receiver<()>> {
    let taken = state.running.lock().ok().and_then(|mut g| g.take());
    if let Ok(mut pending) = state.pending.lock() {
        pending.clear();
    }
    if let Some(r) = taken {
        let _ = r.shutdown_watch.send(true);
        let _ = r.shutdown.send(());
        remove_config_port();
        Some(r.stopped)
    } else {
        None
    }
}

async fn stop_async(state: &McpState) {
    if let Some(stopped) = take_running_and_cleanup(state) {
        let _ = tokio::time::timeout(SHUTDOWN_WAIT_TIMEOUT, stopped).await;
    }
}

/// Synchronously signals the MCP server to shut down and zeros the port in `mcp.json`.
/// Safe to invoke from `RunEvent::Exit` and `Drop`.
pub fn shutdown_sync(state: &McpState) {
    let _ = take_running_and_cleanup(state);
}

#[tauri::command]
pub async fn mcp_set_enabled(
    app: AppHandle,
    state: State<'_, McpState>,
    enabled: bool,
    reset_token: Option<bool>,
) -> Result<McpStatus, AppError> {
    let _lifecycle = state.lifecycle.lock().await;
    stop_async(&state).await;
    if !enabled {
        return Ok(status_of(&state));
    }
    let token = match read_config() {
        Some(cfg) if !reset_token.unwrap_or(false) && cfg.token.len() >= 32 => cfg.token,
        _ => generate_token(),
    };
    let listener =
        match TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, PREFERRED_PORT))).await {
            Ok(l) => l,
            Err(_) => TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
                .await
                .map_err(|e| AppError::new("BIND_ERROR", format!("无法在本机启动 Agent 接入服务。{e}")))?,
        };
    let port = listener
        .local_addr()
        .map_err(|e| AppError::new("BIND_ERROR", e.to_string()))?
        .port();
    write_config(&McpConfigFile {
        port,
        token: token.clone(),
    })?;

    let shared_token = Arc::new(token.clone());
    let pending = Arc::clone(&state.pending);
    let next_id = Arc::clone(&state.next_id);
    let tools_version = Arc::clone(&state.tools_version);
    let notify_tx = state.notify_tx.clone();
    let (shutdown_watch_tx, shutdown_watch_rx) = watch::channel(false);
    let router = Router::new().fallback(move |req: Request| {
        handle(
            req,
            app.clone(),
            port,
            Arc::clone(&shared_token),
            Arc::clone(&pending),
            Arc::clone(&next_id),
            Arc::clone(&tools_version),
            notify_tx.clone(),
            shutdown_watch_rx.clone(),
        )
    });
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let (stopped_tx, stopped_rx) = oneshot::channel::<()>();
    tauri::async_runtime::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async {
                let _ = shutdown_rx.await;
            })
            .await;
        let _ = stopped_tx.send(());
    });
    if let Ok(mut guard) = state.running.lock() {
        *guard = Some(Running {
            port,
            token,
            shutdown: shutdown_tx,
            shutdown_watch: shutdown_watch_tx,
            stopped: stopped_rx,
        });
    }
    Ok(status_of(&state))
}

#[tauri::command]
pub fn mcp_status(state: State<'_, McpState>) -> McpStatus {
    status_of(&state)
}

#[tauri::command]
pub fn mcp_respond(state: State<'_, McpState>, id: u64, body: String) {
    if let Some(tx) = state.pending.lock().ok().and_then(|mut m| m.remove(&id)) {
        let _ = tx.send(body);
    }
}

#[tauri::command]
pub fn mcp_set_tools_version(state: State<'_, McpState>, version: String) {
    update_tools_version(&state.tools_version, &state.notify_tx, &version);
}

// ---------------------------------------------------------------------------------------------
// stdio bridge: `rocket-studio mcp`
// ---------------------------------------------------------------------------------------------

const NOT_RUNNING: &str = "请打开 Rocket Studio，在 ⌘K（Windows / Linux 为 Ctrl+K）中打开『Agent 接入』，开启『允许 Agent 访问当前项目』后重试。";

const BRIDGE_ERROR_CODE: i64 = -32000;
const INTERNAL_ERROR_CODE: i64 = -32603;

fn bridge_error(id: &serde_json::Value, message: &str) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": BRIDGE_ERROR_CODE, "message": message }
    })
    .to_string()
}

async fn read_bounded_reqwest_text(mut resp: reqwest::Response, max_bytes: usize) -> Option<String> {
    if resp.content_length().is_some_and(|len| len > max_bytes as u64) {
        return None;
    }
    let mut bytes = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        if bytes.len().saturating_add(chunk.len()) > max_bytes {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes).ok()
}

#[derive(Default)]
struct BridgeVersionTracker {
    last: Mutex<Option<String>>,
    /// Set when the client was given a fallback list, so an open watcher checks the app again.
    recheck: tokio::sync::Notify,
}

impl BridgeVersionTracker {
    /// Observe a server tools-version header. Returns `true` when it changed from a previously
    /// seen version (meaning the client should be sent `notifications/tools/list_changed`).
    fn observe(&self, version: Option<&str>) -> bool {
        let Some(v) = version.map(str::trim).filter(|s| !s.is_empty()) else {
            return false;
        };
        let Ok(mut guard) = self.last.lock() else {
            return false;
        };
        match guard.as_deref() {
            None => {
                *guard = Some(v.to_string());
                false
            }
            Some(prev) if prev == v => false,
            Some(_) => {
                *guard = Some(v.to_string());
                true
            }
        }
    }

    fn mark_seen(&self, version: &str) {
        let trimmed = version.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.last.lock() {
            *guard = Some(trimmed.to_string());
        }
    }

    fn current(&self) -> Option<String> {
        self.last.lock().ok().and_then(|g| g.clone())
    }

    /// The client now holds the cached tool list of `version` (`None`: an empty list), so
    /// reaching an app with any other version must trigger `list_changed`.
    fn served_offline(&self, version: Option<&str>) {
        self.mark_seen(version.unwrap_or(NO_TOOLS_VERSION));
        self.recheck.notify_one();
    }
}

/// Never equals a real tools version (a hex digest).
const NO_TOOLS_VERSION: &str = "offline";

/// What the app last told clients, kept so the bridge can answer them while the app is closed.
/// Holds only the static tool catalog and instructions, nothing from the user's project.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct BridgeCache {
    instructions: Option<String>,
    tools_version: Option<String>,
    tools: Vec<serde_json::Value>,
}

static BRIDGE_CACHE_LOCK: Mutex<()> = Mutex::new(());

fn read_bridge_cache(path: Option<&Path>) -> BridgeCache {
    path.and_then(|p| fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// Best effort: without the cache the client only sees the tools later.
fn update_bridge_cache(path: Option<&Path>, change: impl FnOnce(&mut BridgeCache)) {
    let Some(path) = path else { return };
    let Ok(_guard) = BRIDGE_CACHE_LOCK.lock() else { return };
    let before = read_bridge_cache(Some(path));
    let mut after = before.clone();
    change(&mut after);
    if after != before {
        if let Ok(text) = serde_json::to_string(&after) {
            let _ = write_private_atomic(path, &text);
        }
    }
}

const OFFLINE_INSTRUCTIONS: &str = "Rocket Studio edits a proxy routing config for the project open in its desktop app. The app was not reachable at startup, so its tools may be missing. Ask the user to open Rocket Studio and turn on 『Agent 接入』 (Ctrl+K or ⌘K); the tool list then updates.";

fn offline_initialize(params: Option<&serde_json::Value>, cache: &BridgeCache) -> serde_json::Value {
    let asked = params
        .and_then(|p| p.get("protocolVersion"))
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let version = SUPPORTED_PROTOCOL_VERSIONS
        .into_iter()
        .find(|v| *v == asked)
        .unwrap_or(SUPPORTED_PROTOCOL_VERSIONS[0]);
    serde_json::json!({
        "protocolVersion": version,
        "capabilities": { "tools": { "listChanged": true } },
        "serverInfo": {
            "name": "rocket-studio",
            "title": "Rocket Studio",
            "version": env!("CARGO_PKG_VERSION")
        },
        "instructions": cache.instructions.as_deref().unwrap_or(OFFLINE_INSTRUCTIONS)
    })
}

/// Answer one client message: from the app when it is reachable, otherwise from the bridge itself
/// for the messages a client sends on startup.
async fn answer_client(
    client: &reqwest::Client,
    cfg: Option<&McpConfigFile>,
    line: &str,
    tracker: &BridgeVersionTracker,
    cache_path: Option<&Path>,
) -> (Option<String>, bool) {
    let request = serde_json::from_str::<serde_json::Value>(line).ok();
    let id = request.as_ref().and_then(|r| r.get("id"));
    let method = request
        .as_ref()
        .and_then(|r| r.get("method"))
        .and_then(|m| m.as_str())
        .unwrap_or_default();
    let forwarded = forward_with_config_and_tracker(client, cfg, line, Some(tracker));
    let Some(id) = id else {
        return forwarded.await;
    };
    let respond = |result: serde_json::Value| {
        Some(serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string())
    };

    if method == "tools/call" {
        let (answer, changed) = forwarded.await;
        // Bridge errors (app closed, token reset, …) go to the agent as the tool's own answer.
        let message = answer
            .as_deref()
            .and_then(|a| serde_json::from_str::<serde_json::Value>(a).ok())
            .filter(|a| a["error"]["code"] == BRIDGE_ERROR_CODE)
            .and_then(|a| a["error"]["message"].as_str().map(str::to_string));
        return match message {
            Some(text) => (
                respond(serde_json::json!({
                    "content": [{ "type": "text", "text": text }],
                    "isError": true
                })),
                changed,
            ),
            None => (answer, changed),
        };
    }
    if !matches!(method, "initialize" | "ping" | "tools/list") {
        return forwarded.await;
    }

    let (answer, changed) = tokio::time::timeout(BRIDGE_STARTUP_TIMEOUT, forwarded)
        .await
        .unwrap_or((None, false));
    let parsed = answer
        .as_deref()
        .and_then(|a| serde_json::from_str::<serde_json::Value>(a).ok());
    if let Some(parsed) = parsed {
        if let Some(result) = parsed.get("result") {
            if method == "initialize" {
                if let Some(text) = result["instructions"].as_str() {
                    update_bridge_cache(cache_path, |c| c.instructions = Some(text.to_string()));
                }
            } else if method == "tools/list" {
                if let Some(tools) = result["tools"].as_array() {
                    update_bridge_cache(cache_path, |c| {
                        c.tools = tools.clone();
                        c.tools_version = tracker.current();
                    });
                }
            }
            return (answer, changed);
        }
        // The app understood the request and refused it: that is the client's answer.
        let code = &parsed["error"]["code"];
        if *code != BRIDGE_ERROR_CODE && *code != INTERNAL_ERROR_CODE {
            return (answer, changed);
        }
    }

    match method {
        "initialize" => {
            let params = request.as_ref().and_then(|r| r.get("params"));
            (respond(offline_initialize(params, &read_bridge_cache(cache_path))), changed)
        }
        "tools/list" => {
            let cache = read_bridge_cache(cache_path);
            tracker.served_offline(cache.tools_version.as_deref());
            // The list just sent supersedes any change noticed on the way.
            (respond(serde_json::json!({ "tools": cache.tools })), false)
        }
        _ => (respond(serde_json::json!({})), changed),
    }
}

async fn forward_with_config_and_tracker(
    client: &reqwest::Client,
    cfg: Option<&McpConfigFile>,
    line: &str,
    tracker: Option<&BridgeVersionTracker>,
) -> (Option<String>, bool) {
    let parsed: serde_json::Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(_) => return (Some(parse_error_json()), false),
    };
    let id = match &parsed {
        serde_json::Value::Array(_) => {
            return (Some(invalid_request_json("Batch requests are not supported")), false);
        }
        serde_json::Value::Object(map) => map.get("id").cloned(),
        _ => return (Some(invalid_request_json("Invalid Request")), false),
    };

    let reply_err = |msg: &str| (id.as_ref().map(|i| bridge_error(i, msg)), false);
    if line.len() > MAX_BODY {
        return reply_err("请求体超过 1 MB 上限");
    }

    let Some(cfg) = cfg.filter(|c| c.port != 0) else {
        return reply_err(NOT_RUNNING);
    };
    let resp = client
        .post(format!("http://127.0.0.1:{}/mcp", cfg.port))
        .header(header::AUTHORIZATION.as_str(), format!("Bearer {}", cfg.token))
        .header(header::CONTENT_TYPE.as_str(), "application/json")
        .header(header::ACCEPT.as_str(), "application/json, text/event-stream")
        .body(line.to_string())
        .send()
        .await;
    match resp {
        Ok(r) => {
            let header_version = r
                .headers()
                .get(TOOLS_VERSION_HEADER)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let tools_changed = tracker
                .map(|t| t.observe(header_version.as_deref()))
                .unwrap_or(false);
            let answer = if r.status() == reqwest::StatusCode::ACCEPTED {
                None
            } else if r.status().is_success() {
                read_bounded_reqwest_text(r, MAX_BRIDGE_RESPONSE_BYTES)
                    .await
                    .filter(|t| !t.is_empty())
            } else if r.status() == reqwest::StatusCode::BAD_REQUEST {
                if let Some(body) = read_bounded_reqwest_text(r, MAX_BODY).await {
                    if serde_json::from_str::<serde_json::Value>(&body).is_ok() {
                        return (Some(body), tools_changed);
                    }
                }
                id.as_ref()
                    .map(|i| bridge_error(i, "Rocket Studio 拒绝了无效请求（HTTP 400）"))
            } else if r.status() == reqwest::StatusCode::UNAUTHORIZED
                || r.status() == reqwest::StatusCode::FORBIDDEN
            {
                id.as_ref().map(|i| {
                    bridge_error(
                        i,
                        &format!(
                            "Rocket Studio 拒绝了请求（HTTP {}）：令牌可能已重置，请重启这个 MCP 服务",
                            r.status().as_u16()
                        ),
                    )
                })
            } else if r.status() == reqwest::StatusCode::PAYLOAD_TOO_LARGE {
                id.as_ref().map(|i| bridge_error(i, "请求体超过 1 MB 上限"))
            } else {
                id.as_ref().map(|i| {
                    bridge_error(
                        i,
                        &format!("Rocket Studio 返回错误（HTTP {}）", r.status().as_u16()),
                    )
                })
            };
            (answer, tools_changed)
        }
        Err(e) if e.is_timeout() => reply_err("等待 Rocket Studio 响应超时"),
        Err(_) => reply_err(NOT_RUNNING),
    }
}

#[cfg(test)]
async fn forward_with_config(
    client: &reqwest::Client,
    cfg: Option<&McpConfigFile>,
    line: &str,
) -> Option<String> {
    forward_with_config_and_tracker(client, cfg, line, None).await.0
}

async fn forward(
    client: &reqwest::Client,
    line: &str,
    tracker: &BridgeVersionTracker,
) -> (Option<String>, bool) {
    let cfg = read_config();
    let cache_path = data_dir().map(|d| d.join("mcp-bridge-cache.json"));
    answer_client(client, cfg.as_ref(), line, tracker, cache_path.as_deref()).await
}

async fn watch_notifications<W: tokio::io::AsyncWrite + Unpin + Send + 'static>(
    client: reqwest::Client,
    stdout: Arc<tokio::sync::Mutex<W>>,
    tracker: Arc<BridgeVersionTracker>,
    load_config: impl Fn() -> Option<McpConfigFile>,
    mut stop_rx: watch::Receiver<bool>,
) {
    loop {
        if *stop_rx.borrow() {
            return;
        }
        let cfg = load_config().filter(|c| c.port != 0);
        if let Some(cfg) = cfg {
            let req = client
                .get(format!("http://127.0.0.1:{}/mcp", cfg.port))
                .header(header::AUTHORIZATION.as_str(), format!("Bearer {}", cfg.token))
                .header(header::ACCEPT.as_str(), "text/event-stream")
                .send();
            let resp = tokio::select! {
                _ = stop_rx.changed() => return,
                res = req => res,
            };
            if let Ok(mut r) = resp {
                if r.status().is_success() {
                    let header_version = r
                        .headers()
                        .get(TOOLS_VERSION_HEADER)
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_string);
                    if tracker.observe(header_version.as_deref()) {
                        write_stdout_line(&stdout, TOOLS_LIST_CHANGED_NOTIFICATION).await;
                    }

                    let mut buf = String::new();
                    let mut event_id: Option<String> = None;
                    let mut data_lines: Vec<String> = Vec::new();
                    loop {
                        let next_chunk = tokio::select! {
                            _ = stop_rx.changed() => return,
                            _ = tracker.recheck.notified() => {
                                // The app is up but its window did not answer in time. Wait until it
                                // does, then reconnect, which compares the tool versions again.
                                let ping = r#"{"jsonrpc":"2.0","id":0,"method":"ping"}"#;
                                tokio::select! {
                                    _ = stop_rx.changed() => return,
                                    _ = forward_with_config_and_tracker(&client, Some(&cfg), ping, None) => {}
                                }
                                break;
                            }
                            c = r.chunk() => c,
                        };
                        match next_chunk {
                            Ok(Some(chunk)) => {
                                let Ok(text) = std::str::from_utf8(&chunk) else {
                                    break;
                                };
                                buf.push_str(text);
                                while let Some(nl) = buf.find('\n') {
                                    let raw_line = buf[..nl].trim_end_matches('\r').to_string();
                                    buf.drain(..=nl);
                                    if raw_line.is_empty() {
                                        if !data_lines.is_empty() {
                                            let payload = data_lines.join("\n");
                                            data_lines.clear();
                                            if let Some(id) = event_id.take() {
                                                tracker.mark_seen(&id);
                                            }
                                            if serde_json::from_str::<serde_json::Value>(&payload).is_ok() {
                                                write_stdout_line(&stdout, &payload).await;
                                            }
                                        } else {
                                            event_id = None;
                                        }
                                    } else if let Some(rest) = raw_line.strip_prefix("id:") {
                                        event_id = Some(rest.trim().to_string());
                                    } else if let Some(rest) = raw_line.strip_prefix("data:") {
                                        data_lines.push(rest.trim_start().to_string());
                                    }
                                }
                            }
                            _ => break,
                        }
                    }
                }
            }
        }
        tokio::select! {
            _ = stop_rx.changed() => return,
            _ = tokio::time::sleep(BRIDGE_WATCH_RETRY_INTERVAL) => {}
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum BoundedLine {
    Eof,
    Line(String),
    TooLarge,
    InvalidUtf8,
}

async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<BoundedLine> {
    let mut buf = Vec::new();
    let mut too_large = false;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() && !too_large {
                return Ok(BoundedLine::Eof);
            }
            break;
        }
        if let Some(nl) = available.iter().position(|&b| b == b'\n') {
            if !too_large {
                if buf.len().saturating_add(nl) > max_bytes {
                    too_large = true;
                } else {
                    buf.extend_from_slice(&available[..nl]);
                }
            }
            reader.consume(nl + 1);
            break;
        } else {
            let chunk_len = available.len();
            if !too_large {
                if buf.len().saturating_add(chunk_len) > max_bytes {
                    too_large = true;
                    buf.clear();
                } else {
                    buf.extend_from_slice(available);
                }
            }
            reader.consume(chunk_len);
        }
    }
    if too_large {
        return Ok(BoundedLine::TooLarge);
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    match String::from_utf8(buf) {
        Ok(s) => Ok(BoundedLine::Line(s)),
        Err(_) => Ok(BoundedLine::InvalidUtf8),
    }
}

async fn write_stdout_line<W: tokio::io::AsyncWrite + Unpin>(
    stdout: &tokio::sync::Mutex<W>,
    answer: &str,
) {
    let sanitized: String = answer
        .chars()
        .filter(|&c| c != '\n' && c != '\r')
        .collect();
    let mut out = stdout.lock().await;
    let _ = out.write_all(sanitized.as_bytes()).await;
    let _ = out.write_all(b"\n").await;
    let _ = out.flush().await;
}

/// Runs until stdin closes. Messages are newline-delimited JSON-RPC, as MCP's stdio transport requires.
pub fn run_bridge() {
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("rocket-studio mcp: {e}");
            std::process::exit(1);
        }
    };
    rt.block_on(async {
        let client = match reqwest::Client::builder()
            .no_proxy()
            .timeout(ANSWER_TIMEOUT + Duration::from_secs(5))
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                eprintln!("rocket-studio mcp: {e}");
                return;
            }
        };
        let watch_client = match reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(3))
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                eprintln!("rocket-studio mcp: {e}");
                return;
            }
        };
        let stdout = Arc::new(tokio::sync::Mutex::new(tokio::io::stdout()));
        let tracker = Arc::new(BridgeVersionTracker::default());
        let (stop_tx, stop_rx) = watch::channel(false);
        let watcher = tokio::spawn(watch_notifications(
            watch_client,
            Arc::clone(&stdout),
            Arc::clone(&tracker),
            read_config,
            stop_rx,
        ));

        let mut reader = BufReader::new(tokio::io::stdin());
        let sem = Arc::new(Semaphore::new(MAX_BRIDGE_CONCURRENCY));
        let mut tasks = JoinSet::new();

        loop {
            while tasks.try_join_next().is_some() {}
            match read_bounded_line(&mut reader, MAX_BODY).await {
                Ok(BoundedLine::Eof) | Err(_) => break,
                Ok(BoundedLine::TooLarge) => {
                    let msg = invalid_request_json("Request body exceeds 1 MB limit");
                    write_stdout_line(&stdout, &msg).await;
                }
                Ok(BoundedLine::InvalidUtf8) => {
                    let msg = parse_error_json();
                    write_stdout_line(&stdout, &msg).await;
                }
                Ok(BoundedLine::Line(raw)) => {
                    let line = raw.trim().to_string();
                    if line.is_empty() {
                        continue;
                    }
                    let Ok(permit) = Arc::clone(&sem).acquire_owned().await else {
                        break;
                    };
                    let client = client.clone();
                    let stdout = Arc::clone(&stdout);
                    let tracker = Arc::clone(&tracker);
                    tasks.spawn(async move {
                        let _permit = permit;
                        let (answer, tools_changed) = forward(&client, &line, &tracker).await;
                        if let Some(answer) = answer {
                            write_stdout_line(&stdout, &answer).await;
                        }
                        if tools_changed {
                            write_stdout_line(&stdout, TOOLS_LIST_CHANGED_NOTIFICATION).await;
                        }
                    });
                }
            }
        }
        let _ = stop_tx.send(true);
        while tasks.join_next().await.is_some() {}
        let _ = watcher.await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.append(
                header::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                v.parse().unwrap(),
            );
        }
        h
    }

    #[test]
    fn accepts_only_local_token_holders() {
        let ok = headers(&[
            ("host", "127.0.0.1:4000"),
            ("authorization", "Bearer secret-token"),
        ]);
        assert!(check_request(&ok, 4000, "secret-token").is_ok());

        let wrong_token = headers(&[("host", "127.0.0.1:4000"), ("authorization", "Bearer nope")]);
        assert!(check_request(&wrong_token, 4000, "secret-token").is_err());

        let rebinding = headers(&[
            ("host", "evil.example:4000"),
            ("authorization", "Bearer secret-token"),
        ]);
        assert!(check_request(&rebinding, 4000, "secret-token").is_err());

        let browser = headers(&[
            ("host", "localhost:4000"),
            ("origin", "https://evil.example"),
            ("authorization", "Bearer secret-token"),
        ]);
        assert!(check_request(&browser, 4000, "secret-token").is_err());

        // `Origin: null` (sandboxed iframe / data: / file://) must ALSO be rejected
        let null_origin = headers(&[
            ("host", "127.0.0.1:4000"),
            ("origin", "null"),
            ("authorization", "Bearer secret-token"),
        ]);
        assert!(check_request(&null_origin, 4000, "secret-token").is_err());

        // Non-UTF8 Origin header must ALSO be rejected
        let mut bad_utf8_origin = headers(&[
            ("host", "127.0.0.1:4000"),
            ("authorization", "Bearer secret-token"),
        ]);
        bad_utf8_origin.insert(
            header::ORIGIN,
            header::HeaderValue::from_bytes(&[0xff, 0xfe]).unwrap(),
        );
        assert!(check_request(&bad_utf8_origin, 4000, "secret-token").is_err());

        // Duplicate Host headers must be rejected
        let dup_host = headers(&[
            ("host", "127.0.0.1:4000"),
            ("host", "evil.example:4000"),
            ("authorization", "Bearer secret-token"),
        ]);
        assert!(check_request(&dup_host, 4000, "secret-token").is_err());

        // Empty server token never authenticates
        let empty_auth = headers(&[("host", "127.0.0.1:4000"), ("authorization", "Bearer ")]);
        assert!(check_request(&empty_auth, 4000, "").is_err());
    }

    #[test]
    fn write_config_and_remove_port_preserve_token_and_private_permissions() {
        let mut r = [0u8; 8];
        rand::rngs::OsRng.fill_bytes(&mut r);
        let hex: String = r.iter().map(|b| format!("{b:02x}")).collect();
        let dir = std::env::temp_dir().join(format!("rocket-studio-mcp-test-{hex}"));
        let cfg_path = dir.join("mcp.json");

        let cfg = McpConfigFile {
            port: 47830,
            token: generate_token(),
        };
        write_config_to(&cfg_path, &cfg).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        remove_config_port_at(&cfg_path);
        let after = read_config_from(&cfg_path).unwrap();
        assert_eq!(after.port, 0);
        assert_eq!(after.token, cfg.token);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn validate_request_distinguishes_requests_notifications_batches_and_methods() {
        let token = "secret-token";
        let make_req = |method: Method, uri: &str, body: &str| {
            Request::builder()
                .method(method)
                .uri(uri)
                .header(header::HOST, "127.0.0.1:4000")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::from(body.to_string()))
                .unwrap()
        };

        // Valid request
        match validate_and_parse_request(
            make_req(Method::POST, "/mcp", r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#),
            4000,
            token,
        )
        .await
        {
            Ok(ParsedMcpBody::Request { rpc_id, .. }) => assert_eq!(rpc_id, serde_json::json!(1)),
            _ => panic!("expected Request"),
        }

        // Valid notification
        assert!(matches!(
            validate_and_parse_request(
                make_req(Method::POST, "/mcp", r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#),
                4000,
                token,
            )
            .await,
            Ok(ParsedMcpBody::Notification { .. })
        ));

        // Batch array -> 400 Invalid Request (not silently 202!)
        let batch_resp = validate_and_parse_request(
            make_req(Method::POST, "/mcp", r#"[{"jsonrpc":"2.0","id":1,"method":"ping"}]"#),
            4000,
            token,
        )
        .await
        .err()
        .expect("batch must be rejected");
        assert_eq!(batch_resp.status(), StatusCode::BAD_REQUEST);

        // Primitive JSON -> 400 Invalid Request
        let prim_resp = validate_and_parse_request(
            make_req(Method::POST, "/mcp", "123"),
            4000,
            token,
        )
        .await
        .err()
        .expect("non-object must be rejected");
        assert_eq!(prim_resp.status(), StatusCode::BAD_REQUEST);

        // GET without Accept: text/event-stream -> 406 Not Acceptable
        let get_no_sse = validate_and_parse_request(make_req(Method::GET, "/mcp", ""), 4000, token)
            .await
            .err()
            .expect("GET without Accept: text/event-stream must fail");
        assert_eq!(get_no_sse.status(), StatusCode::NOT_ACCEPTABLE);

        // GET with Accept: text/event-stream -> SseStream
        let sse_req = Request::builder()
            .method(Method::GET)
            .uri("/mcp")
            .header(header::HOST, "127.0.0.1:4000")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::ACCEPT, "text/event-stream")
            .body(Body::empty())
            .unwrap();
        assert!(matches!(
            validate_and_parse_request(sse_req, 4000, token).await,
            Ok(ParsedMcpBody::SseStream)
        ));

        // DELETE -> 405 Method Not Allowed
        let del_resp = validate_and_parse_request(make_req(Method::DELETE, "/mcp", ""), 4000, token)
            .await
            .err()
            .expect("DELETE must fail");
        assert_eq!(del_resp.status(), StatusCode::METHOD_NOT_ALLOWED);

        // Wrong path -> 404
        let nf_resp = validate_and_parse_request(make_req(Method::POST, "/other", "{}"), 4000, token)
            .await
            .err()
            .expect("wrong path must fail");
        assert_eq!(nf_resp.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn tools_version_change_broadcasts_sse_and_triggers_bridge_tracker() {
        let tools_version = Arc::new(Mutex::new(String::new()));
        let (notify_tx, mut notify_rx) = broadcast::channel(8);

        // Initial version records without emitting a spurious list_changed
        assert!(!update_tools_version(&tools_version, &notify_tx, "v1"));
        assert!(notify_rx.try_recv().is_err());

        // Same version again is a no-op
        assert!(!update_tools_version(&tools_version, &notify_tx, "v1"));
        assert!(notify_rx.try_recv().is_err());

        // New version broadcasts notifications/tools/list_changed
        assert!(update_tools_version(&tools_version, &notify_tx, "v2"));
        let note = notify_rx.recv().await.unwrap();
        assert_eq!(note.id.as_deref(), Some("v2"));
        assert_eq!(note.data, TOOLS_LIST_CHANGED_NOTIFICATION);

        // Bridge tracker detects version transitions without duplicating initial or identical versions
        let tracker = BridgeVersionTracker::default();
        assert!(!tracker.observe(Some("v1")));
        assert!(!tracker.observe(Some("v1")));
        assert!(tracker.observe(Some("v2")));
        assert!(!tracker.observe(Some("v2")));
        tracker.mark_seen("v3");
        assert!(!tracker.observe(Some("v3")));

        // SSE response attaches x-rocket-tools-version and streams notifications cleanly
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let sse_resp = build_sse_response(&notify_tx, shutdown_rx, &tools_version);
        assert_eq!(sse_resp.status(), StatusCode::OK);
        assert_eq!(
            sse_resp.headers().get(TOOLS_VERSION_HEADER).and_then(|v| v.to_str().ok()),
            Some("v2")
        );
        assert!(update_tools_version(&tools_version, &notify_tx, "v3"));
        tokio::time::sleep(Duration::from_millis(20)).await;
        let _ = shutdown_tx.send(true);
        let bytes = to_bytes(sse_resp.into_body(), 1024 * 64).await.unwrap();
        let text = std::str::from_utf8(&bytes).unwrap();
        assert!(text.contains(": connected"));
        assert!(text.contains("id: v3"));
        assert!(text.contains(TOOLS_LIST_CHANGED_NOTIFICATION));
    }

    #[tokio::test]
    async fn pending_guard_cleans_up_on_drop() {
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<String>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let (tx, _rx) = oneshot::channel();
        pending.lock().unwrap().insert(42, tx);
        {
            let _guard = PendingGuard {
                id: 42,
                pending: Arc::clone(&pending),
            };
            assert!(pending.lock().unwrap().contains_key(&42));
        }
        assert!(!pending.lock().unwrap().contains_key(&42));
    }

    #[tokio::test]
    async fn bridge_points_to_agent_access_when_studio_is_offline() {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let request = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let reply = forward_with_config(&client, None, request).await.unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(parsed["id"], 1);
        assert_eq!(parsed["error"]["code"], -32000);
        assert_eq!(
            parsed["error"]["message"],
            "请打开 Rocket Studio，在 ⌘K（Windows / Linux 为 Ctrl+K）中打开『Agent 接入』，开启『允许 Agent 访问当前项目』后重试。"
        );
    }

    fn temp_cache() -> PathBuf {
        let mut r = [0u8; 8];
        rand::rngs::OsRng.fill_bytes(&mut r);
        let hex: String = r.iter().map(|b| format!("{b:02x}")).collect();
        std::env::temp_dir()
            .join(format!("rocket-studio-bridge-test-{hex}"))
            .join("mcp-bridge-cache.json")
    }

    /// A stand-in for the running app: answers every POST with `result` or `error`.
    async fn fake_app(version: &'static str, reply: serde_json::Value) -> McpConfigFile {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = Router::new().fallback(move |req: Request| {
            let reply = reply.clone();
            async move {
                let bytes = to_bytes(req.into_body(), MAX_BODY).await.unwrap();
                let asked: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                let mut body = reply;
                body["jsonrpc"] = "2.0".into();
                body["id"] = asked["id"].clone();
                attach_tools_version(
                    json_body(StatusCode::OK, body.to_string()),
                    &Mutex::new(version.to_string()),
                )
            }
        });
        tokio::spawn(async move { axum::serve(listener, router).await });
        McpConfigFile { port, token: "t".into() }
    }

    async fn ask(
        cfg: Option<&McpConfigFile>,
        line: &str,
        tracker: &BridgeVersionTracker,
        cache: &Path,
    ) -> (serde_json::Value, bool) {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (answer, changed) = answer_client(&client, cfg, line, tracker, Some(cache)).await;
        (serde_json::from_str(&answer.unwrap()).unwrap(), changed)
    }

    const INIT: &str = r#"{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#;
    const LIST: &str = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;
    const CALL: &str = r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_overview"}}"#;

    #[tokio::test]
    async fn bridge_connects_while_studio_is_closed() {
        let cache = temp_cache();
        let tracker = BridgeVersionTracker::default();
        // Never enabled, switched off, and a stale port left behind by a crash.
        let off = McpConfigFile { port: 0, token: "t".into() };
        let closed = {
            let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            McpConfigFile { port: l.local_addr().unwrap().port(), token: "t".into() }
        };
        for cfg in [None, Some(&off), Some(&closed)] {
            let (init, _) = ask(cfg, INIT, &tracker, &cache).await;
            assert_eq!(init["id"], 0);
            assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
            assert_eq!(init["result"]["capabilities"]["tools"]["listChanged"], true);
            assert_eq!(init["result"]["serverInfo"]["name"], "rocket-studio");

            let ping = r#"{"jsonrpc":"2.0","id":9,"method":"ping"}"#;
            assert_eq!(ask(cfg, ping, &tracker, &cache).await.0["result"], serde_json::json!({}));
            let (list, _) = ask(cfg, LIST, &tracker, &cache).await;
            assert_eq!(list["result"]["tools"], serde_json::json!([]));

            let (call, _) = ask(cfg, CALL, &tracker, &cache).await;
            assert_eq!(call["result"]["isError"], true);
            assert_eq!(call["result"]["content"][0]["text"], NOT_RUNNING);
        }

        // Opening the app afterwards announces its tools, once.
        assert!(tracker.observe(Some("v1")));
        assert!(!tracker.observe(Some("v1")));
    }

    #[tokio::test]
    async fn bridge_remembers_the_tool_list_for_the_next_offline_start() {
        let cache = temp_cache();
        let tools = serde_json::json!([{ "name": "get_overview" }]);
        let app = fake_app(
            "v1",
            serde_json::json!({ "result": { "tools": tools, "instructions": "from the app" } }),
        )
        .await;
        let online = BridgeVersionTracker::default();
        ask(Some(&app), INIT, &online, &cache).await;
        assert_eq!(ask(Some(&app), LIST, &online, &cache).await.0["result"]["tools"], tools);

        let tracker = BridgeVersionTracker::default();
        let (init, _) = ask(None, INIT, &tracker, &cache).await;
        assert_eq!(init["result"]["instructions"], "from the app");
        assert_eq!(ask(None, LIST, &tracker, &cache).await.0["result"]["tools"], tools);

        // Same version: nothing to refresh. An updated app: refresh.
        assert!(!ask(Some(&app), CALL, &tracker, &cache).await.1);
        let updated = fake_app("v2", serde_json::json!({ "result": {} })).await;
        assert!(ask(Some(&updated), CALL, &tracker, &cache).await.1);
        let _ = fs::remove_dir_all(cache.parent().unwrap());
    }

    #[tokio::test]
    async fn bridge_handshake_survives_an_unusable_window_but_keeps_real_refusals() {
        let cache = temp_cache();
        let tracker = BridgeVersionTracker::default();
        let no_window = fake_app(
            "v1",
            serde_json::json!({ "error": { "code": INTERNAL_ERROR_CODE, "message": "no window" } }),
        )
        .await;
        assert!(ask(Some(&no_window), INIT, &tracker, &cache).await.0["result"].is_object());

        let refusing = fake_app(
            "v1",
            serde_json::json!({ "error": { "code": -32602, "message": "Invalid params" } }),
        )
        .await;
        let (init, _) = ask(Some(&refusing), INIT, &tracker, &cache).await;
        assert_eq!(init["error"]["code"], -32602);
    }

    #[tokio::test]
    async fn bridge_refreshes_a_fallback_list_once_the_stuck_window_recovers() {
        // The app's HTTP side is up throughout; its window answers only once `ready` is set.
        let (ready_tx, ready_rx) = watch::channel(false);
        let (connected_tx, mut connected_rx) = mpsc::unbounded_channel::<()>();
        let (notify_tx, _) = broadcast::channel(8);
        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = Router::new().fallback(move |req: Request| {
            let (notify_tx, shutdown_rx) = (notify_tx.clone(), shutdown_rx.clone());
            let (mut ready_rx, connected_tx) = (ready_rx.clone(), connected_tx.clone());
            async move {
                let version = Mutex::new("v1".to_string());
                if req.method() == Method::GET {
                    let _ = connected_tx.send(());
                    return build_sse_response(&notify_tx, shutdown_rx, &version);
                }
                let _ = ready_rx.wait_for(|r| *r).await;
                let reply = serde_json::json!({ "jsonrpc": "2.0", "id": 0, "result": {} });
                attach_tools_version(json_body(StatusCode::OK, reply.to_string()), &version)
            }
        });
        tokio::spawn(async move { axum::serve(listener, router).await });

        let (out, client_side) = tokio::io::duplex(4096);
        let mut lines = BufReader::new(client_side).lines();
        let tracker = Arc::new(BridgeVersionTracker::default());
        let (stop_tx, stop_rx) = watch::channel(false);
        let watcher = tokio::spawn(watch_notifications(
            reqwest::Client::builder().no_proxy().build().unwrap(),
            Arc::new(tokio::sync::Mutex::new(out)),
            Arc::clone(&tracker),
            move || Some(McpConfigFile { port, token: "t".into() }),
            stop_rx,
        ));
        connected_rx.recv().await.unwrap();
        while tracker.current().is_none() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        // `tools/list` timed out and the client got an empty list.
        tracker.served_offline(None);
        let early = tokio::time::timeout(Duration::from_millis(300), lines.next_line()).await;
        assert!(early.is_err(), "the window is still stuck");

        ready_tx.send(true).unwrap();
        let note = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .expect("the client must be told to list the tools again");
        assert_eq!(note.unwrap().unwrap(), TOOLS_LIST_CHANGED_NOTIFICATION);
        stop_tx.send(true).unwrap();
        watcher.await.unwrap();
    }

    #[test]
    fn bridge_supports_the_same_protocol_versions_as_the_window() {
        let ts = include_str!("../../../shared/mcp/protocol.ts");
        let list = SUPPORTED_PROTOCOL_VERSIONS.map(|v| format!("'{v}'")).join(", ");
        assert!(ts.contains(&format!("SUPPORTED_PROTOCOL_VERSIONS = [{list}]")));
    }

    #[tokio::test]
    async fn bridge_handles_malformed_json_batches_and_bounded_lines() {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // Malformed JSON returns -32700 Parse error instead of dropping silently
        let bad = forward_with_config(&client, None, "{not-json").await.unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&bad).unwrap();
        assert_eq!(parsed["error"]["code"], -32700);
        assert!(parsed["id"].is_null());

        // Batch returns -32600
        let batch = forward_with_config(&client, None, "[{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}]")
            .await
            .unwrap();
        let parsed_batch: serde_json::Value = serde_json::from_str(&batch).unwrap();
        assert_eq!(parsed_batch["error"]["code"], -32600);

        // Notification when not running returns None
        assert!(forward_with_config(
            &client,
            None,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#
        )
        .await
        .is_none());

        // Bounded line reader rejects oversized lines without OOM and continues reading next line
        let input = format!("{}\n{{\"ok\":true}}\n", "A".repeat(64));
        let mut cursor = BufReader::new(std::io::Cursor::new(input.into_bytes()));
        assert_eq!(read_bounded_line(&mut cursor, 32).await.unwrap(), BoundedLine::TooLarge);
        assert_eq!(
            read_bounded_line(&mut cursor, 32).await.unwrap(),
            BoundedLine::Line("{\"ok\":true}".to_string())
        );
        assert_eq!(read_bounded_line(&mut cursor, 32).await.unwrap(), BoundedLine::Eof);
    }
}
