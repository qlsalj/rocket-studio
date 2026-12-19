use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::Utc;
use rand::RngCore;
use reqwest::header::{
    HeaderValue, ACCEPT, ETAG, IF_MODIFIED_SINCE, IF_NONE_MATCH, LAST_MODIFIED, LOCATION,
    USER_AGENT,
};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};
use url::Url;

use crate::commands::net::{
    build_client_for_url, is_redirect_status, parse_http_url, read_bounded_body,
    validate_redirect_target, DEFAULT_MAX_BYTES, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS,
};
use crate::error::{redact_url, redact_urls_in_text, AppError};

const MAX_REDIRECTS: usize = 5;
const GITHUB_API_BASE: &str = "https://api.github.com";
const GITHUB_TIMEOUT_SECS: u64 = 15;
const MAX_GITHUB_RESPONSE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RulesetFetchResult {
    pub text: String,
    pub sha256: String,
    pub fetched_at: String,
    pub changed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubCommitResult {
    pub sha: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RulesetCacheMeta {
    url_redacted: String,
    etag: Option<String>,
    last_modified: Option<String>,
    sha256: String,
    fetched_at: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn atomic_write(target: &Path, bytes: &[u8]) -> Result<(), AppError> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| AppError::new("IO_ERROR", format!("无法创建缓存目录。{e}")))?;
    }
    let mut rand_bytes = [0u8; 8];
    rand::rngs::OsRng.fill_bytes(&mut rand_bytes);
    let suffix: String = rand_bytes.iter().map(|b| format!("{b:02x}")).collect();
    let file_name = target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("cache");
    let tmp_path = target.with_file_name(format!(".{file_name}.{suffix}.tmp"));

    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(AppError::new("IO_ERROR", format!("无法写入缓存文件。{e}")));
    }

    if let Err(e) = fs::rename(&tmp_path, target) {
        #[cfg(windows)]
        {
            if target.exists() {
                let _ = fs::remove_file(target);
                if fs::rename(&tmp_path, target).is_ok() {
                    return Ok(());
                }
            }
        }
        let _ = fs::remove_file(&tmp_path);
        return Err(AppError::new("IO_ERROR", format!("无法保存缓存文件。{e}")));
    }
    Ok(())
}

fn load_validated_cache(
    meta_path: &Path,
    body_path: &Path,
    max_bytes: usize,
) -> Option<(RulesetCacheMeta, String)> {
    let meta_raw = fs::read_to_string(meta_path).ok()?;
    let meta = serde_json::from_str::<RulesetCacheMeta>(&meta_raw).ok()?;
    let body_meta = fs::metadata(body_path).ok()?;
    if !body_meta.is_file() || body_meta.len() > max_bytes as u64 {
        return None;
    }
    let body = fs::read_to_string(body_path).ok()?;
    if sha256_hex(body.as_bytes()) != meta.sha256 {
        return None;
    }
    Some((meta, body))
}

fn rulesets_cache_dir(app: &AppHandle) -> Result<PathBuf, AppError> {
    let cache_dir = app.path().app_cache_dir().map_err(|e| {
        AppError::new(
            "APP_CACHE_DIR_ERROR",
            format!("找不到应用缓存目录。{e}"),
        )
    })?;
    let dir = cache_dir.join("rulesets");
    fs::create_dir_all(&dir)
        .map_err(|e| AppError::new("IO_ERROR", format!("无法创建规则集缓存目录。{e}")))?;
    Ok(dir)
}

// Restore the last validated download without sending a conditional HTTP request.
fn read_cached_ruleset(cache_dir: &Path, url: &str) -> Option<RulesetFetchResult> {
    let parsed = parse_http_url(url).ok()?;
    let key = sha256_hex(parsed.as_str().as_bytes());
    let (meta, text) = load_validated_cache(
        &cache_dir.join(format!("{key}.meta.json")),
        &cache_dir.join(format!("{key}.txt")),
        DEFAULT_MAX_BYTES,
    )?;
    Some(RulesetFetchResult {
        text,
        sha256: meta.sha256,
        fetched_at: meta.fetched_at,
        changed: false,
    })
}

