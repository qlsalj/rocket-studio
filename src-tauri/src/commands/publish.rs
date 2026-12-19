use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, Method, Response, StatusCode};
use axum::Router;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::Utc;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use tauri::State;
use tokio::net::TcpListener;
use tokio::sync::oneshot;

use crate::commands::constant_time_eq;
use crate::error::AppError;

pub const DEFAULT_LAN_TTL_SEC: u64 = 600;
pub const DEFAULT_LOOPBACK_TTL_SEC: u64 = 120;
const MAX_TTL_SEC: u64 = 86_400;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanIpInfo {
    pub name: String,
    pub ip: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishLanResult {
    pub url: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishOnceResult {
    pub url: String,
}

#[derive(Default)]
pub struct PublishState {
    lan_shutdown: Mutex<Option<oneshot::Sender<()>>>,
    loopback_shutdown: Mutex<Option<oneshot::Sender<()>>>,
    lan_gen: AtomicU64,
    loopback_gen: AtomicU64,
}

impl PublishState {
    fn stop_lan(&self) -> u64 {
        let gen = self.lan_gen.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut guard) = self.lan_shutdown.lock() {
            if let Some(prev) = guard.take() {
                let _ = prev.send(());
            }
        }
        gen
    }

    fn install_lan_if_current(&self, expected_gen: u64, next: oneshot::Sender<()>) -> bool {
        if let Ok(mut guard) = self.lan_shutdown.lock() {
            if self.lan_gen.load(Ordering::SeqCst) != expected_gen {
                return false;
            }
            if let Some(prev) = guard.take() {
                let _ = prev.send(());
            }
            *guard = Some(next);
            true
        } else {
            false
        }
    }

    fn stop_loopback(&self) -> u64 {
        let gen = self.loopback_gen.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut guard) = self.loopback_shutdown.lock() {
            if let Some(prev) = guard.take() {
                let _ = prev.send(());
            }
        }
        gen
    }

    fn install_loopback_if_current(&self, expected_gen: u64, next: oneshot::Sender<()>) -> bool {
        if let Ok(mut guard) = self.loopback_shutdown.lock() {
            if self.loopback_gen.load(Ordering::SeqCst) != expected_gen {
                return false;
            }
            if let Some(prev) = guard.take() {
                let _ = prev.send(());
            }
            *guard = Some(next);
            true
        } else {
            false
        }
    }

    pub fn shutdown_sync(&self) {
        self.stop_lan();
        self.stop_loopback();
    }
}

impl Drop for PublishState {
    fn drop(&mut self) {
        self.shutdown_sync();
    }
}

pub fn shutdown_sync(state: &PublishState) {
    state.shutdown_sync();
}

pub fn is_private_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn validate_file_name(file_name: &str) -> Result<String, AppError> {
    let trimmed = file_name.trim();
    if trimmed.is_empty()
        || trimmed.len() > 255
        || trimmed.starts_with('.')
        || trimmed.contains("..")
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(AppError::new(
            "INVALID_FILE_NAME",
            "分享文件名无效，请重新选择文件。",
        ));
    }
    Ok(trimmed.to_string())
}

fn parse_bind_ipv4(bind_ip: &str) -> Result<Ipv4Addr, AppError> {
    let ip: Ipv4Addr = bind_ip.trim().parse().map_err(|_| {
        AppError::new(
            "INVALID_BIND_IP",
            format!("「{}」不是有效的 IPv4 地址。", bind_ip.trim()),
        )
    })?;
    if !is_private_ipv4(ip) && !ip.is_loopback() {
        return Err(AppError::new(
            "INVALID_BIND_IP",
            format!(
                "无法使用「{}」分享，请选择局域网 IPv4 地址或本机回环地址。",
                ip
            ),
        ));
    }
    Ok(ip)
}

