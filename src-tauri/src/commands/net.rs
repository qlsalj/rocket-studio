use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::time::{Duration, Instant};

use chrono::Utc;
use hickory_resolver::config::ResolverConfig;
use hickory_resolver::name_server::TokioConnectionProvider;
use hickory_resolver::proto::op::{Message, MessageType, Query, ResponseCode};
use hickory_resolver::proto::rr::{Name, RData, RecordType};
use hickory_resolver::TokioResolver;
use reqwest::header::{HeaderValue, LOCATION, USER_AGENT};
use reqwest::redirect::Policy;
use reqwest::{Client, Proxy, Response, StatusCode};
use serde::{Deserialize, Serialize};
use url::{Host, Url};

use crate::error::{redact_url, redact_urls_in_text, AppError};

pub const DEFAULT_MAX_BYTES: usize = 20 * 1024 * 1024; // 20 MB
pub const DEFAULT_TIMEOUT_MS: u64 = 20_000;
pub const MAX_TIMEOUT_MS: u64 = 120_000;
const MAX_REDIRECTS: usize = 5;
const DNS_TIMEOUT_SECS: u64 = 5;
const PROBE_TIMEOUT_SECS: u64 = 7;
const MAX_PROBE_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchTextResult {
    pub status: u16,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription_userinfo: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveDomainResult {
    pub ips: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExitProbeResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ip: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub country: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub city: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub isp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via_proxy: Option<String>,
    pub probed_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub(crate) fn parse_http_url(raw: &str) -> Result<Url, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::new("INVALID_URL", "请填写链接。"));
    }
    let parsed = Url::parse(trimmed).map_err(|_| {
        AppError::new(
            "INVALID_URL",
            format!("链接格式有误，请检查地址。{}", redact_url(trimmed)),
        )
    })?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        scheme => Err(AppError::new(
            "INVALID_SCHEME",
            format!(
                "不支持「{}」链接，请使用 http 或 https 地址。{}",
                scheme,
                redact_url(trimmed)
            ),
        )),
    }
}

fn is_non_public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_multicast()
        || (a == 100 && (64..=127).contains(&b))
}

fn is_non_public_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_non_public_ipv4(v4);
    }
    let first = ip.segments()[0];
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (first & 0xfe00) == 0xfc00 // Unique local (fc00::/7)
        || (first & 0xffc0) == 0xfe80 // Link-local (fe80::/10)
}

pub(crate) fn is_loopback_host(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback() || ip.is_unspecified(),
        Some(Host::Ipv6(ip)) => {
            ip.is_loopback()
                || ip.is_unspecified()
                || ip
                    .to_ipv4_mapped()
                    .is_some_and(|v4| v4.is_loopback() || v4.is_unspecified())
        }
        Some(Host::Domain(domain)) => {
            let trimmed = domain.trim_end_matches('.');
            trimmed.eq_ignore_ascii_case("localhost")
                || trimmed.to_ascii_lowercase().ends_with(".localhost")
        }
        None => false,
    }
}

pub(crate) fn is_non_public_host(url: &Url) -> bool {
    if is_loopback_host(url) {
        return true;
    }
    match url.host() {
        Some(Host::Ipv4(ip)) => is_non_public_ipv4(ip),
        Some(Host::Ipv6(ip)) => is_non_public_ipv6(ip),
        Some(Host::Domain(_)) | None => false,
    }
}

pub(crate) fn validate_redirect_target(
    initial_url: &Url,
    current_url: &Url,
    next_url: &Url,
) -> Result<(), AppError> {
    if !matches!(next_url.scheme(), "http" | "https") {
        return Err(AppError::new(
            "INVALID_REDIRECT_SCHEME",
            format!(
                "已阻止跳转到不支持的「{}」链接。{}",
                next_url.scheme(),
                redact_url(current_url.as_str())
            ),
        ));
    }
    if !is_loopback_host(initial_url) && is_loopback_host(next_url) {
        return Err(AppError::new(
            "INVALID_REDIRECT_TARGET",
            format!(
                "已阻止链接跳转到本机地址。{}",
                redact_url(current_url.as_str())
            ),
        ));
    }
    if !is_non_public_host(initial_url) && is_non_public_host(next_url) {
        return Err(AppError::new(
            "INVALID_REDIRECT_TARGET",
            format!(
                "已阻止链接跳转到内网或本地网络地址。{}",
                redact_url(current_url.as_str())
            ),
        ));
    }
    Ok(())
}

