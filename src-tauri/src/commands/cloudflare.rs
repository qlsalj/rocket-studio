//! Publish the exported config to the user's own Cloudflare account as a subscription link.
//!
//! Workers + KV: the config text goes into a KV namespace, and a small Worker serves it at
//! `https://rocket-studio-subs.<subdomain>.workers.dev/<token>/shadowrocket.conf` (and
//! `.../mihomo.yaml`). The Worker answers only a Shadowrocket (or Mihomo / Clash-family)
//! User-Agent and a 404 otherwise. Both are created on the first publish.
//!
//! Secrets: the account ID and API token, and each project's link token, live only in the
//! system keychain (the same vault item as subscription links). The API token is never returned
//! to the web view and never appears in an error message. KV keys are `sha256(token):format`,
//! so the KV listing in the dashboard never shows a working link.

use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::Utc;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::commands::secrets::{vault_read, vault_remove, vault_write};
use crate::error::{redact_urls_in_text, AppError};

const CF_API: &str = "https://api.cloudflare.com/client/v4";
pub(crate) const WORKER_NAME: &str = "rocket-studio-subs";
pub(crate) const KV_TITLE: &str = "rocket-studio-subs";
const WORKER_JS: &str = include_str!("cf_worker.js");
const COMPATIBILITY_DATE: &str = "2024-09-23";

/// Vault scope for the account-wide credentials (not a real project id).
const CRED_SCOPE: &str = "__cloudflare__";
const K_ACCOUNT: &str = "cf.accountId";
const K_API_TOKEN: &str = "cf.apiToken";
/// Per-project keys (vault scope = project id)
const K_LINK_TOKEN: &str = "cf.linkToken";
const K_SUBDOMAIN: &str = "cf.subdomain";
const K_PUBLISHED_AT: &str = "cf.publishedAt";
const K_FORMATS: &str = "cf.formats";
/// The account the link lives in: revoking or rotating needs that account's credentials
const K_PUB_ACCOUNT: &str = "cf.account";
const PUBLICATION_KEYS: [&str; 5] = [
    K_LINK_TOKEN,
    K_SUBDOMAIN,
    K_PUBLISHED_AT,
    K_FORMATS,
    K_PUB_ACCOUNT,
];

const FORMATS: [(&str, &str); 2] = [
    ("shadowrocket", "shadowrocket.conf"),
    ("mihomo", "mihomo.yaml"),
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CfPublished {
    pub shadowrocket_url: Option<String>,
    pub mihomo_url: Option<String>,
    pub published_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CfStatus {
    pub configured: bool,
    /// Last 4 characters of the account ID, to tell accounts apart without showing it
    pub account_hint: Option<String>,
    pub published: Option<CfPublished>,
    /// Last 4 characters of the account the published link lives in
    pub published_account_hint: Option<String>,
    /// The link lives in a different account than the saved credentials
    pub account_mismatch: bool,
}

pub(crate) struct CfClient {
    http: reqwest::Client,
    base: String,
    account_id: String,
    api_token: String,
}

fn cf_error(code: &str, message: impl Into<String>) -> AppError {
    AppError::new(code, redact_urls_in_text(&message.into()))
}

pub(crate) fn validate_account_id(raw: &str) -> Result<String, AppError> {
    let id = raw.trim().to_ascii_lowercase();
    if id.len() == 32 && id.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(id)
    } else {
        Err(AppError::new(
            "CF_BAD_ACCOUNT_ID",
            "Account ID 应是 32 位十六进制字符（Cloudflare 后台右侧「Account ID」）",
        ))
    }
}

pub(crate) fn validate_api_token(raw: &str) -> Result<String, AppError> {
    let token = raw.trim();
    if token.is_empty()
        || token.len() > 256
        || token.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(AppError::new(
            "CF_BAD_TOKEN",
            "API 令牌格式不对：应是一整串字符，不含空格",
        ));
    }
    Ok(token.to_string())
}

pub(crate) fn new_link_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

pub(crate) fn kv_key(link_token: &str, format: &str) -> String {
    let digest = Sha256::digest(link_token.as_bytes());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    format!("{hex}:{format}")
}