pub fn list_lan_ips_impl() -> Result<Vec<LanIpInfo>, AppError> {
    let ifaces = if_addrs::get_if_addrs()
        .map_err(|e| AppError::new("NET_IFACE_ERROR", format!("无法获取本机网络地址。{e}")))?;

    let mut seen = HashSet::new();
    let mut results = Vec::new();
    for iface in ifaces {
        if let IpAddr::V4(v4) = iface.ip() {
            if is_private_ipv4(v4) && seen.insert(v4) {
                results.push(LanIpInfo {
                    name: iface.name,
                    ip: v4.to_string(),
                });
            }
        }
    }

    results.sort_by(|a, b| {
        let rank = |name: &str| match name {
            "en0" | "Wi-Fi" | "wlan0" => 0,
            "en1" | "eth0" => 1,
            _ => 2,
        };
        rank(&a.name)
            .cmp(&rank(&b.name))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.ip.cmp(&b.ip))
    });

    Ok(results)
}

#[tauri::command]
pub fn list_lan_ips() -> Result<Vec<LanIpInfo>, AppError> {
    list_lan_ips_impl()
}

pub async fn publish_lan_start_with_duration(
    state: &PublishState,
    text: String,
    file_name: String,
    ttl: Duration,
    bind_ip: String,
) -> Result<PublishLanResult, AppError> {
    let file_name = validate_file_name(&file_name)?;
    if !file_name.to_ascii_lowercase().ends_with(".conf") {
        return Err(AppError::new(
            "INVALID_FILE_NAME",
            "局域网分享仅支持小火箭 .conf 文件。",
        ));
    }
    let ip = parse_bind_ipv4(&bind_ip)?;
    if ttl.is_zero() || ttl > Duration::from_secs(MAX_TTL_SEC) {
        return Err(AppError::new(
            "INVALID_TTL",
            format!("分享时长须为 1 到 {MAX_TTL_SEC} 秒。"),
        ));
    }

    // Stop any previous LAN server before starting a new one (single active LAN publish)
    let my_gen = state.stop_lan();

    let token = generate_token();
    let expected_path = format!("/{token}/{file_name}");

    let listener = TcpListener::bind(SocketAddr::from((ip, 0)))
        .await
        .map_err(|e| AppError::new("BIND_ERROR", format!("无法在 {ip} 上开启局域网分享。{e}")))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| AppError::new("BIND_ERROR", format!("无法获取分享端口。{e}")))?;

    let expires_instant = Instant::now() + ttl;
    let expires_at = (Utc::now()
        + chrono::Duration::from_std(ttl).unwrap_or_else(|_| chrono::Duration::seconds(600)))
    .to_rfc3339();

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    if !state.install_lan_if_current(my_gen, shutdown_tx) {
        return Err(AppError::new(
            "PUBLISH_CANCELLED",
            "本次局域网分享已取消或被新的分享请求替代。",
        ));
    }

    let shared_path = Arc::new(expected_path.clone());
    let shared_text = Arc::new(text);

    let app = Router::new().fallback(move |req: Request| {
        let shared_path = Arc::clone(&shared_path);
        let shared_text = Arc::clone(&shared_text);
        async move {
            if Instant::now() >= expires_instant {
                return Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .header(header::CONNECTION, "close")
                    .body(Body::empty())
                    .unwrap();
            }
            if req.method() == Method::GET
                && constant_time_eq(req.uri().path().as_bytes(), shared_path.as_bytes())
            {
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                    .header(header::CACHE_CONTROL, "no-store")
                    .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                    .header(header::CONNECTION, "close")
                    .body(Body::from((*shared_text).clone()))
                    .unwrap()
            } else {
                Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .header(header::CONNECTION, "close")
                    .body(Body::empty())
                    .unwrap()
            }
        }
    });

    tokio::spawn(async move {
        let server = axum::serve(listener, app).with_graceful_shutdown(async move {
            tokio::select! {
                _ = shutdown_rx => {}
                _ = tokio::time::sleep(ttl) => {}
            }
        });
        let _ = server.await;
    });

    Ok(PublishLanResult {
        url: format!("http://{}:{}{}", ip, local_addr.port(), expected_path),
        expires_at,
    })
}