pub(crate) fn is_redirect_status(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::MOVED_PERMANENTLY
            | StatusCode::FOUND
            | StatusCode::SEE_OTHER
            | StatusCode::TEMPORARY_REDIRECT
            | StatusCode::PERMANENT_REDIRECT
    )
}

pub(crate) fn build_client_for_url(url: &Url, timeout: Duration) -> Result<Client, AppError> {
    let mut builder = Client::builder()
        .redirect(Policy::none())
        .timeout(timeout);
    if is_loopback_host(url) {
        builder = builder.no_proxy();
    }
    builder.build().map_err(|e| {
        AppError::new(
            "HTTP_CLIENT_ERROR",
            format!(
                "无法创建网络连接。{}",
                redact_urls_in_text(&e.without_url().to_string())
            ),
        )
    })
}

pub(crate) async fn read_bounded_body(
    response: &mut Response,
    max_bytes: usize,
    deadline: tokio::time::Instant,
    current_url: &Url,
    label: &str,
) -> Result<Vec<u8>, AppError> {
    if let Some(declared_len) = response.content_length() {
        if declared_len > max_bytes as u64 {
            return Err(AppError::new(
                "RESPONSE_TOO_LARGE",
                format!(
                    "{label}过大（{}），大小为 {} 字节，最多支持 {} 字节。",
                    redact_url(current_url.as_str()),
                    declared_len,
                    max_bytes
                ),
            ));
        }
    }

    let mut body_bytes: Vec<u8> = Vec::new();
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err(AppError::new(
                "TIMEOUT",
                format!(
                    "读取{label}超时，请稍后重试。{}",
                    redact_url(current_url.as_str())
                ),
            ));
        }
        let remaining = deadline - now;

        let next_chunk = tokio::time::timeout(remaining, response.chunk())
            .await
            .map_err(|_| {
                AppError::new(
                    "TIMEOUT",
                    format!(
                        "读取{label}超时，请稍后重试。{}",
                        redact_url(current_url.as_str())
                    ),
                )
            })?
            .map_err(|e| {
                let safe_err = redact_urls_in_text(&e.without_url().to_string());
                AppError::new(
                    "NETWORK_ERROR",
                    format!(
                        "读取{label}失败（{}）。{}",
                        redact_url(current_url.as_str()),
                        safe_err
                    ),
                )
            })?;

        match next_chunk {
            Some(chunk) => {
                if body_bytes.len().saturating_add(chunk.len()) > max_bytes {
                    return Err(AppError::new(
                        "RESPONSE_TOO_LARGE",
                        format!(
                            "{label}过大（{}），最多支持 {} 字节。",
                            redact_url(current_url.as_str()),
                            max_bytes
                        ),
                    ));
                }
                body_bytes.extend_from_slice(&chunk);
            }
            None => break,
        }
    }

    Ok(body_bytes)
}

pub async fn fetch_text_impl(
    url: String,
    user_agent: Option<String>,
    max_bytes: Option<usize>,
    timeout_ms: Option<u64>,
) -> Result<FetchTextResult, AppError> {
    let initial_url = parse_http_url(&url)?;
    let mut current_url = initial_url.clone();
    let max_bytes = max_bytes.unwrap_or(DEFAULT_MAX_BYTES).clamp(1, DEFAULT_MAX_BYTES);
    let timeout_ms = timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS).clamp(100, MAX_TIMEOUT_MS);
    let total_timeout = Duration::from_millis(timeout_ms);
    let deadline = tokio::time::Instant::now() + total_timeout;

    let ua_str = user_agent
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("RocketStudio/1.0");
    let ua_header = HeaderValue::from_str(ua_str)
        .map_err(|_| AppError::new("INVALID_HEADER", "客户端标识（User-Agent）无效，请检查是否含有换行符。"))?;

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

        let resp = tokio::time::timeout(
            remaining,
            client
                .get(current_url.clone())
                .header(USER_AGENT, ua_header.clone())
                .send(),
        )
        .await
        .map_err(|_| {
            AppError::new(
                "TIMEOUT",
                format!("请求超时，请检查网络后重试。{}", redact_url(current_url.as_str())),
            )
        })?
        .map_err(|e| {
            let safe_err = redact_urls_in_text(&e.without_url().to_string());
            AppError::new(
                "NETWORK_ERROR",
                format!(
                    "无法连接服务器（{}）。{}",
                    redact_url(current_url.as_str()),
                    safe_err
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

    let status = response.status().as_u16();
    let subscription_userinfo = response
        .headers()
        .get("subscription-userinfo")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let body_bytes =
        read_bounded_body(&mut response, max_bytes, deadline, &current_url, "响应内容").await?;

    let text = String::from_utf8(body_bytes)
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());

    Ok(FetchTextResult {
        status,
        text,
        subscription_userinfo,
    })
}

#[tauri::command]
pub async fn fetch_text(
    url: String,
    user_agent: Option<String>,
    max_bytes: Option<usize>,
    timeout_ms: Option<u64>,
) -> Result<FetchTextResult, AppError> {
    fetch_text_impl(url, user_agent, max_bytes, timeout_ms).await
}

fn is_valid_domain_host(cleaned: &str) -> bool {
    if cleaned.is_empty()
        || cleaned.len() > 253
        || !cleaned.contains('.')
        || cleaned.parse::<IpAddr>().is_ok()
    {
        return false;
    }
    cleaned.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-')
    })
}