#[tauri::command]
pub async fn ruleset_read_cache(
    app: AppHandle,
    url: String,
) -> Result<Option<RulesetFetchResult>, AppError> {
    let dir = rulesets_cache_dir(&app)?;
    tokio::task::spawn_blocking(move || read_cached_ruleset(&dir, &url))
        .await
        .map_err(|_| AppError::new("TASK_ERROR", "无法读取本地规则集"))
}

pub async fn ruleset_fetch_in_dir(
    cache_dir: &Path,
    url: String,
    force: Option<bool>,
) -> Result<RulesetFetchResult, AppError> {
    ruleset_fetch_with_limits(cache_dir, url, force.unwrap_or(false), DEFAULT_MAX_BYTES, DEFAULT_TIMEOUT_MS).await
}

pub async fn ruleset_fetch_with_limits(
    cache_dir: &Path,
    url: String,
    force: bool,
    max_bytes: usize,
    timeout_ms: u64,
) -> Result<RulesetFetchResult, AppError> {
    let initial_url = parse_http_url(&url)?;
    let mut current_url = initial_url.clone();
    let max_bytes = max_bytes.clamp(1, DEFAULT_MAX_BYTES);
    let timeout_ms = timeout_ms.clamp(100, MAX_TIMEOUT_MS);

    let cache_dir_owned = cache_dir.to_path_buf();
    let cache_key = sha256_hex(current_url.as_str().as_bytes());
    let meta_path = cache_dir_owned.join(format!("{cache_key}.meta.json"));
    let body_path = cache_dir_owned.join(format!("{cache_key}.txt"));

    let cached = {
        let dir_clone = cache_dir_owned.clone();
        let meta_clone = meta_path.clone();
        let body_clone = body_path.clone();
        tokio::task::spawn_blocking(move || -> Result<Option<(RulesetCacheMeta, String)>, AppError> {
            fs::create_dir_all(&dir_clone)
                .map_err(|e| AppError::new("IO_ERROR", format!("无法创建缓存目录。{e}")))?;
            Ok(load_validated_cache(&meta_clone, &body_clone, max_bytes))
        })
        .await
        .map_err(|e| AppError::new("TASK_ERROR", format!("无法读取本地规则集，请重新下载。{e}")))??
    };

    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    let mut redirects = 0usize;

    let mut response = loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err(AppError::new(
                "TIMEOUT",
                format!("请求超时，请检查网络后重试。{}", redact_url(current_url.as_str())),
            ));
        }
        let remaining = deadline - now;
        let client = build_client_for_url(&current_url, remaining)?;

        let mut req = client
            .get(current_url.clone())
            .header(USER_AGENT, "RocketStudio/1.0")
            .header(ACCEPT, "text/plain, application/yaml, text/yaml, */*");

        if !force {
            if let Some((ref meta, _)) = cached {
                if let Some(ref etag) = meta.etag {
                    if let Ok(hv) = HeaderValue::from_str(etag) {
                        req = req.header(IF_NONE_MATCH, hv);
                    }
                }
                if let Some(ref lm) = meta.last_modified {
                    if let Ok(hv) = HeaderValue::from_str(lm) {
                        req = req.header(IF_MODIFIED_SINCE, hv);
                    }
                }
            }
        }

        let resp = tokio::time::timeout(remaining, req.send())
            .await
            .map_err(|_| {
                AppError::new(
                    "TIMEOUT",
                    format!("请求超时，请检查网络后重试。{}", redact_url(current_url.as_str())),
                )
            })?
            .map_err(|e| {
                AppError::new(
                    "NETWORK_ERROR",
                    format!(
                        "下载规则集失败（{}）。{}",
                        redact_url(current_url.as_str()),
                        redact_urls_in_text(&e.without_url().to_string())
                    ),
                )
            })?;

        if is_redirect_status(resp.status()) {
            if let Some(loc_value) = resp.headers().get(LOCATION) {
                if redirects >= MAX_REDIRECTS {
                    return Err(AppError::new(
                        "TOO_MANY_REDIRECTS",
                        format!(
                            "链接跳转超过 {} 次，请检查地址。{}",
                            MAX_REDIRECTS,
                            redact_url(current_url.as_str())
                        ),
                    ));
                }
                let loc_str = loc_value.to_str().map_err(|_| {
                    AppError::new(
                        "INVALID_REDIRECT",
                        format!(
                            "服务器返回的跳转地址无效。{}",
                            redact_url(current_url.as_str())
                        ),
                    )
                })?;
                let next_url = current_url.join(loc_str).map_err(|_| {
                    AppError::new(
                        "INVALID_REDIRECT",
                        format!(
                            "无法识别服务器返回的跳转地址。{}",
                            redact_url(current_url.as_str())
                        ),
                    )
                })?;
                validate_redirect_target(&initial_url, &current_url, &next_url)?;
                redirects += 1;
                current_url = next_url;
                continue;
            }
        }

        break resp;
    };

    let status = response.status();
    let fetched_at = Utc::now().to_rfc3339();

    if status == StatusCode::NOT_MODIFIED {
        let Some((mut meta, text)) = cached else {
            return Err(AppError::new(
                "CACHE_MISS",
                format!(
                    "本地没有规则集，服务器也未返回内容，请重新下载。{}",
                    redact_url(current_url.as_str())
                ),
            ));
        };
        if let Some(etag) = response
            .headers()
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
        {
            meta.etag = Some(etag);
        }
        if let Some(lm) = response
            .headers()
            .get(LAST_MODIFIED)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
        {
            meta.last_modified = Some(lm);
        }
        meta.fetched_at = fetched_at.clone();
        if let Ok(meta_bytes) = serde_json::to_vec_pretty(&meta) {
            let meta_path_clone = meta_path.clone();
            let _ = tokio::task::spawn_blocking(move || atomic_write(&meta_path_clone, &meta_bytes))
                .await;
        }

        return Ok(RulesetFetchResult {
            text,
            sha256: meta.sha256,
            fetched_at,
            changed: false,
        });
    }

    if !status.is_success() {
        return Err(AppError::new(
            "HTTP_ERROR",
            format!(
                "下载规则集失败（HTTP {}）。{}",
                status.as_u16(),
                redact_url(current_url.as_str())
            ),
        ));
    }

    let etag = response
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let last_modified = response
        .headers()
        .get(LAST_MODIFIED)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    let body_bytes =
        read_bounded_body(&mut response, max_bytes, deadline, &current_url, "规则集").await?;

    let text = String::from_utf8(body_bytes)
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    let sha256 = sha256_hex(text.as_bytes());
    let prev_sha = cached.as_ref().map(|(m, _)| m.sha256.as_str());
    let changed = prev_sha != Some(sha256.as_str());

    let meta = RulesetCacheMeta {
        url_redacted: redact_url(url.as_str()),
        etag,
        last_modified,
        sha256: sha256.clone(),
        fetched_at: fetched_at.clone(),
    };
    let meta_bytes = serde_json::to_vec_pretty(&meta)
        .map_err(|e| AppError::new("SERIALIZE_ERROR", format!("无法保存规则集的版本信息。{e}")))?;
    let text_bytes = text.as_bytes().to_vec();
    tokio::task::spawn_blocking(move || -> Result<(), AppError> {
        atomic_write(&body_path, &text_bytes)?;
        atomic_write(&meta_path, &meta_bytes)?;
        Ok(())
    })
    .await
    .map_err(|e| AppError::new("TASK_ERROR", format!("无法保存本地规则集。{e}")))??;

    Ok(RulesetFetchResult {
        text,
        sha256,
        fetched_at,
        changed,
    })
}