pub async fn publish_lan_start_impl(
    state: &PublishState,
    text: String,
    file_name: String,
    ttl_sec: Option<u64>,
    bind_ip: String,
) -> Result<PublishLanResult, AppError> {
    let ttl_sec = ttl_sec.unwrap_or(DEFAULT_LAN_TTL_SEC);
    publish_lan_start_with_duration(
        state,
        text,
        file_name,
        Duration::from_secs(ttl_sec),
        bind_ip,
    )
    .await
}

#[tauri::command]
pub async fn publish_lan_start(
    state: State<'_, PublishState>,
    text: String,
    file_name: String,
    ttl_sec: Option<u64>,
    bind_ip: String,
) -> Result<PublishLanResult, AppError> {
    publish_lan_start_impl(&state, text, file_name, ttl_sec, bind_ip).await
}

pub fn publish_lan_stop_impl(state: &PublishState) -> Result<(), AppError> {
    state.stop_lan();
    Ok(())
}

#[tauri::command]
pub fn publish_lan_stop(state: State<'_, PublishState>) -> Result<(), AppError> {
    publish_lan_stop_impl(&state)
}

pub async fn publish_loopback_once_with_duration(
    state: &PublishState,
    text: String,
    file_name: String,
    ttl: Duration,
) -> Result<PublishOnceResult, AppError> {
    let file_name = validate_file_name(&file_name)?;
    if ttl.is_zero() || ttl > Duration::from_secs(MAX_TTL_SEC) {
        return Err(AppError::new(
            "INVALID_TTL",
            format!("分享时长须为 1 到 {MAX_TTL_SEC} 秒。"),
        ));
    }

    let my_gen = state.stop_loopback();

    let token = generate_token();
    let expected_path = format!("/{token}/{file_name}");

    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .map_err(|e| AppError::new("BIND_ERROR", format!("无法在本机创建临时下载链接。{e}")))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| AppError::new("BIND_ERROR", format!("无法获取分享端口。{e}")))?;

    let expires_instant = Instant::now() + ttl;
    let (manual_tx, manual_rx) = oneshot::channel::<()>();
    if !state.install_loopback_if_current(my_gen, manual_tx) {
        return Err(AppError::new(
            "PUBLISH_CANCELLED",
            "本次临时链接请求已取消或被新请求替代。",
        ));
    }

    let (served_tx, served_rx) = oneshot::channel::<()>();
    let served_tx = Arc::new(Mutex::new(Some(served_tx)));
    let consumed = Arc::new(AtomicBool::new(false));
    let shared_path = Arc::new(expected_path.clone());
    let shared_text = Arc::new(text);

    let app = Router::new().fallback(move |req: Request| {
        let shared_path = Arc::clone(&shared_path);
        let shared_text = Arc::clone(&shared_text);
        let consumed = Arc::clone(&consumed);
        let served_tx = Arc::clone(&served_tx);
        async move {
            if Instant::now() >= expires_instant {
                return Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .header(header::CONNECTION, "close")
                    .body(Body::empty())
                    .unwrap();
            }
            if req.method() == Method::GET
                && constant_time_eq(req.uri().path().as_bytes(), shared_path.as_bytes())
                && consumed
                    .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
            {
                if let Ok(mut guard) = served_tx.lock() {
                    if let Some(tx) = guard.take() {
                        let _ = tx.send(());
                    }
                }
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                    .header(header::CACHE_CONTROL, "no-store")
                    .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                    .header(header::CONNECTION, "close")
                    .body(Body::from((*shared_text).clone()))
                    .unwrap();
            }
            Response::builder()
                .status(StatusCode::NOT_FOUND)
                .header(header::CONNECTION, "close")
                .body(Body::empty())
                .unwrap()
        }
    });

    tokio::spawn(async move {
        let server = axum::serve(listener, app).with_graceful_shutdown(async move {
            tokio::select! {
                _ = manual_rx => {}
                _ = served_rx => {}
                _ = tokio::time::sleep(ttl) => {}
            }
        });
        let _ = server.await;
    });

    Ok(PublishOnceResult {
        url: format!("http://127.0.0.1:{}{}", local_addr.port(), expected_path),
    })
}