pub async fn resolve_domain_impl(host: String) -> Result<ResolveDomainResult, AppError> {
    let trimmed = host.trim();
    let without_wildcard = trimmed.strip_prefix("*.").unwrap_or(trimmed);
    let cleaned = without_wildcard.trim_end_matches('.').to_ascii_lowercase();

    if !is_valid_domain_host(&cleaned) {
        return Err(AppError::new(
            "INVALID_HOST",
            format!("域名「{}」格式有误，请检查后重试。", cleaned),
        ));
    }

    let resolver = match TokioResolver::builder_tokio() {
        Ok(builder) => builder.build(),
        Err(_) => {
            TokioResolver::builder_with_config(
                ResolverConfig::default(),
                TokioConnectionProvider::default(),
            )
            .build()
        }
    };

    let lookup = tokio::time::timeout(
        Duration::from_secs(DNS_TIMEOUT_SECS),
        resolver.lookup_ip(cleaned.as_str()),
    )
    .await
    .map_err(|_| AppError::new("DNS_TIMEOUT", format!("查询「{}」的 IP 地址超时，请重试。", cleaned)))?
    .map_err(|e| AppError::new("DNS_ERROR", format!("无法查询「{}」的 IP 地址。{}", cleaned, e)))?;

    let mut seen = HashSet::new();
    let mut ipv4 = Vec::new();
    let mut ipv6 = Vec::new();

    for ip in lookup.iter() {
        let s = ip.to_string();
        if seen.insert(s.clone()) {
            if ip.is_ipv4() {
                ipv4.push(s);
            } else {
                ipv6.push(s);
            }
        }
    }

    ipv4.extend(ipv6);
    Ok(ResolveDomainResult { ips: ipv4 })
}

#[tauri::command]
pub async fn resolve_domain(host: String) -> Result<ResolveDomainResult, AppError> {
    resolve_domain_impl(host).await
}

// Routing tests have a separate, short deadline. The provider is selected
// explicitly and a failure must never leak the tested host to another resolver.
const TEST_DNS_TIMEOUT: Duration = Duration::from_secs(2);
const DNS_WIRE_TYPE: &str = "application/dns-message";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TestDnsProvider {
    Cloudflare,
    Alidns,
    System,
}

fn dns_error() -> AppError {
    AppError::new("DNS_ERROR", "DNS 查询失败，请重试或更换 DNS 服务。")
}

fn dns_timeout() -> AppError {
    AppError::new("DNS_TIMEOUT", "DNS 查询超时，请重试。")
}

fn doh_addresses(query: &Query, bytes: &[u8]) -> Result<Vec<IpAddr>, AppError> {
    let answer = Message::from_vec(bytes).map_err(|_| dns_error())?;
    if answer.message_type() != MessageType::Response
        || answer.response_code() != ResponseCode::NoError
        || answer.truncated()
        || answer.id() != 0
        || answer.queries() != std::slice::from_ref(query)
    {
        return Err(dns_error());
    }

    // A recursive answer can include CNAMEs. Ignore unrelated address records.
    let aliases: std::collections::HashMap<_, _> = answer
        .answers()
        .iter()
        .filter_map(|rr| match rr.data() {
            RData::CNAME(alias) => Some((rr.name(), &alias.0)),
            _ => None,
        })
        .collect();
    let mut owner = query.name();
    let mut seen = HashSet::new();
    while let Some(&next) = aliases.get(owner) {
        if !seen.insert(owner) {
            return Err(dns_error());
        }
        owner = next;
    }
    Ok(answer
        .answers()
        .iter()
        .filter(|rr| rr.name() == owner && rr.record_type() == query.query_type())
        .filter_map(|rr| rr.data().ip_addr())
        .collect())
}

