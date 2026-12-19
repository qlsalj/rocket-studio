use super::{net::DEFAULT_MAX_BYTES, projects::read_bounded_utf8_file};
use crate::error::AppError;
use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine as _};
use std::{fs, path::PathBuf};
use url::Url;

fn invalid_file() -> AppError {
    // Never echo a source path, file contents, or a filesystem error.
    AppError::new(
        "INVALID_SUB_FILE",
        "无法读取本地订阅，请检查文件、大小和格式",
    )
}

fn local_path(source: &str) -> Option<PathBuf> {
    let input = source.trim();
    if input.chars().any(char::is_control) {
        return None;
    }
    let path = if input
        .get(..7)
        .is_some_and(|s| s.eq_ignore_ascii_case("file://"))
    {
        let rest = &input[7..];
        let (host, path) = rest.split_once('/')?;
        if (!host.is_empty() && !host.eq_ignore_ascii_case("localhost"))
            || path.starts_with('/')
            || path.get(..3).is_some_and(|prefix| {
                prefix.eq_ignore_ascii_case("%2f") || prefix.eq_ignore_ascii_case("%5c")
            })
            || rest.contains(['?', '#', '\\'])
        {
            return None;
        }
        Url::parse(input).ok()?.to_file_path().ok()?
    } else {
        PathBuf::from(input)
    };
    let path_text = path.to_str()?;
    if !path.is_absolute()
        || path_text.starts_with("//")
        || path_text.starts_with("/\\")
        || path_text.starts_with("\\\\")
        || path_text.chars().any(char::is_control)
    {
        return None;
    }
    Some(path)
}

// Guard the IPC boundary: this command cannot be used as a generic text reader.
// The shared subscription parser then validates entries and extracts public metadata.
fn subscription_format(text: &str) -> bool {
    if text.contains('\0') {
        return false;
    }
    if text
        .lines()
        .any(|line| line.trim_start().starts_with("proxies:"))
    {
        return text.contains("name:") && text.contains("type:") && text.contains("server:");
    }
    let mut found = false;
    for line in text.lines().map(str::trim) {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((scheme, body)) = line.split_once("://") else {
            return false;
        };
        if body.is_empty()
            || !matches!(
                scheme.to_ascii_lowercase().as_str(),
                "ss" | "ssr"
                    | "vmess"
                    | "vless"
                    | "trojan"
                    | "hysteria"
                    | "hysteria2"
                    | "hy2"
                    | "tuic"
                    | "socks"
                    | "socks5"
                    | "wireguard"
                    | "anytls"
                    | "snell"
            )
        {
            return false;
        }
        found = true;
    }
    found
}

fn read_local(source: &str) -> Result<String, AppError> {
    let path = local_path(source).ok_or_else(invalid_file)?;
    // Check before opening to avoid blocking on a FIFO. The bounded reader
    // rechecks the opened file and caps the stream even if the file grows.
    if !fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file()) {
        return Err(invalid_file());
    }
    let raw =
        read_bounded_utf8_file(&path, DEFAULT_MAX_BYTES as u64).map_err(|_| invalid_file())?;
    let text = raw.trim_start_matches('\u{feff}').trim();
    if subscription_format(text) {
        return Ok(raw);
    }
    let b64: String = text
        .trim_end_matches('=')
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            _ => c,
        })
        .collect();
    let bytes = STANDARD_NO_PAD.decode(b64).map_err(|_| invalid_file())?;
    let decoded = String::from_utf8(bytes).map_err(|_| invalid_file())?;
    subscription_format(decoded.trim())
        .then_some(decoded)
        .ok_or_else(invalid_file)
}

#[tauri::command]
pub async fn read_subscription_file(source: String) -> Result<String, AppError> {
    tokio::task::spawn_blocking(move || read_local(&source))
        .await
        .map_err(|_| invalid_file())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_remote_or_relative_sources_without_echoing_input() {
        for input in [
            "file://private.example/sub.yaml",
            "//private.example/sub.yaml",
            r"\\private.example\sub.yaml",
            "file:///tmp/a?token=secret",
            "file:///tmp/a#secret",
            "file:////private.example/sub.yaml",
            "file:///%2fprivate.example/sub.yaml",
            "subscriptions/file.txt",
            "https://private.example/sub",
        ] {
            assert!(local_path(input).is_none());
            let err = read_local(input).unwrap_err();
            assert!(!err.to_string().contains("private"));
            assert!(!err.to_string().contains("secret"));
        }
    }

    #[test]
    fn accepts_local_uri_yaml_and_base64_but_rejects_non_subscriptions() {
        let dir = std::env::temp_dir().join(format!("rocket-sub-{}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("本地 1.txt");
        let url = Url::from_file_path(&path).unwrap();
        let text = "ss://YWVzOnRlc3Q@example.invalid:443#One";
        fs::write(&path, text).unwrap();
        assert_eq!(read_local(path.to_str().unwrap()).unwrap(), text);
        assert_eq!(read_local(url.as_str()).unwrap(), text);
        fs::write(&path, STANDARD_NO_PAD.encode(text)).unwrap();
        assert_eq!(read_local(url.as_str()).unwrap(), text);
        let yaml = "proxies:\n  - { name: One, type: ss, server: example.invalid, port: 443 }";
        fs::write(&path, yaml).unwrap();
        assert_eq!(read_local(url.as_str()).unwrap(), yaml);
        assert!(read_local(dir.to_str().unwrap()).is_err());
        for contents in [
            "",
            "private",
            "https://example.invalid/?token=secret",
            "secret\nss://x",
            "ss://x\0",
        ] {
            fs::write(&path, contents).unwrap();
            assert!(read_local(url.as_str()).is_err());
        }
        let file = fs::File::create(&path).unwrap();
        file.set_len(DEFAULT_MAX_BYTES as u64 + 1).unwrap();
        assert!(read_local(url.as_str()).is_err());
        drop(file);
        #[cfg(unix)]
        {
            fs::write(&path, text).unwrap();
            let alias = dir.join("alias");
            std::os::unix::fs::symlink(&path, &alias).unwrap();
            assert!(read_local(alias.to_str().unwrap()).is_err());
        }
        fs::remove_dir_all(&dir).unwrap();
    }
}