pub async fn publish_loopback_once_impl(
    state: &PublishState,
    text: String,
    file_name: String,
    ttl_sec: Option<u64>,
) -> Result<PublishOnceResult, AppError> {
    let ttl_sec = ttl_sec.unwrap_or(DEFAULT_LOOPBACK_TTL_SEC);
    publish_loopback_once_with_duration(state, text, file_name, Duration::from_secs(ttl_sec)).await
}

#[tauri::command]
pub async fn publish_loopback_once(
    state: State<'_, PublishState>,
    text: String,
    file_name: String,
    ttl_sec: Option<u64>,
) -> Result<PublishOnceResult, AppError> {
    publish_loopback_once_impl(&state, text, file_name, ttl_sec).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_client() -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap()
    }

    #[test]
    fn private_ipv4_filter_matches_rfc1918_only() {
        assert!(is_private_ipv4(Ipv4Addr::new(10, 0, 0, 1)));
        assert!(is_private_ipv4(Ipv4Addr::new(172, 16, 0, 1)));
        assert!(is_private_ipv4(Ipv4Addr::new(172, 31, 255, 254)));
        assert!(is_private_ipv4(Ipv4Addr::new(192, 168, 1, 100)));

        assert!(!is_private_ipv4(Ipv4Addr::new(127, 0, 0, 1)));
        assert!(!is_private_ipv4(Ipv4Addr::new(169, 254, 1, 1)));
        assert!(!is_private_ipv4(Ipv4Addr::new(198, 18, 0, 1)));
        assert!(!is_private_ipv4(Ipv4Addr::new(172, 15, 0, 1)));
        assert!(!is_private_ipv4(Ipv4Addr::new(172, 32, 0, 1)));
        assert!(!is_private_ipv4(Ipv4Addr::new(8, 8, 8, 8)));
        assert!(!is_private_ipv4(Ipv4Addr::new(0, 0, 0, 0)));
    }

    #[tokio::test]
    async fn publish_lan_rejects_yaml_and_unsafe_filenames() {
        let state = PublishState::default();
        let err = publish_lan_start_with_duration(
            &state,
            "mixed-port: 7890\n".to_string(),
            "mihomo.yaml".to_string(),
            Duration::from_secs(30),
            "127.0.0.1".to_string(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "INVALID_FILE_NAME");

        assert!(validate_file_name("中文.conf").is_err());
        assert!(validate_file_name(".hidden.conf").is_err());
        assert!(validate_file_name("../a.conf").is_err());
        assert!(validate_file_name("a%20b.conf").is_err());
        assert!(validate_file_name("rocket-studio.conf").is_ok());
    }

    #[tokio::test]
    async fn publish_lan_valid_token_wrong_token_and_stop() {
        let state = PublishState::default();
        let client = test_client();

        let res = publish_lan_start_with_duration(
            &state,
            "[General]\nipv6 = false\n".to_string(),
            "rocket-studio.conf".to_string(),
            Duration::from_secs(30),
            "127.0.0.1".to_string(),
        )
        .await
        .unwrap();

        let parsed = url::Url::parse(&res.url).unwrap();
        let origin = format!("http://{}:{}", parsed.host_str().unwrap(), parsed.port().unwrap());

        // Wrong token -> 404
        let wrong = client
            .get(format!("{origin}/wrong-token/rocket-studio.conf"))
            .send()
            .await
            .unwrap();
        assert_eq!(wrong.status(), StatusCode::NOT_FOUND);

        // Wrong filename -> 404
        let wrong_file = client
            .get(format!("{}.extra", res.url))
            .send()
            .await
            .unwrap();
        assert_eq!(wrong_file.status(), StatusCode::NOT_FOUND);

        // Non-GET method -> 404
        let post = client.post(&res.url).send().await.unwrap();
        assert_eq!(post.status(), StatusCode::NOT_FOUND);

        // Valid token -> 200 with exact headers and body
        let ok = client.get(&res.url).send().await.unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(
            ok.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("text/plain; charset=utf-8")
        );
        assert_eq!(
            ok.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(ok.text().await.unwrap(), "[General]\nipv6 = false\n");

        // Stop shuts down server
        publish_lan_stop_impl(&state).unwrap();
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(client.get(&res.url).send().await.is_err());
    }

    #[tokio::test]
    async fn publish_lan_replaces_previous_active_server() {
        let state = PublishState::default();
        let client = test_client();

        let first = publish_lan_start_with_duration(
            &state,
            "first".to_string(),
            "first.conf".to_string(),
            Duration::from_secs(30),
            "127.0.0.1".to_string(),
        )
        .await
        .unwrap();

        let second = publish_lan_start_with_duration(
            &state,
            "second".to_string(),
            "second.conf".to_string(),
            Duration::from_secs(30),
            "127.0.0.1".to_string(),
        )
        .await
        .unwrap();

        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(client.get(&first.url).send().await.is_err());

        let resp = client.get(&second.url).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.text().await.unwrap(), "second");

        publish_lan_stop_impl(&state).unwrap();
    }

    #[tokio::test]
    async fn publish_lan_ttl_expiry_shuts_down_server() {
        let state = PublishState::default();
        let client = test_client();

        let res = publish_lan_start_with_duration(
            &state,
            "ephemeral-conf".to_string(),
            "test.conf".to_string(),
            Duration::from_millis(250),
            "127.0.0.1".to_string(),
        )
        .await
        .unwrap();

        // Works before TTL expires
        let first = client.get(&res.url).send().await.unwrap();
        assert_eq!(first.status(), StatusCode::OK);
        assert_eq!(first.text().await.unwrap(), "ephemeral-conf");

        // After TTL expires, server shuts down (connection refused or 404)
        tokio::time::sleep(Duration::from_millis(400)).await;
        match client.get(&res.url).send().await {
            Err(_) => {} // Server closed socket as expected
            Ok(resp) => assert_eq!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "Expected connection closed or 404 after TTL expiry"
            ),
        }
    }

    #[tokio::test]
    async fn publish_loopback_once_serves_once_then_rejects_second_request() {
        let state = PublishState::default();
        let client = test_client();

        let res = publish_loopback_once_with_duration(
            &state,
            "mixed-port: 7890\n".to_string(),
            "rocket-studio.yaml".to_string(),
            Duration::from_secs(30),
        )
        .await
        .unwrap();

        assert!(res.url.starts_with("http://127.0.0.1:"));

        let parsed = url::Url::parse(&res.url).unwrap();
        let origin = format!("http://127.0.0.1:{}", parsed.port().unwrap());

        // Wrong token gets 404 and does not consume the one-time token
        let wrong = client
            .get(format!("{origin}/invalid/rocket-studio.yaml"))
            .send()
            .await
            .unwrap();
        assert_eq!(wrong.status(), StatusCode::NOT_FOUND);

        // First valid request succeeds with exact headers
        let first = client.get(&res.url).send().await.unwrap();
        assert_eq!(first.status(), StatusCode::OK);
        assert_eq!(
            first
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("text/plain; charset=utf-8")
        );
        assert_eq!(
            first
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(first.text().await.unwrap(), "mixed-port: 7890\n");

        // Give graceful shutdown a brief moment, then verify second request fails or returns 404
        tokio::time::sleep(Duration::from_millis(60)).await;
        match client.get(&res.url).send().await {
            Err(_) => {} // Server closed immediately after first download
            Ok(resp) => assert_eq!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "Second request to publish_loopback_once must not succeed"
            ),
        }
    }
}