pub(crate) fn link_url(subdomain: &str, link_token: &str, file: &str) -> String {
    format!("https://{WORKER_NAME}.{subdomain}.workers.dev/{link_token}/{file}")
}

fn multipart_worker_body(namespace_id: &str, boundary: &str) -> Vec<u8> {
    let metadata = json!({
        "main_module": "worker.js",
        "compatibility_date": COMPATIBILITY_DATE,
        "bindings": [{ "type": "kv_namespace", "name": "SUBS", "namespace_id": namespace_id }],
    });
    let mut body = String::new();
    body.push_str(&format!("--{boundary}\r\n"));
    body.push_str("Content-Disposition: form-data; name=\"metadata\"\r\n");
    body.push_str("Content-Type: application/json\r\n\r\n");
    body.push_str(&metadata.to_string());
    body.push_str(&format!("\r\n--{boundary}\r\n"));
    body.push_str("Content-Disposition: form-data; name=\"worker.js\"; filename=\"worker.js\"\r\n");
    body.push_str("Content-Type: application/javascript+module\r\n\r\n");
    body.push_str(WORKER_JS);
    body.push_str(&format!("\r\n--{boundary}--\r\n"));
    body.into_bytes()
}

impl CfClient {
    pub(crate) fn new(base: &str, account_id: &str, api_token: &str) -> Result<Self, AppError> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .user_agent("RocketStudio")
            .build()
            .map_err(|e| cf_error("CF_HTTP", format!("无法创建网络客户端：{e}")))?;
        Ok(Self {
            http,
            base: base.trim_end_matches('/').to_string(),
            account_id: account_id.to_string(),
            api_token: api_token.to_string(),
        })
    }

    fn url(&self, path: &str) -> String {
        format!("{}/accounts/{}{}", self.base, self.account_id, path)
    }

    /// One Cloudflare API call; unwraps the `{ success, errors, result }` envelope.
    async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<(Vec<u8>, String)>,
    ) -> Result<Value, AppError> {
        let mut req = self
            .http
            .request(method, self.url(path))
            .bearer_auth(&self.api_token);
        if let Some((bytes, content_type)) = body {
            req = req
                .header(reqwest::header::CONTENT_TYPE, content_type)
                .body(bytes);
        }
        let resp = req.send().await.map_err(|e| {
            cf_error(
                "CF_NETWORK",
                format!("连不上 Cloudflare：{}", e.without_url()),
            )
        })?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        let ok = status.is_success()
            && parsed
                .get("success")
                .and_then(Value::as_bool)
                .unwrap_or(false);
        if ok {
            return Ok(parsed.get("result").cloned().unwrap_or(Value::Null));
        }
        let first = parsed.get("errors").and_then(|e| e.get(0));
        let code = first.and_then(|e| e.get("code")).and_then(Value::as_i64);
        let message = first
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if status == reqwest::StatusCode::UNAUTHORIZED
            || status == reqwest::StatusCode::FORBIDDEN
            // 9106 / 6111: malformed or unknown token (Cloudflare answers these with HTTP 400)
            || matches!(code, Some(10000) | Some(10001) | Some(9106) | Some(9109) | Some(6003) | Some(6111) | Some(7003))
            || message.to_ascii_lowercase().contains("authentication")
        {
            return Err(cf_error(
                "CF_AUTH",
                "Cloudflare 拒绝了这个令牌：检查 Account ID 是否对应，令牌是否有「Workers 脚本：编辑」和「Workers KV 存储：编辑」权限",
            ));
        }
        Err(cf_error(
            "CF_API",
            format!(
                "Cloudflare 返回错误（HTTP {}{}）{}",
                status.as_u16(),
                code.map(|c| format!("，代码 {c}")).unwrap_or_default(),
                if message.is_empty() {
                    String::new()
                } else {
                    format!("：{message}")
                }
            ),
        ))
    }

    async fn call_json(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Value,
    ) -> Result<Value, AppError> {
        self.call(
            method,
            path,
            Some((body.to_string().into_bytes(), "application/json".into())),
        )
        .await
    }

    /// The account's `<subdomain>.workers.dev`. A new account has none until Workers is opened once.
    pub(crate) async fn subdomain(&self) -> Result<String, AppError> {
        let res = self
            .call(reqwest::Method::GET, "/workers/subdomain", None)
            .await;
        let missing = || {
            AppError::new(
                "CF_NO_SUBDOMAIN",
                "这个账号还没有 workers.dev 子域：在 Cloudflare 后台打开一次「Workers 和 Pages」，按提示设好子域后再试",
            )
        };
        match res {
            Ok(v) => v
                .get("subdomain")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .ok_or_else(missing),
            Err(e) if e.code == "CF_API" && e.message.contains("10007") => Err(missing()),
            Err(e) => Err(e),
        }
    }

    pub(crate) async fn ensure_namespace(&self) -> Result<String, AppError> {
        let list = self
            .call(
                reqwest::Method::GET,
                "/storage/kv/namespaces?per_page=100",
                None,
            )
            .await?;
        if let Some(found) = list.as_array().and_then(|items| {
            items
                .iter()
                .find(|n| n.get("title").and_then(Value::as_str) == Some(KV_TITLE))
        }) {
            if let Some(id) = found.get("id").and_then(Value::as_str) {
                return Ok(id.to_string());
            }
        }
        let created = self
            .call_json(
                reqwest::Method::POST,
                "/storage/kv/namespaces",
                json!({ "title": KV_TITLE }),
            )
            .await?;
        created
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| AppError::new("CF_API", "创建 KV 命名空间后没有拿到 ID"))
    }

    pub(crate) async fn upload_worker(&self, namespace_id: &str) -> Result<(), AppError> {
        let boundary = format!(
            "rocketstudio{}",
            new_link_token()[..16].replace(['-', '_'], "x")
        );
        let body = multipart_worker_body(namespace_id, &boundary);
        self.call(
            reqwest::Method::PUT,
            &format!("/workers/scripts/{WORKER_NAME}"),
            Some((body, format!("multipart/form-data; boundary={boundary}"))),
        )
        .await?;
        self.call_json(
            reqwest::Method::POST,
            &format!("/workers/scripts/{WORKER_NAME}/subdomain"),
            json!({ "enabled": true, "previews_enabled": false }),
        )
        .await?;
        Ok(())
    }

    pub(crate) async fn put_value(
        &self,
        namespace_id: &str,
        key: &str,
        text: &str,
    ) -> Result<(), AppError> {
        self.call(
            reqwest::Method::PUT,
            &format!("/storage/kv/namespaces/{namespace_id}/values/{key}"),
            Some((text.as_bytes().to_vec(), "text/plain; charset=utf-8".into())),
        )
        .await
        .map(|_| ())
    }

    pub(crate) async fn delete_value(&self, namespace_id: &str, key: &str) -> Result<(), AppError> {
        match self
            .call(
                reqwest::Method::DELETE,
                &format!("/storage/kv/namespaces/{namespace_id}/values/{key}"),
                None,
            )
            .await
        {
            Ok(_) => Ok(()),
            // Already gone is fine
            Err(e) if e.code == "CF_API" && e.message.contains("HTTP 404") => Ok(()),
            Err(e) => Err(e),
        }
    }
}

