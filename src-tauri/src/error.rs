use serde::{Deserialize, Serialize};
use url::Url;

/// Structured error returned by all Tauri commands, serialized as `{ code, message }`.
/// Error messages MUST NEVER contain raw URL query strings or secret tokens.
#[derive(Debug, Clone, Serialize, Deserialize, thiserror::Error)]
#[error("{code}: {message}")]
pub struct AppError {
    pub code: String,
    pub message: String,
}

impl AppError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

/// Redact sensitive parts of a URL before including it in errors or logs:
/// - Strips query string values and replaces any present query with `?…`.
/// - Strips fragments (`#...`) to prevent fragment token leaks.
/// - Masks embedded credentials (`user:***@host` when password is present,
///   or `***@host` when only a username/token is present).
/// - For opaque proxy URI schemes (`ss://`, `ssr://`, `vmess://`), redacts the
///   entire authority/payload because it encodes credentials directly.
pub fn redact_url(raw: &str) -> String {
    let trimmed = raw.trim();

    if let Some((scheme, rest)) = trimmed.split_once("://") {
        let lower_scheme = scheme.to_ascii_lowercase();
        if matches!(lower_scheme.as_str(), "ss" | "ssr" | "vmess") && !rest.is_empty() {
            return format!("{lower_scheme}://***");
        }
    }

    if let Ok(mut parsed) = Url::parse(trimmed) {
        let had_query = parsed.query().is_some();
        parsed.set_query(None);
        parsed.set_fragment(None);
        if parsed.password().is_some() {
            let _ = parsed.set_password(Some("***"));
        } else if !parsed.username().is_empty() {
            let _ = parsed.set_username("***");
        }
        let mut base = parsed.to_string();
        if had_query {
            base.push_str("?…");
        }
        return base;
    }

    // Fallback for malformed / partial URLs: strip fragment, query, and userinfo.
    let without_frag = match trimmed.find('#') {
        Some(idx) => &trimmed[..idx],
        None => trimmed,
    };
    let (before_query, had_query) = match without_frag.find('?') {
        Some(idx) => (&without_frag[..idx], true),
        None => (without_frag, false),
    };
    let sanitized = redact_fallback_userinfo(before_query);
    if had_query {
        format!("{sanitized}?…")
    } else {
        sanitized
    }
}

fn redact_fallback_userinfo(url_no_query: &str) -> String {
    let Some(scheme_end) = url_no_query.find("://") else {
        return url_no_query.to_string();
    };
    let auth_start = scheme_end + 3;
    let rest = &url_no_query[auth_start..];
    let authority_end = rest.find('/').unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let Some(at_pos) = authority.rfind('@') else {
        return url_no_query.to_string();
    };
    let userinfo = &authority[..at_pos];
    let host_and_path = &rest[at_pos + 1..];
    let redacted_userinfo = if let Some((user, _)) = userinfo.split_once(':') {
        if user.is_empty() {
            "***".to_string()
        } else {
            format!("{user}:***")
        }
    } else {
        "***".to_string()
    };
    format!(
        "{}{}{}{}",
        &url_no_query[..auth_start],
        redacted_userinfo,
        "@",
        host_and_path
    )
}

const REDACT_TEXT_SCHEMES: [&str; 18] = [
    "https://",
    "http://",
    "ftp://",
    "wss://",
    "ws://",
    "socks5h://",
    "socks5://",
    "socks://",
    "hysteria2://",
    "hysteria://",
    "hy2://",
    "wireguard://",
    "trojan://",
    "vless://",
    "vmess://",
    "anytls://",
    "tuic://",
    "ssr://",
];
const REDACT_TEXT_SHORT_SCHEMES: [&str; 2] = ["ss://", "wg://"];