#[tauri::command]
pub async fn ruleset_fetch(
    app: AppHandle,
    url: String,
    force: Option<bool>,
) -> Result<RulesetFetchResult, AppError> {
    let dir = rulesets_cache_dir(&app)?;
    ruleset_fetch_in_dir(&dir, url, force).await
}

fn validate_github_segment(name: &str, value: &str) -> Result<String, AppError> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > 100
        || trimmed == "."
        || trimmed == ".."
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(AppError::new(
            "INVALID_ARGUMENT",
            format!("GitHub 链接中的 {name} 无效，请检查链接。"),
        ));
    }
    Ok(trimmed.to_string())
}

#[derive(Debug, Deserialize)]
struct GitHubCommitItem {
    sha: String,
}

pub async fn github_resolve_commit_impl(
    api_base: &str,
    owner: String,
    repo: String,
    git_ref: String,
    path: String,
) -> Result<GitHubCommitResult, AppError> {
    let owner = validate_github_segment("owner", &owner)?;
    let repo = validate_github_segment("repo", &repo)?;
    let git_ref = git_ref.trim().to_string();
    let path = path.trim().trim_start_matches('/').to_string();

    if git_ref.is_empty() || git_ref.len() > 256 || git_ref.chars().any(char::is_control) {
        return Err(AppError::new("INVALID_ARGUMENT", "GitHub 分支、标签或提交编号无效。"));
    }
    if path.is_empty() || path.len() > 1024 || path.chars().any(char::is_control) {
        return Err(AppError::new("INVALID_ARGUMENT", "GitHub 文件路径无效，请检查规则集链接。"));
    }

    let base = api_base.trim_end_matches('/');
    let mut endpoint = Url::parse(&format!("{base}/repos/{owner}/{repo}/commits"))
        .map_err(|_| AppError::new("INVALID_URL", "无法生成 GitHub 请求地址，请检查规则集链接。"))?;
    endpoint
        .query_pairs_mut()
        .append_pair("path", &path)
        .append_pair("sha", &git_ref)
        .append_pair("per_page", "1");

    let timeout = Duration::from_secs(GITHUB_TIMEOUT_SECS);
    let deadline = tokio::time::Instant::now() + timeout;
    let client = build_client_for_url(&endpoint, timeout)?;

    let mut resp = client
        .get(endpoint.clone())
        .header(USER_AGENT, "RocketStudio/1.0")
        .header(ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| {
            AppError::new(
                "NETWORK_ERROR",
                format!(
                    "无法连接 GitHub（{}）。{}",
                    redact_url(endpoint.as_str()),
                    redact_urls_in_text(&e.without_url().to_string())
                ),
            )
        })?;

    let status = resp.status();
    if status == StatusCode::FORBIDDEN || status == StatusCode::TOO_MANY_REQUESTS {
        let retry_hint = resp
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .map(|s| format!("，请在 {s} 秒后重试"))
            .unwrap_or_default();
        return Err(AppError::new(
            "GITHUB_RATE_LIMIT",
            format!("GitHub API 请求已达到限流上限（未认证接口每小时限 60 次）{retry_hint}"),
        ));
    }

    if status == StatusCode::NOT_FOUND {
        return Err(AppError::new(
            "GITHUB_NOT_FOUND",
            format!("未在 GitHub 找到 {owner}/{repo}@{git_ref} 中的路径 {path}"),
        ));
    }

    if !status.is_success() {
        return Err(AppError::new(
            "GITHUB_API_ERROR",
            format!("GitHub API 返回错误状态码 HTTP {}", status.as_u16()),
        ));
    }

    let body_bytes = read_bounded_body(
        &mut resp,
        MAX_GITHUB_RESPONSE_BYTES,
        deadline,
        &endpoint,
        "GitHub 返回的数据",
    )
    .await?;

    let commits: Vec<GitHubCommitItem> = serde_json::from_slice(&body_bytes).map_err(|e| {
        AppError::new(
            "GITHUB_PARSE_ERROR",
            format!("无法解析 GitHub API 响应: {e}"),
        )
    })?;

    let sha = commits
        .into_iter()
        .next()
        .map(|c| c.sha.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::new(
                "GITHUB_COMMIT_NOT_FOUND",
                format!("未找到 {owner}/{repo}@{git_ref} 路径 {path} 的提交记录"),
            )
        })?;

    Ok(GitHubCommitResult { sha })
}