/// What one publish wrote, so the command can store it.
#[derive(Debug)]
pub(crate) struct PublishOutcome {
    pub subdomain: String,
    pub formats: Vec<String>,
    pub urls: CfPublished,
}

/// Create (or update) the KV namespace and Worker, write this project's config under
/// `link_token`, remove formats not given, and drop `old_token`'s entries (a rotated link).
pub(crate) async fn publish_with(
    client: &CfClient,
    link_token: &str,
    old_token: Option<&str>,
    texts: &[(&str, Option<&str>)],
) -> Result<PublishOutcome, AppError> {
    let subdomain = client.subdomain().await?;
    let namespace_id = client.ensure_namespace().await?;
    client.upload_worker(&namespace_id).await?;

    let mut formats = Vec::new();
    let mut urls = CfPublished {
        shadowrocket_url: None,
        mihomo_url: None,
        published_at: Utc::now().to_rfc3339(),
    };
    for (format, file) in FORMATS {
        let text = texts
            .iter()
            .find(|(f, _)| *f == format)
            .and_then(|(_, t)| *t);
        let key = kv_key(link_token, format);
        match text {
            Some(t) if !t.trim().is_empty() => {
                client.put_value(&namespace_id, &key, t).await?;
                formats.push(format.to_string());
                let url = Some(link_url(&subdomain, link_token, file));
                if format == "shadowrocket" {
                    urls.shadowrocket_url = url;
                } else {
                    urls.mihomo_url = url;
                }
            }
            _ => client.delete_value(&namespace_id, &key).await?,
        }
    }
    if let Some(old) = old_token.filter(|o| *o != link_token) {
        for (format, _) in FORMATS {
            client
                .delete_value(&namespace_id, &kv_key(old, format))
                .await?;
        }
    }
    Ok(PublishOutcome {
        subdomain,
        formats,
        urls,
    })
}