async fn query_doh(
    client: &Client,
    endpoint: &Url,
    query: Query,
    deadline: tokio::time::Instant,
) -> Result<Vec<IpAddr>, AppError> {
    let mut message = Message::new();
    message.set_recursion_desired(true).add_query(query.clone());
    let mut response = client
        .post(endpoint.clone())
        .header(reqwest::header::ACCEPT, DNS_WIRE_TYPE)
        .header(reqwest::header::CONTENT_TYPE, DNS_WIRE_TYPE)
        .body(message.to_vec().map_err(|_| dns_error())?)
        .send()
        .await
        .map_err(|err| {
            if err.is_timeout() {
                dns_timeout()
            } else {
                dns_error()
            }
        })?;
    if response.status() != StatusCode::OK {
        return Err(dns_error());
    }
    let bytes = read_bounded_body(
        &mut response,
        u16::MAX as usize,
        deadline,
        endpoint,
        "DNS 响应",
    )
    .await?;
    doh_addresses(&query, &bytes)
}

async fn resolve_doh(host: &str, url: &str) -> Result<Vec<IpAddr>, AppError> {
    let endpoint = Url::parse(url).map_err(|_| dns_error())?;
    let deadline = tokio::time::Instant::now() + TEST_DNS_TIMEOUT;
    let client = build_client_for_url(&endpoint, TEST_DNS_TIMEOUT)?;
    let name = Name::from_ascii(format!("{host}.")).map_err(|_| dns_error())?;
    let lookup = |kind| {
        query_doh(
            &client,
            &endpoint,
            Query::query(name.clone(), kind),
            deadline,
        )
    };
    let (mut v4, v6) = tokio::try_join!(lookup(RecordType::A), lookup(RecordType::AAAA))?;
    v4.extend(v6);
    Ok(v4)
}

#[tauri::command]
pub async fn resolve_test_domain(
    host: String,
    provider: TestDnsProvider,
) -> Result<ResolveDomainResult, AppError> {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if !is_valid_domain_host(&host) {
        return Err(AppError::new("INVALID_HOST", "域名格式有误。"));
    }
    let addresses = tokio::time::timeout(TEST_DNS_TIMEOUT, async {
        match provider {
            TestDnsProvider::Cloudflare => {
                resolve_doh(&host, "https://cloudflare-dns.com/dns-query").await
            }
            TestDnsProvider::Alidns => resolve_doh(&host, "https://dns.alidns.com/dns-query").await,
            TestDnsProvider::System => tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map(|addrs| addrs.map(|addr| addr.ip()).collect())
                .map_err(|_| dns_error()),
        }
    })
    .await
    .map_err(|_| dns_timeout())??;
    if addresses.is_empty() {
        return Err(AppError::new("DNS_EMPTY", "未查到 IP 地址。"));
    }
    let mut seen = HashSet::new();
    let ips = addresses
        .into_iter()
        .filter(|ip| seen.insert(*ip))
        .map(|ip| ip.to_string())
        .collect();
    Ok(ResolveDomainResult { ips })
}

#[derive(Debug, Deserialize)]
struct IpApiResponse {
    query: Option<String>,
    country: Option<String>,
    #[serde(rename = "regionName")]
    region_name: Option<String>,
    city: Option<String>,
    isp: Option<String>,
    org: Option<String>,
    message: Option<String>,
}