fn is_scheme_boundary(prefix: &str) -> bool {
    match prefix.chars().next_back() {
        None => true,
        Some(c) => !(c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')),
    }
}

fn find_next_uri_start(text: &str) -> Option<usize> {
    let lower = text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut best: Option<usize> = None;

    for scheme in REDACT_TEXT_SCHEMES
        .iter()
        .chain(REDACT_TEXT_SHORT_SCHEMES.iter())
    {
        let mut search_from = 0;
        while let Some(rel) = lower[search_from..].find(scheme) {
            let idx = search_from + rel;
            // Verify boundary on the original ASCII prefix (lowercase preserves ASCII byte offsets)
            if idx <= bytes.len() && is_scheme_boundary(&lower[..idx]) {
                if best.map_or(true, |b| idx < b) {
                    best = Some(idx);
                }
                break;
            }
            search_from = idx + 1;
        }
    }
    best
}

/// Scans arbitrary text (such as subprocess stdout/stderr or network error strings)
/// and redacts any embedded HTTP/FTP/WebSocket/proxy URIs via `redact_url()`.
pub fn redact_urls_in_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;

    while !rest.is_empty() {
        let Some(idx) = find_next_uri_start(rest) else {
            out.push_str(rest);
            break;
        };

        out.push_str(&rest[..idx]);
        let after = &rest[idx..];
        let end = after
            .find(|c: char| {
                c.is_whitespace() || matches!(c, '"' | '\'' | '`' | '<' | '>' | ')' | ']' | '}')
            })
            .unwrap_or(after.len());

        let candidate = &after[..end];
        out.push_str(&redact_url(candidate));
        rest = &after[end..];
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_url_strips_query_and_preserves_scheme_host_path() {
        assert_eq!(
            redact_url("https://a.example.com/sub/v1?token=SECRET_AAA&flag=1"),
            "https://a.example.com/sub/v1?…"
        );
        assert_eq!(
            redact_url("http://127.0.0.1:8080/api/download?key=123#frag"),
            "http://127.0.0.1:8080/api/download?…"
        );
    }

    #[test]
    fn redact_url_preserves_url_without_query() {
        assert_eq!(
            redact_url("https://raw.githubusercontent.com/user/repo/main/rule.yaml"),
            "https://raw.githubusercontent.com/user/repo/main/rule.yaml"
        );
    }

    #[test]
    fn redact_url_handles_empty_query_and_password() {
        assert_eq!(
            redact_url("https://example.com/sub?"),
            "https://example.com/sub?…"
        );
        assert_eq!(
            redact_url("https://alice:supersecret@example.com/sub?token=XYZ"),
            "https://alice:***@example.com/sub?…"
        );
    }

    #[test]
    fn redact_url_handles_malformed_url_with_query() {
        assert_eq!(
            redact_url("not-a-valid-url/path?token=SECRET"),
            "not-a-valid-url/path?…"
        );
        assert!(!redact_url("not-a-valid-url/path?token=SECRET").contains("SECRET"));
    }

    #[test]
    fn redact_urls_in_text_strips_queries_from_logs() {
        let log = r#"level=error msg="failed to fetch https://a.example.com/sub?token=SECRET_AAA&x=1 and http://b.example.com/p?k=2""#;
        let cleaned = redact_urls_in_text(log);
        assert!(!cleaned.contains("SECRET_AAA"));
        assert!(!cleaned.contains("k=2"));
        assert!(cleaned.contains("https://a.example.com/sub?…"));
        assert!(cleaned.contains("http://b.example.com/p?…"));
    }

    #[test]
    fn redact_url_and_text_handle_token_userinfo_uppercase_and_proxy_uris() {
        assert_eq!(
            redact_url("https://SECRET_TOKEN@example.com/sub?a=1"),
            "https://***@example.com/sub?…"
        );
        let malformed = redact_url("https://alice:SUPERSECRET@bad host/sub?k=v#frag");
        assert!(!malformed.contains("SUPERSECRET"));
        assert!(!malformed.contains("k=v"));
        assert!(!malformed.contains("frag"));
        assert!(malformed.ends_with("?…"));

        let log = "err HTTPS://sub.example.com/p?token=UP1 trojan://MY_PASS@node.example:443?sni=x#US ss://YWVzLTI1Ni1nY206U0VDUkVU@1.2.3.4:8388#HK vmess://eyJwcyI6IlNFQ1JFVCJ9";
        let cleaned = redact_urls_in_text(log);
        assert!(!cleaned.contains("UP1"));
        assert!(!cleaned.contains("MY_PASS"));
        assert!(!cleaned.contains("YWVzLTI1Ni1nY206U0VDUkVU"));
        assert!(!cleaned.contains("eyJwcyI6IlNFQ1JFVCJ9"));
        assert!(cleaned.contains("https://sub.example.com/p?…"));
        assert!(cleaned.contains("trojan://***@node.example:443?…"));
        assert!(cleaned.contains("ss://***"));
        assert!(cleaned.contains("vmess://***"));
    }

    #[test]
    fn app_error_serializes_as_code_and_message() {
        let err = AppError::new("INVALID_URL", "Bad URL");
        let v = serde_json::to_value(&err).unwrap();
        assert_eq!(v["code"], "INVALID_URL");
        assert_eq!(v["message"], "Bad URL");
    }
}