pub(crate) async fn unpublish_with(client: &CfClient, link_token: &str) -> Result<(), AppError> {
    let namespace_id = client.ensure_namespace().await?;
    for (format, _) in FORMATS {
        client
            .delete_value(&namespace_id, &kv_key(link_token, format))
            .await?;
    }
    Ok(())
}

// ---------- Keychain glue ----------

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| AppError::new("TASK_ERROR", format!("系统钥匙串操作失败。{e}")))?
}

async fn load_client() -> Result<CfClient, AppError> {
    let creds = blocking(|| vault_read(CRED_SCOPE, &[K_ACCOUNT, K_API_TOKEN])).await?;
    match (creds.get(K_ACCOUNT), creds.get(K_API_TOKEN)) {
        (Some(account), Some(token)) => CfClient::new(CF_API, account, token),
        _ => Err(AppError::new(
            "CF_NOT_CONFIGURED",
            "还没有填 Cloudflare 的 Account ID 和 API 令牌",
        )),
    }
}

fn check_project_id(project_id: &str) -> Result<String, AppError> {
    let pid = project_id.trim();
    if pid.is_empty() || pid == CRED_SCOPE || pid.contains('/') || pid.len() > 256 {
        return Err(AppError::new("INVALID_PROJECT", "无效的项目 ID"));
    }
    Ok(pid.to_string())
}

fn tail4(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    chars[chars.len().saturating_sub(4)..].iter().collect()
}

/// True when the project's link was published from an account other than `current`.
/// A publication saved without its account (none exist outside development builds) is
/// taken to belong to the current account.
pub(crate) fn account_mismatch(
    saved: &std::collections::HashMap<String, String>,
    current: Option<&str>,
) -> bool {
    match (saved.get(K_LINK_TOKEN), saved.get(K_PUB_ACCOUNT), current) {
        (Some(_), Some(published), Some(current)) => published != current,
        _ => false,
    }
}

/// Refuses to touch a link from another account's credentials: the keys would be looked up
/// in the wrong namespace, and the link would stay live while the app reported it gone.
pub(crate) fn ensure_publication_account(
    saved: &std::collections::HashMap<String, String>,
    current: &str,
) -> Result<(), AppError> {
    if !account_mismatch(saved, Some(current)) {
        return Ok(());
    }
    let hint = saved
        .get(K_PUB_ACCOUNT)
        .map(|a| tail4(a))
        .unwrap_or_default();
    Err(AppError::new(
        "CF_ACCOUNT_MISMATCH",
        format!(
            "该链接发布在另一个 Cloudflare 账号（…{hint}）中。请点「更换账号或令牌」切回原账号。仅移除本机记录不会停止发布。"
        ),
    ))
}