pub async fn probe_exit_ip_impl(
    proxy_port: Option<u16>,
    endpoint_override: Option<&str>,
) -> Result<ExitProbeResult, AppError> {
    let start = Instant::now();
    let target_str = endpoint_override.unwrap_or("http://ip-api.com/json/?lang=zh-CN");
    let target_url = parse_http_url(target_str)?;
    let timeout = Duration::from_secs(PROBE_TIMEOUT_SECS);
    let deadline = tokio::time::Instant::now() + timeout;

    let (client_res, via_proxy) = match proxy_port {
        Some(port) if port >= 1 => {
            let proxy_url = format!("http://127.0.0.1:{port}");
            let client = Proxy::all(&proxy_url).and_then(|proxy| {
                Client::builder()
                    .redirect(Policy::none())
                    .proxy(proxy)
                    .timeout(timeout)
                    .build()
            });
            (client, format!("127.0.0.1:{port}"))
        }
        _ => {
            let mut builder = Client::builder().redirect(Policy::none()).timeout(timeout);
            if endpoint_override.is_some() || is_loopback_host(&target_url) {
                builder = builder.no_proxy();
            }
            (builder.build(), "系统当前路由/TUN".to_string())
        }
    };

    let client = match client_res {
        Ok(c) => c,
        Err(e) => {
            return Ok(ExitProbeResult {
                ok: false,
                ip: None,
                country: None,
                region: None,
                city: None,
                isp: None,
                latency_ms: None,
                via_proxy: Some(via_proxy),
                probed_at: Utc::now().to_rfc3339(),
                error: Some(format!(
                    "出口探测失败: {}",
                    redact_urls_in_text(&e.without_url().to_string())
                )),
            });
        }
    };

    let mut resp = match client
        .get(target_url.clone())
        .header(USER_AGENT, "RocketStudio/1.0")
        .header("Accept", "application/json")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return Ok(ExitProbeResult {
                ok: false,
                ip: None,
                country: None,
                region: None,
                city: None,
                isp: None,
                latency_ms: None,
                via_proxy: Some(via_proxy),
                probed_at: Utc::now().to_rfc3339(),
                error: Some(format!(
                    "出口探测失败: {}",
                    redact_urls_in_text(&e.without_url().to_string())
                )),
            });
        }
    };

    if !resp.status().is_success() {
        return Ok(ExitProbeResult {
            ok: false,
            ip: None,
            country: None,
            region: None,
            city: None,
            isp: None,
            latency_ms: Some(start.elapsed().as_millis() as u64),
            via_proxy: Some(via_proxy),
            probed_at: Utc::now().to_rfc3339(),
            error: Some(format!(
                "出口探测返回异常状态码 HTTP {}",
                resp.status().as_u16()
            )),
        });
    }

    let body_bytes = match read_bounded_body(
        &mut resp,
        MAX_PROBE_BYTES,
        deadline,
        &target_url,
        "出口 IP 查询结果",
    )
    .await
    {
        Ok(b) => b,
        Err(e) => {
            return Ok(ExitProbeResult {
                ok: false,
                ip: None,
                country: None,
                region: None,
                city: None,
                isp: None,
                latency_ms: Some(start.elapsed().as_millis() as u64),
                via_proxy: Some(via_proxy),
                probed_at: Utc::now().to_rfc3339(),
                error: Some(format!("出口探测失败: {}", e.message)),
            });
        }
    };

    let json: IpApiResponse = match serde_json::from_slice(&body_bytes) {
        Ok(j) => j,
        Err(_) => {
            return Ok(ExitProbeResult {
                ok: false,
                ip: None,
                country: None,
                region: None,
                city: None,
                isp: None,
                latency_ms: Some(start.elapsed().as_millis() as u64),
                via_proxy: Some(via_proxy),
                probed_at: Utc::now().to_rfc3339(),
                error: Some(
                    "代理返回的不是 JSON（请确认该端口是代理客户端的 HTTP 代理端口）".to_string(),
                ),
            });
        }
    };

    let latency_ms = start.elapsed().as_millis() as u64;
    let ok = json
        .query
        .as_deref()
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    let isp = json.isp.or(json.org).unwrap_or_default();

    Ok(ExitProbeResult {
        ok,
        ip: Some(json.query.unwrap_or_default()),
        country: Some(json.country.unwrap_or_default()),
        region: Some(json.region_name.unwrap_or_default()),
        city: Some(json.city.unwrap_or_default()),
        isp: Some(isp),
        latency_ms: Some(latency_ms),
        via_proxy: Some(via_proxy),
        probed_at: Utc::now().to_rfc3339(),
        error: if ok {
            None
        } else {
            Some(json.message.unwrap_or_else(|| "探测失败".to_string()))
        },
    })
}