#[tauri::command]
pub async fn github_resolve_commit(
    owner: String,
    repo: String,
    r#ref: String,
    path: String,
) -> Result<GitHubCommitResult, AppError> {
    github_resolve_commit_impl(GITHUB_API_BASE, owner, repo, r#ref, path).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use axum::body::Body;
    use axum::extract::Query;
    use axum::http::{HeaderMap, Response};
    use axum::routing::get;
    use axum::Router;
    use tokio::net::TcpListener;

    async fn spawn_server(app: Router) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{}", addr)
    }

    fn temp_cache_dir(tag: &str) -> PathBuf {
        let mut r = [0u8; 8];
        rand::rngs::OsRng.fill_bytes(&mut r);
        let hex: String = r.iter().map(|b| format!("{b:02x}")).collect();
        let dir = std::env::temp_dir().join(format!("rocket-studio-rs-test-{tag}-{hex}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn ruleset_fetch_caches_with_etag_304_and_detects_changes() {
        let version = Arc::new(AtomicUsize::new(1));
        let version_clone = Arc::clone(&version);

        let app = Router::new().route(
            "/rules.list",
            get(move |headers: HeaderMap| {
                let version = Arc::clone(&version_clone);
                async move {
                    let v = version.load(Ordering::SeqCst);
                    let current_etag = format!("\"v{v}\"");
                    if let Some(inm) = headers.get(IF_NONE_MATCH).and_then(|x| x.to_str().ok()) {
                        if inm == current_etag {
                            return Response::builder()
                                .status(StatusCode::NOT_MODIFIED)
                                .header(ETAG, current_etag)
                                .body(Body::empty())
                                .unwrap();
                        }
                    }
                    let body = if v == 1 {
                        "DOMAIN-SUFFIX,openai.com\n"
                    } else {
                        "DOMAIN-SUFFIX,openai.com\nDOMAIN-SUFFIX,chatgpt.com\n"
                    };
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(ETAG, current_etag)
                        .header(LAST_MODIFIED, "Wed, 21 Oct 2025 07:28:00 GMT")
                        .body(Body::from(body))
                        .unwrap()
                }
            }),
        );

        let base = spawn_server(app).await;
        let cache_dir = temp_cache_dir("etag");
        let url = format!("{base}/rules.list?token=SECRET_RULE_TOKEN");

        // 1. Initial fetch -> 200, changed = true
        let first = ruleset_fetch_in_dir(&cache_dir, url.clone(), None)
            .await
            .unwrap();
        assert_eq!(first.text, "DOMAIN-SUFFIX,openai.com\n");
        assert!(first.changed);
        assert_eq!(first.sha256, sha256_hex(first.text.as_bytes()));

        // Verify cached meta does NOT store secret query
        let meta_files: Vec<_> = fs::read_dir(&cache_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().to_string_lossy().ends_with(".meta.json"))
            .collect();
        assert_eq!(meta_files.len(), 1);
        let meta_raw = fs::read_to_string(meta_files[0].path()).unwrap();
        assert!(!meta_raw.contains("SECRET_RULE_TOKEN"));

        let restored = read_cached_ruleset(&cache_dir, &url).unwrap();
        assert_eq!(restored.text, first.text);
        assert_eq!(restored.sha256, first.sha256);
        assert_eq!(restored.fetched_at, first.fetched_at);
        assert!(read_cached_ruleset(&cache_dir, &format!("{url}&other=1")).is_none());

        // 2. Conditional fetch with matching ETag -> 304, changed = false
        let second = ruleset_fetch_in_dir(&cache_dir, url.clone(), Some(false))
            .await
            .unwrap();
        assert_eq!(second.text, first.text);
        assert_eq!(second.sha256, first.sha256);
        assert!(!second.changed);

        // 3. Force fetch while body unchanged -> 200, changed = false
        let forced = ruleset_fetch_in_dir(&cache_dir, url.clone(), Some(true))
            .await
            .unwrap();
        assert_eq!(forced.text, first.text);
        assert!(!forced.changed);

        // 4. Upstream updates content & ETag -> 200, changed = true
        version.store(2, Ordering::SeqCst);
        let updated = ruleset_fetch_in_dir(&cache_dir, url.clone(), None)
            .await
            .unwrap();
        assert!(updated.changed);
        assert_ne!(updated.sha256, first.sha256);
        assert!(updated.text.contains("chatgpt.com"));

        let _ = fs::remove_dir_all(&cache_dir);
    }

    #[tokio::test]
    async fn ruleset_fetch_rejects_bad_scheme_and_oversized_body() {
        let app = Router::new().route("/big", get(|| async { "X".repeat(2048) }));
        let base = spawn_server(app).await;
        let cache_dir = temp_cache_dir("limits");

        let scheme_err = ruleset_fetch_in_dir(&cache_dir, "file:///etc/passwd".into(), None)
            .await
            .unwrap_err();
        assert_eq!(scheme_err.code, "INVALID_SCHEME");

        let big_err = ruleset_fetch_with_limits(
            &cache_dir,
            format!("{base}/big?secret=HIDE_ME"),
            false,
            1024,
            5000,
        )
        .await
        .unwrap_err();
        assert_eq!(big_err.code, "RESPONSE_TOO_LARGE");
        assert!(!big_err.message.contains("HIDE_ME"));

        let _ = fs::remove_dir_all(&cache_dir);
    }

    #[derive(Deserialize)]
    struct CommitQuery {
        path: String,
        sha: String,
        per_page: u32,
    }

    #[tokio::test]
    async fn github_resolve_commit_parses_sha_and_handles_rate_limit() {
        let app = Router::new()
            .route(
                "/repos/blackmatrix7/ios_rule_script/commits",
                get(|Query(q): Query<CommitQuery>| async move {
                    assert_eq!(q.path, "rule/Clash/OpenAI/OpenAI.yaml");
                    assert_eq!(q.sha, "master");
                    assert_eq!(q.per_page, 1);
                    Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", "application/json")
                        .body(Body::from(
                            r#"[{"sha":"0123456789abcdef0123456789abcdef01234567"}]"#,
                        ))
                        .unwrap()
                }),
            )
            .route(
                "/repos/rate/limited/commits",
                get(|| async {
                    Response::builder()
                        .status(StatusCode::FORBIDDEN)
                        .header("retry-after", "60")
                        .body(Body::from(r#"{"message":"API rate limit exceeded"}"#))
                        .unwrap()
                }),
            );

        let base = spawn_server(app).await;

        let ok = github_resolve_commit_impl(
            &base,
            "blackmatrix7".into(),
            "ios_rule_script".into(),
            "master".into(),
            "rule/Clash/OpenAI/OpenAI.yaml".into(),
        )
        .await
        .unwrap();
        assert_eq!(ok.sha, "0123456789abcdef0123456789abcdef01234567");

        let rl = github_resolve_commit_impl(
            &base,
            "rate".into(),
            "limited".into(),
            "main".into(),
            "a.yaml".into(),
        )
        .await
        .unwrap_err();
        assert_eq!(rl.code, "GITHUB_RATE_LIMIT");
        assert!(rl.message.contains("限流"));

        // Reject dot-segment path traversal in owner/repo
        let trav = github_resolve_commit_impl(
            &base,
            "..".into(),
            "limited".into(),
            "main".into(),
            "a.yaml".into(),
        )
        .await
        .unwrap_err();
        assert_eq!(trav.code, "INVALID_ARGUMENT");
    }

    #[tokio::test]
    async fn ruleset_fetch_heals_corrupted_cache_instead_of_trusting_304() {
        let app = Router::new().route(
            "/rules.list",
            get(|headers: HeaderMap| async move {
                if headers.get(IF_NONE_MATCH).is_some() {
                    return Response::builder()
                        .status(StatusCode::NOT_MODIFIED)
                        .body(Body::empty())
                        .unwrap();
                }
                Response::builder()
                    .status(StatusCode::OK)
                    .header(ETAG, "\"v1\"")
                    .body(Body::from("DOMAIN-SUFFIX,openai.com\n"))
                    .unwrap()
            }),
        );

        let base = spawn_server(app).await;
        let cache_dir = temp_cache_dir("corrupt");
        let url = format!("{base}/rules.list");

        let first = ruleset_fetch_in_dir(&cache_dir, url.clone(), None)
            .await
            .unwrap();
        assert_eq!(first.text, "DOMAIN-SUFFIX,openai.com\n");

        // Corrupt cached body on disk so sha256 no longer matches meta
        let key = sha256_hex(url.as_bytes());
        fs::write(cache_dir.join(format!("{key}.txt")), "CORRUPTED").unwrap();

        // Next fetch must ignore corrupted cache (no If-None-Match) and re-fetch cleanly
        assert!(read_cached_ruleset(&cache_dir, &url).is_none());
        let healed = ruleset_fetch_in_dir(&cache_dir, url.clone(), None)
            .await
            .unwrap();
        assert_eq!(healed.text, "DOMAIN-SUFFIX,openai.com\n");
        assert_eq!(healed.sha256, first.sha256);

        let _ = fs::remove_dir_all(&cache_dir);
    }
}