fn published_from(saved: &std::collections::HashMap<String, String>) -> Option<CfPublished> {
    let token = saved.get(K_LINK_TOKEN)?;
    let subdomain = saved.get(K_SUBDOMAIN)?;
    let formats: Vec<&str> = saved
        .get(K_FORMATS)
        .map(|f| f.split(',').collect())
        .unwrap_or_default();
    let url_for = |format: &str, file: &str| {
        formats
            .contains(&format)
            .then(|| link_url(subdomain, token, file))
    };
    Some(CfPublished {
        shadowrocket_url: url_for("shadowrocket", "shadowrocket.conf"),
        mihomo_url: url_for("mihomo", "mihomo.yaml"),
        published_at: saved.get(K_PUBLISHED_AT).cloned().unwrap_or_default(),
    })
}

#[tauri::command]
pub async fn cf_status(project_id: String) -> Result<CfStatus, AppError> {
    let pid = check_project_id(&project_id)?;
    let (creds, saved) = blocking(move || {
        let creds = vault_read(CRED_SCOPE, &[K_ACCOUNT, K_API_TOKEN])?;
        let saved = vault_read(&pid, &PUBLICATION_KEYS)?;
        Ok((creds, saved))
    })
    .await?;
    let account = creds.get(K_ACCOUNT);
    let published = published_from(&saved);
    Ok(CfStatus {
        configured: account.is_some() && creds.contains_key(K_API_TOKEN),
        account_hint: account.map(|a| tail4(a)),
        published_account_hint: published
            .as_ref()
            .and(saved.get(K_PUB_ACCOUNT))
            .map(|a| tail4(a)),
        account_mismatch: account_mismatch(&saved, account.map(String::as_str)),
        published,
    })
}

/// Checks the credentials against Cloudflare first and saves them only if they work.
#[tauri::command]
pub async fn cf_set_credentials(account_id: String, api_token: String) -> Result<String, AppError> {
    let account = validate_account_id(&account_id)?;
    let token = validate_api_token(&api_token)?;
    let client = CfClient::new(CF_API, &account, &token)?;
    let subdomain = client.subdomain().await?;
    client.ensure_namespace().await?;
    blocking(move || vault_write(CRED_SCOPE, &[(K_ACCOUNT, account), (K_API_TOKEN, token)]))
        .await?;
    Ok(format!("{subdomain}.workers.dev"))
}

#[tauri::command]
pub async fn cf_clear_credentials() -> Result<(), AppError> {
    blocking(|| vault_remove(CRED_SCOPE, &[K_ACCOUNT, K_API_TOKEN])).await
}

/// Publish (or update) this project's link. `rotate` makes a new link and retires the old one.
#[tauri::command]
pub async fn cf_publish(
    project_id: String,
    shadowrocket: Option<String>,
    mihomo: Option<String>,
    rotate: bool,
) -> Result<CfPublished, AppError> {
    let pid = check_project_id(&project_id)?;
    if shadowrocket
        .as_deref()
        .map_or(true, |t| t.trim().is_empty())
        && mihomo.as_deref().map_or(true, |t| t.trim().is_empty())
    {
        return Err(AppError::new("CF_NOTHING", "没有可发布的配置"));
    }
    let client = load_client().await?;
    let pid_read = pid.clone();
    let saved = blocking(move || vault_read(&pid_read, &[K_LINK_TOKEN, K_PUB_ACCOUNT])).await?;
    ensure_publication_account(&saved, &client.account_id)?;
    let old = saved.get(K_LINK_TOKEN).cloned();
    let token = match (&old, rotate) {
        (Some(t), false) => t.clone(),
        _ => new_link_token(),
    };
    let outcome = publish_with(
        &client,
        &token,
        old.as_deref(),
        &[
            ("shadowrocket", shadowrocket.as_deref()),
            ("mihomo", mihomo.as_deref()),
        ],
    )
    .await?;
    let entries = vec![
        (K_LINK_TOKEN, token),
        (K_SUBDOMAIN, outcome.subdomain.clone()),
        (K_PUBLISHED_AT, outcome.urls.published_at.clone()),
        (K_FORMATS, outcome.formats.join(",")),
        (K_PUB_ACCOUNT, client.account_id.clone()),
    ];
    blocking(move || vault_write(&pid, &entries)).await?;
    Ok(outcome.urls)
}