#[tauri::command]
pub async fn probe_exit_ip(proxy_port: Option<u16>) -> Result<ExitProbeResult, AppError> {
    probe_exit_ip_impl(proxy_port, None).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{header, Response};
    use axum::routing::get;
    use axum::Router;
    use tokio::net::TcpListener;

    async fn spawn_test_server(app: Router) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{}", addr)
    }

    #[tokio::test]
    async fn test_dns_rejects_urls_and_arbitrary_resolvers() {
        assert!(serde_json::from_str::<TestDnsProvider>(r#""https://dns.example""#).is_err());
        let err = resolve_test_domain(
            "https://example.org/?token=SECRET".into(),
            TestDnsProvider::Cloudflare,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "INVALID_HOST");
        assert!(!err.message.contains("SECRET"));
    }

    #[tokio::test]
    async fn test_dns_dual_stack_doh_posts_in_parallel_and_follows_cname() {
        use hickory_resolver::proto::rr::{
            rdata::{A, AAAA, CNAME},
            Record,
        };
        let both_started = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let app = Router::new().route(
            "/dns-query",
            axum::routing::post(
                move |headers: axum::http::HeaderMap, bytes: axum::body::Bytes| {
                    let both_started = both_started.clone();
                    async move {
                        assert_eq!(headers[header::CONTENT_TYPE], DNS_WIRE_TYPE);
                        assert_eq!(headers[header::ACCEPT], DNS_WIRE_TYPE);
                        let mut packet = Message::from_vec(&bytes).unwrap();
                        let question = packet.query().unwrap();
                        assert_eq!(question.name().to_ascii(), "example.org.");
                        let kind = question.query_type();
                        let name = question.name().clone();
                        let alias = Name::from_ascii("alias.example.org.").unwrap();
                        let address = match kind {
                            RecordType::A => RData::A(A("192.0.2.8".parse().unwrap())),
                            RecordType::AAAA => RData::AAAA(AAAA("2001:db8::1".parse().unwrap())),
                            _ => panic!("unexpected query type"),
                        };
                        packet
                            .set_message_type(MessageType::Response)
                            .add_answer(Record::from_rdata(
                                name,
                                60,
                                RData::CNAME(CNAME(alias.clone())),
                            ))
                            .add_answer(Record::from_rdata(alias, 60, address))
                            .add_answer(Record::from_rdata(
                                Name::from_ascii("other.org.").unwrap(),
                                60,
                                RData::A(A("192.0.2.9".parse().unwrap())),
                            ));
                        both_started.wait().await;
                        (
                            [(header::CONTENT_TYPE, DNS_WIRE_TYPE)],
                            packet.to_vec().unwrap(),
                        )
                    }
                },
            ),
        );
        let endpoint = format!("{}/dns-query", spawn_test_server(app).await);
        let answer = resolve_doh("example.org", &endpoint).await.unwrap();
        assert_eq!(
            answer,
            vec![
                "192.0.2.8".parse::<IpAddr>().unwrap(),
                "2001:db8::1".parse().unwrap()
            ]
        );
    }

    #[test]
    fn test_dns_rejects_unrelated_questions_and_invalid_packets() {
        let name = Name::from_ascii("example.org.").unwrap();
        let query = Query::query(name.clone(), RecordType::A);
        let mut packet = Message::new();
        packet
            .set_message_type(MessageType::Response)
            .add_query(Query::query(name, RecordType::AAAA));
        assert!(doh_addresses(&query, &packet.to_vec().unwrap()).is_err());
        assert!(doh_addresses(&query, b"not a response").is_err());
    }

    #[tokio::test]
    async fn fetch_text_rejects_non_http_schemes() {
        let file_err = fetch_text_impl("file:///etc/passwd".into(), None, None, None)
            .await
            .unwrap_err();
        assert_eq!(file_err.code, "INVALID_SCHEME");

        let ftp_err = fetch_text_impl("ftp://example.com/sub?token=SECRET123".into(), None, None, None)
            .await
            .unwrap_err();
        assert_eq!(ftp_err.code, "INVALID_SCHEME");
        assert!(!ftp_err.message.contains("SECRET123"));
        assert!(ftp_err.message.contains("?…"));
    }

    #[tokio::test]
    async fn fetch_text_enforces_max_bytes_streaming_and_content_length() {
        let payload = "A".repeat(2048);
        let payload_clone = payload.clone();
        let app = Router::new()
            .route(
                "/fixed",
                get(move || async move { payload_clone.clone() }),
            )
            .route(
                "/chunked",
                get(|| async {
                    // Chunked response without Content-Length header
                    let body = Body::from_stream(futures_stream_chunks(vec![
                        Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![b'B'; 600])),
                        Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![b'B'; 600])),
                    ]));
                    Response::builder().status(200).body(body).unwrap()
                }),
            )
            .route(
                "/sub",
                get(|| async {
                    Response::builder()
                        .status(200)
                        .header(
                            "subscription-userinfo",
                            "upload=100; download=200; total=1000; expire=1900000000",
                        )
                        .body(Body::from("hello-sub"))
                        .unwrap()
                }),
            );

        let base = spawn_test_server(app).await;

        // Content-Length > maxBytes fails cleanly without leaking secret query
        let err = fetch_text_impl(
            format!("{base}/fixed?token=TOPSECRET"),
            None,
            Some(1024),
            Some(5000),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "RESPONSE_TOO_LARGE");
        assert!(!err.message.contains("TOPSECRET"));

        // Chunked streaming body > maxBytes aborts cleanly
        let err = fetch_text_impl(
            format!("{base}/chunked?token=CHUNKSECRET"),
            None,
            Some(1024),
            Some(5000),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "RESPONSE_TOO_LARGE");
        assert!(!err.message.contains("CHUNKSECRET"));

        // Within limit succeeds and extracts subscription-userinfo
        let ok = fetch_text_impl(format!("{base}/sub"), None, Some(1024), Some(5000))
            .await
            .unwrap();
        assert_eq!(ok.status, 200);
        assert_eq!(ok.text, "hello-sub");
        assert_eq!(
            ok.subscription_userinfo.as_deref(),
            Some("upload=100; download=200; total=1000; expire=1900000000")
        );
    }

    #[tokio::test]
    async fn fetch_text_rejects_redirect_to_non_http_and_caps_redirect_count() {
        let app = Router::new()
            .route(
                "/redir-file",
                get(|| async {
                    Response::builder()
                        .status(302)
                        .header(header::LOCATION, "file:///etc/passwd")
                        .body(Body::empty())
                        .unwrap()
                }),
            )
            .route(
                "/redir-ftp",
                get(|| async {
                    Response::builder()
                        .status(301)
                        .header(header::LOCATION, "ftp://evil.example.com/file")
                        .body(Body::empty())
                        .unwrap()
                }),
            )
            .route(
                "/redir-ok",
                get(|| async {
                    Response::builder()
                        .status(302)
                        .header(header::LOCATION, "/final")
                        .body(Body::empty())
                        .unwrap()
                }),
            )
            .route("/final", get(|| async { "reached-final" }))
            .route(
                "/redir-loop",
                get(|| async {
                    Response::builder()
                        .status(302)
                        .header(header::LOCATION, "/redir-loop")
                        .body(Body::empty())
                        .unwrap()
                }),
            );

        let base = spawn_test_server(app).await;

        let err_file = fetch_text_impl(
            format!("{base}/redir-file?token=SECRET_R1"),
            None,
            None,
            Some(5000),
        )
        .await
        .unwrap_err();
        assert_eq!(err_file.code, "INVALID_REDIRECT_SCHEME");
        assert!(!err_file.message.contains("SECRET_R1"));

        let err_ftp = fetch_text_impl(format!("{base}/redir-ftp"), None, None, Some(5000))
            .await
            .unwrap_err();
        assert_eq!(err_ftp.code, "INVALID_REDIRECT_SCHEME");

        let ok = fetch_text_impl(format!("{base}/redir-ok"), None, None, Some(5000))
            .await
            .unwrap();
        assert_eq!(ok.status, 200);
        assert_eq!(ok.text, "reached-final");

        let loop_err = fetch_text_impl(format!("{base}/redir-loop"), None, None, Some(5000))
            .await
            .unwrap_err();
        assert_eq!(loop_err.code, "TOO_MANY_REDIRECTS");
    }

    #[tokio::test]
    async fn probe_exit_ip_parses_ip_api_response_and_handles_non_json() {
        let app = Router::new()
            .route(
                "/ok",
                get(|| async {
                    Response::builder()
                        .status(200)
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Body::from(
                            r#"{"query":"203.0.113.42","country":"台湾","regionName":"台北","city":"台北市","isp":"HiNet"}"#,
                        ))
                        .unwrap()
                }),
            )
            .route("/bad", get(|| async { "not-json" }));

        let base = spawn_test_server(app).await;

        let ok = probe_exit_ip_impl(None, Some(&format!("{base}/ok")))
            .await
            .unwrap();
        assert!(ok.ok);
        assert_eq!(ok.ip.as_deref(), Some("203.0.113.42"));
        assert_eq!(ok.country.as_deref(), Some("台湾"));
        assert_eq!(ok.region.as_deref(), Some("台北"));
        assert_eq!(ok.city.as_deref(), Some("台北市"));
        assert_eq!(ok.isp.as_deref(), Some("HiNet"));
        assert_eq!(ok.via_proxy.as_deref(), Some("系统当前路由/TUN"));
        assert!(ok.error.is_none());

        let v = serde_json::to_value(&ok).unwrap();
        assert!(v.get("latencyMs").is_some());
        assert!(v.get("viaProxy").is_some());
        assert!(v.get("probedAt").is_some());

        let bad = probe_exit_ip_impl(None, Some(&format!("{base}/bad")))
            .await
            .unwrap();
        assert!(!bad.ok);
        assert!(bad.error.is_some());
    }

    #[test]
    fn redirect_target_blocks_ssrf_across_network_boundaries() {
        let public = Url::parse("https://sub.example.com/sub?token=SECRET").unwrap();
        let lan = Url::parse("http://192.168.1.10/sub").unwrap();
        let loopback = Url::parse("http://127.0.0.1:47830/mcp").unwrap();
        let loopback_v6 = Url::parse("http://[::1]:47830/mcp").unwrap();
        let localhost_dot = Url::parse("http://localhost.:47830/mcp").unwrap();
        let metadata = Url::parse("http://169.254.169.254/latest/meta-data/").unwrap();
        let private_lan = Url::parse("http://10.0.0.1/admin").unwrap();
        let other_public = Url::parse("https://cdn.example.net/file").unwrap();

        // Public -> loopback/private/link-local blocked without leaking query string
        for target in [&loopback, &loopback_v6, &localhost_dot, &metadata, &private_lan] {
            let err = validate_redirect_target(&public, &public, target).unwrap_err();
            assert_eq!(err.code, "INVALID_REDIRECT_TARGET");
            assert!(!err.message.contains("SECRET"));
        }
        // Public -> public allowed
        assert!(validate_redirect_target(&public, &public, &other_public).is_ok());
        // LAN -> loopback blocked, LAN -> LAN allowed
        assert_eq!(
            validate_redirect_target(&lan, &lan, &loopback).unwrap_err().code,
            "INVALID_REDIRECT_TARGET"
        );
        assert!(validate_redirect_target(&lan, &lan, &private_lan).is_ok());
        // Loopback -> loopback allowed (e.g. local subconverter / tests)
        assert!(validate_redirect_target(&loopback, &loopback, &loopback_v6).is_ok());
    }

    #[test]
    fn domain_host_validation_rejects_malformed_and_raw_ip() {
        assert!(is_valid_domain_host("example.com"));
        assert!(is_valid_domain_host("sub-1.example.co.uk"));
        assert!(!is_valid_domain_host("a..b.com"));
        assert!(!is_valid_domain_host("-bad.com"));
        assert!(!is_valid_domain_host("bad-.com"));
        assert!(!is_valid_domain_host("1.2.3.4"));
        assert!(!is_valid_domain_host("localhost"));
    }

    #[tokio::test]
    async fn probe_exit_ip_rejects_redirects_and_oversized_bodies() {
        let app = Router::new()
            .route(
                "/redir",
                get(|| async {
                    Response::builder()
                        .status(302)
                        .header(header::LOCATION, "/ok")
                        .body(Body::empty())
                        .unwrap()
                }),
            )
            .route("/huge", get(|| async { "X".repeat(128 * 1024) }));
        let base = spawn_test_server(app).await;

        let redir = probe_exit_ip_impl(None, Some(&format!("{base}/redir")))
            .await
            .unwrap();
        assert!(!redir.ok);
        assert!(redir.error.as_deref().unwrap_or("").contains("302"));

        let huge = probe_exit_ip_impl(None, Some(&format!("{base}/huge")))
            .await
            .unwrap();
        assert!(!huge.ok);
        assert!(huge.error.is_some());
    }

    // Minimal Vec-backed Stream without adding futures crate dependency
    struct VecStream<T>(std::vec::IntoIter<T>);

    impl<T: Unpin> futures_core::Stream for VecStream<T> {
        type Item = T;
        fn poll_next(
            mut self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Self::Item>> {
            std::task::Poll::Ready(self.0.next())
        }
    }

    fn futures_stream_chunks<T>(items: Vec<T>) -> VecStream<T> {
        VecStream(items.into_iter())
    }
}