/// Take this project's link down (the Worker and namespace stay for other projects).
#[tauri::command]
pub async fn cf_unpublish(project_id: String) -> Result<(), AppError> {
    let pid = check_project_id(&project_id)?;
    let pid_read = pid.clone();
    let saved = blocking(move || vault_read(&pid_read, &[K_LINK_TOKEN, K_PUB_ACCOUNT])).await?;
    if let Some(token) = saved.get(K_LINK_TOKEN) {
        let client = load_client().await?;
        ensure_publication_account(&saved, &client.account_id)?;
        unpublish_with(&client, token).await?;
    }
    blocking(move || vault_remove(&pid, &PUBLICATION_KEYS)).await
}

/// Drop this project's link from the keychain without touching Cloudflare: the way out when
/// the account it lives in can no longer be reached (the user removes it in that dashboard).
#[tauri::command]
pub async fn cf_forget_publication(project_id: String) -> Result<(), AppError> {
    let pid = check_project_id(&project_id)?;
    blocking(move || vault_remove(&pid, &PUBLICATION_KEYS)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;
    use axum::extract::{Request, State};
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    use axum::Router;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    const ACCOUNT: &str = "0123456789abcdef0123456789abcdef";

    #[derive(Default)]
    struct Fake {
        log: Vec<(String, String)>,
        namespaces: Vec<(String, String)>,
        kv: HashMap<String, String>,
        worker: Option<String>,
        workers_dev: bool,
        auth_header: Option<String>,
        subdomain: Option<String>,
    }

    type Shared = Arc<Mutex<Fake>>;

    fn ok(result: Value) -> axum::response::Response {
        axum::Json(json!({ "success": true, "errors": [], "result": result })).into_response()
    }

    async fn handler(State(state): State<Shared>, req: Request) -> axum::response::Response {
        let method = req.method().to_string();
        let path = req.uri().path().to_string();
        let query = req.uri().query().unwrap_or("").to_string();
        let auth = req
            .headers()
            .get("authorization")
            .and_then(|h| h.to_str().ok())
            .map(str::to_string);
        let body: Bytes = axum::body::to_bytes(req.into_body(), usize::MAX)
            .await
            .unwrap();
        let mut s = state.lock().unwrap();
        s.log.push((method.clone(), path.clone()));
        s.auth_header = auth.clone();
        if auth.as_deref() != Some("Bearer good-token") {
            return (
                // Same shape the real API sends for a bad token
                StatusCode::BAD_REQUEST,
                axum::Json(json!({ "success": false, "errors": [{ "code": 9106, "message": "Authentication failed (status: 400)" }], "messages": [], "result": null })),
            )
                .into_response();
        }
        let prefix = format!("/accounts/{ACCOUNT}");
        let Some(rest) = path.strip_prefix(&prefix) else {
            return StatusCode::NOT_FOUND.into_response();
        };
        match (method.as_str(), rest) {
            ("GET", "/workers/subdomain") => match &s.subdomain {
                Some(sd) => ok(json!({ "subdomain": sd })),
                None => (
                    StatusCode::NOT_FOUND,
                    axum::Json(json!({ "success": false, "errors": [{ "code": 10007, "message": "not found" }] })),
                )
                    .into_response(),
            },
            ("GET", "/storage/kv/namespaces") => {
                assert!(query.contains("per_page=100"));
                let items: Vec<Value> = s
                    .namespaces
                    .iter()
                    .map(|(id, title)| json!({ "id": id, "title": title }))
                    .collect();
                ok(Value::Array(items))
            }
            ("POST", "/storage/kv/namespaces") => {
                let v: Value = serde_json::from_slice(&body).unwrap();
                let id = format!("ns{}", s.namespaces.len() + 1);
                s.namespaces.push((id.clone(), v["title"].as_str().unwrap().to_string()));
                ok(json!({ "id": id, "title": v["title"] }))
            }
            ("PUT", p) if p == format!("/workers/scripts/{WORKER_NAME}") => {
                s.worker = Some(String::from_utf8(body.to_vec()).unwrap());
                ok(json!({ "id": WORKER_NAME }))
            }
            ("POST", p) if p == format!("/workers/scripts/{WORKER_NAME}/subdomain") => {
                let v: Value = serde_json::from_slice(&body).unwrap();
                s.workers_dev = v["enabled"] == json!(true);
                ok(Value::Null)
            }
            (m, p) if p.starts_with("/storage/kv/namespaces/") && p.contains("/values/") => {
                let key = p.split("/values/").nth(1).unwrap().to_string();
                match m {
                    "PUT" => {
                        s.kv.insert(key, String::from_utf8(body.to_vec()).unwrap());
                        ok(Value::Null)
                    }
                    "DELETE" => {
                        if s.kv.remove(&key).is_some() {
                            ok(Value::Null)
                        } else {
                            (
                                StatusCode::NOT_FOUND,
                                axum::Json(json!({ "success": false, "errors": [{ "code": 10009, "message": "key not found" }] })),
                            )
                                .into_response()
                        }
                    }
                    _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
                }
            }
            _ => StatusCode::NOT_FOUND.into_response(),
        }
    }

    async fn fake_cf(subdomain: Option<&str>) -> (String, Shared) {
        let state: Shared = Arc::new(Mutex::new(Fake {
            subdomain: subdomain.map(str::to_string),
            ..Default::default()
        }));
        let app = Router::new().fallback(handler).with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), state)
    }

    #[test]
    fn validates_inputs() {
        assert_eq!(
            validate_account_id(" 0123456789ABCDEF0123456789abcdef ").unwrap(),
            ACCOUNT
        );
        assert!(validate_account_id("abc").is_err());
        assert!(validate_api_token("has space").is_err());
        assert!(validate_api_token("").is_err());
        assert_eq!(validate_api_token(" tok_123 ").unwrap(), "tok_123");
    }

    #[test]
    fn a_link_is_only_touched_with_the_account_it_lives_in() {
        let other = "fedcba9876543210fedcba9876543210";
        let mut saved = std::collections::HashMap::new();
        // nothing published: any account may publish
        assert!(!account_mismatch(&saved, Some(ACCOUNT)));
        assert!(ensure_publication_account(&saved, ACCOUNT).is_ok());

        saved.insert(K_LINK_TOKEN.to_string(), new_link_token());
        saved.insert(K_PUB_ACCOUNT.to_string(), ACCOUNT.to_string());
        assert!(!account_mismatch(&saved, Some(ACCOUNT)));
        assert!(ensure_publication_account(&saved, ACCOUNT).is_ok());
        // no credentials saved: nothing to compare yet
        assert!(!account_mismatch(&saved, None));

        // switched to another account: refuse, and name the right one by its last 4 only
        assert!(account_mismatch(&saved, Some(other)));
        let err = ensure_publication_account(&saved, other).unwrap_err();
        assert_eq!(err.code, "CF_ACCOUNT_MISMATCH");
        assert!(err.message.contains("…cdef"), "{}", err.message);
        assert!(!err.message.contains(ACCOUNT));
        assert!(!err.message.contains(other));

        // a publication saved before the account was recorded counts as the current one
        saved.remove(K_PUB_ACCOUNT);
        assert!(ensure_publication_account(&saved, other).is_ok());
    }

    #[test]
    fn link_tokens_are_long_and_unique() {
        let a = new_link_token();
        let b = new_link_token();
        assert_eq!(a.len(), 43);
        assert_ne!(a, b);
        assert!(a
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        // KV key never contains the token itself
        assert!(!kv_key(&a, "shadowrocket").contains(&a));
        assert!(kv_key(&a, "mihomo").ends_with(":mihomo"));
    }

    #[tokio::test]
    async fn first_publish_creates_namespace_and_worker_then_updates_in_place() {
        let (base, state) = fake_cf(Some("alice")).await;
        let client = CfClient::new(&base, ACCOUNT, "good-token").unwrap();
        let token = new_link_token();

        let out = publish_with(
            &client,
            &token,
            None,
            &[
                ("shadowrocket", Some("[General]\n")),
                ("mihomo", Some("mode: rule\n")),
            ],
        )
        .await
        .unwrap();
        assert_eq!(
            out.urls.shadowrocket_url.as_deref(),
            Some(
                format!("https://rocket-studio-subs.alice.workers.dev/{token}/shadowrocket.conf")
                    .as_str()
            )
        );
        assert!(out
            .urls
            .mihomo_url
            .as_deref()
            .unwrap()
            .ends_with("/mihomo.yaml"));
        {
            let s = state.lock().unwrap();
            assert_eq!(s.namespaces.len(), 1);
            assert_eq!(s.namespaces[0].1, KV_TITLE);
            assert!(s.workers_dev);
            let worker = s.worker.as_deref().unwrap();
            assert!(worker.contains("\"namespace_id\":\"ns1\""));
            assert!(worker.contains("\"name\":\"SUBS\""));
            assert!(worker.contains("export default"));
            assert_eq!(
                s.kv.get(&kv_key(&token, "shadowrocket"))
                    .map(String::as_str),
                Some("[General]\n")
            );
            assert_eq!(
                s.kv.get(&kv_key(&token, "mihomo")).map(String::as_str),
                Some("mode: rule\n")
            );
            assert_eq!(s.auth_header.as_deref(), Some("Bearer good-token"));
        }

        // Re-publish with Shadowrocket only: reuses the namespace, drops the Mihomo entry
        let out2 = publish_with(
            &client,
            &token,
            Some(&token),
            &[("shadowrocket", Some("[General]\nv2\n")), ("mihomo", None)],
        )
        .await
        .unwrap();
        assert!(out2.urls.mihomo_url.is_none());
        assert_eq!(out2.formats, vec!["shadowrocket".to_string()]);
        let s = state.lock().unwrap();
        assert_eq!(s.namespaces.len(), 1);
        assert_eq!(s.kv.len(), 1);
        assert_eq!(
            s.kv.get(&kv_key(&token, "shadowrocket"))
                .map(String::as_str),
            Some("[General]\nv2\n")
        );
    }

    #[tokio::test]
    async fn rotate_retires_old_link_and_unpublish_clears() {
        let (base, state) = fake_cf(Some("alice")).await;
        let client = CfClient::new(&base, ACCOUNT, "good-token").unwrap();
        let old = new_link_token();
        publish_with(
            &client,
            &old,
            None,
            &[("shadowrocket", Some("a")), ("mihomo", Some("b"))],
        )
        .await
        .unwrap();
        let new = new_link_token();
        publish_with(
            &client,
            &new,
            Some(&old),
            &[("shadowrocket", Some("a")), ("mihomo", Some("b"))],
        )
        .await
        .unwrap();
        {
            let s = state.lock().unwrap();
            assert!(!s.kv.contains_key(&kv_key(&old, "shadowrocket")));
            assert!(!s.kv.contains_key(&kv_key(&old, "mihomo")));
            assert!(s.kv.contains_key(&kv_key(&new, "shadowrocket")));
        }
        unpublish_with(&client, &new).await.unwrap();
        assert!(state.lock().unwrap().kv.is_empty());
    }

    #[tokio::test]
    async fn bad_token_and_missing_subdomain_give_clear_errors_without_the_token() {
        let (base, _state) = fake_cf(Some("alice")).await;
        let bad = CfClient::new(&base, ACCOUNT, "wrong-secret-value").unwrap();
        let err = bad.subdomain().await.unwrap_err();
        assert_eq!(err.code, "CF_AUTH");
        assert!(!err.message.contains("wrong-secret-value"));

        let (base2, state2) = fake_cf(None).await;
        let client = CfClient::new(&base2, ACCOUNT, "good-token").unwrap();
        let err = publish_with(
            &client,
            &new_link_token(),
            None,
            &[("shadowrocket", Some("a"))],
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "CF_NO_SUBDOMAIN");
        // Nothing was created before the subdomain check failed
        let s = state2.lock().unwrap();
        assert!(s.namespaces.is_empty());
        assert!(s.worker.is_none());
    }
}
