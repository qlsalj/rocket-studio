use std::env;
use std::ffi::OsStr;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use rand::RngCore;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

use crate::commands::net::DEFAULT_MAX_BYTES;
use crate::error::{redact_urls_in_text, AppError};

const DEFAULT_MIHOMO_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_MIHOMO_OUTPUT_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MihomoCheckResult {
    pub ok: bool,
    pub output: String,
}

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn create() -> Result<Self, AppError> {
        for _ in 0..8 {
            let mut rand_bytes = [0u8; 16];
            rand::rngs::OsRng.fill_bytes(&mut rand_bytes);
            let suffix: String = rand_bytes.iter().map(|b| format!("{b:02x}")).collect();
            let path = env::temp_dir().join(format!("rocket-studio-mihomo-{suffix}"));

            let mut builder = DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            match builder.create(&path) {
                Ok(()) => return Ok(Self { path }),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => {
                    return Err(AppError::new(
                        "IO_ERROR",
                        format!("无法创建 Mihomo 临时目录。{e}"),
                    ));
                }
            }
        }
        Err(AppError::new(
            "IO_ERROR",
            "无法创建独立的 Mihomo 临时目录，请重试。",
        ))
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), AppError> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path).map_err(|e| {
        AppError::new(
            "IO_ERROR",
            format!("无法创建 Mihomo 临时配置。{e}"),
        )
    })?;
    file.write_all(bytes).map_err(|e| {
        AppError::new(
            "IO_ERROR",
            format!("无法写入 Mihomo 临时配置。{e}"),
        )
    })?;
    Ok(())
}

async fn read_bounded_stream<R: AsyncRead + Unpin>(
    stream: Option<R>,
    limit: usize,
) -> std::io::Result<Vec<u8>> {
    let Some(mut reader) = stream else {
        return Ok(Vec::new());
    };
    let mut buf = Vec::new();
    let mut limited = (&mut reader).take((limit as u64).saturating_add(1));
    limited.read_to_end(&mut buf).await?;
    if buf.len() > limit {
        buf.truncate(limit);
        buf.extend_from_slice(b"\n... [output truncated]");
        // Drain remaining bytes without buffering so the child does not block on a full pipe.
        let mut sink = [0u8; 4096];
        while reader.read(&mut sink).await? > 0 {}
    }
    Ok(buf)
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn find_mihomo_in_path(path_var: Option<&OsStr>) -> Option<PathBuf> {
    let path_var = path_var?;
    #[cfg(windows)]
    let candidates = ["mihomo.exe", "mihomo.cmd", "mihomo.bat", "mihomo"];
    #[cfg(not(windows))]
    let candidates = ["mihomo"];

    for dir in env::split_paths(path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        for name in candidates {
            let full = dir.join(name);
            if is_executable_file(&full) {
                return Some(full);
            }
        }
    }
    None
}

pub async fn mihomo_check_with_binary(
    binary: &Path,
    yaml: &str,
    timeout: Duration,
) -> Result<MihomoCheckResult, AppError> {
    if yaml.trim().is_empty() {
        return Err(AppError::new(
            "INVALID_YAML",
            "请先生成 Mihomo 配置。",
        ));
    }
    if yaml.len() > DEFAULT_MAX_BYTES {
        return Err(AppError::new(
            "YAML_TOO_LARGE",
            format!("配置过大，最多支持 {} 字节。", DEFAULT_MAX_BYTES),
        ));
    }

    let tmp_dir = TempDirGuard::create()?;
    let config_path = tmp_dir.path().join("config.yaml");
    write_private_file(&config_path, yaml.as_bytes())?;

    let mut cmd = Command::new(binary);
    cmd.arg("-t")
        .arg("-d")
        .arg(tmp_dir.path())
        .arg("-f")
        .arg(&config_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd.spawn().map_err(|e| {
        AppError::new(
            "MIHOMO_EXEC_ERROR",
            format!("无法启动 Mihomo 内核。{e}"),
        )
    })?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let run_res = tokio::time::timeout(timeout, async {
        tokio::try_join!(
            child.wait(),
            read_bounded_stream(stdout_pipe, MAX_MIHOMO_OUTPUT_BYTES),
            read_bounded_stream(stderr_pipe, MAX_MIHOMO_OUTPUT_BYTES),
        )
    })
    .await;

    let (status, stdout_bytes, stderr_bytes) = match run_res {
        Ok(Ok(tuple)) => tuple,
        Ok(Err(e)) => {
            let _ = child.kill().await;
            return Err(AppError::new(
                "MIHOMO_EXEC_ERROR",
                format!("无法获取 Mihomo 检查结果。{e}"),
            ));
        }
        Err(_) => {
            let _ = child.kill().await;
            return Err(AppError::new(
                "MIHOMO_TIMEOUT",
                format!("Mihomo 检查已超过 {} 秒，请稍后重试。", timeout.as_secs()),
            ));
        }
    };

    let stdout = String::from_utf8_lossy(&stdout_bytes);
    let stderr = String::from_utf8_lossy(&stderr_bytes);
    let combined = match (stdout.trim().is_empty(), stderr.trim().is_empty()) {
        (false, false) => format!("{}\n{}", stdout.trim_end(), stderr.trim_end()),
        (false, true) => stdout.trim_end().to_string(),
        (true, false) => stderr.trim_end().to_string(),
        (true, true) => String::new(),
    };

    Ok(MihomoCheckResult {
        ok: status.success(),
        output: redact_urls_in_text(&combined),
    })
}

pub async fn mihomo_check_impl(yaml: String) -> Result<MihomoCheckResult, AppError> {
    let binary = find_mihomo_in_path(env::var_os("PATH").as_deref()).ok_or_else(|| {
        AppError::new(
            "MIHOMO_NOT_FOUND",
            "未在系统 PATH 中找到 mihomo 可执行文件，请先安装 mihomo 内核",
        )
    })?;
    mihomo_check_with_binary(&binary, &yaml, DEFAULT_MIHOMO_TIMEOUT).await
}

#[tauri::command]
pub async fn mihomo_check(yaml: String) -> Result<MihomoCheckResult, AppError> {
    mihomo_check_impl(yaml).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_mihomo_returns_none_when_absent() {
        let empty = std::ffi::OsString::from("");
        assert!(find_mihomo_in_path(Some(&empty)).is_none());
        assert!(find_mihomo_in_path(None).is_none());
    }

    #[cfg(unix)]
    fn write_fake_mihomo_script(dir: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let script_path = dir.join("mihomo");
        fs::write(&script_path, body).unwrap();
        let mut perms = fs::metadata(&script_path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&script_path, perms).unwrap();
        script_path
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mihomo_check_passes_args_redacts_urls_and_cleans_temp_dir() {
        let bin_dir = TempDirGuard::create().unwrap();
        let marker_file = bin_dir.path().join("seen_tmp_dir.txt");
        let script = format!(
            "#!/bin/sh\n\
            # Expect: -t -d <dir> -f <file>\n\
            if [ \"$1\" != \"-t\" ] || [ \"$2\" != \"-d\" ] || [ \"$4\" != \"-f\" ]; then\n\
              echo \"bad args: $*\" >&2\n\
              exit 2\n\
            fi\n\
            printf '%s' \"$3\" > \"{}\"\n\
            if grep -q 'invalid-trigger' \"$5\"; then\n\
              echo 'level=error msg=\"fetch https://a.example.com/sub?token=SECRET_TOKEN_1 failed\"' >&2\n\
              exit 1\n\
            fi\n\
            echo 'configuration file test is successful (src: https://b.example.com/sub?token=SECRET_TOKEN_2)'\n\
            exit 0\n",
            marker_file.display()
        );
        let bin_path = write_fake_mihomo_script(bin_dir.path(), &script);

        // Verify find_mihomo_in_path discovers the executable
        assert_eq!(
            find_mihomo_in_path(Some(bin_dir.path().as_os_str())),
            Some(bin_path.clone())
        );

        // Success case
        let ok_res = mihomo_check_with_binary(
            &bin_path,
            "mixed-port: 7890\nmode: rule\n",
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert!(ok_res.ok);
        assert!(ok_res.output.contains("https://b.example.com/sub?…"));
        assert!(!ok_res.output.contains("SECRET_TOKEN_2"));

        // Verify isolated temp dir was cleaned up
        let used_tmp = fs::read_to_string(&marker_file).unwrap();
        assert!(!Path::new(&used_tmp).exists(), "temp dir should be removed");

        // Failure case (non-zero exit -> ok=false, URLs redacted)
        let fail_res = mihomo_check_with_binary(
            &bin_path,
            "invalid-trigger: true\n",
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert!(!fail_res.ok);
        assert!(fail_res.output.contains("https://a.example.com/sub?…"));
        assert!(!fail_res.output.contains("SECRET_TOKEN_1"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mihomo_check_enforces_timeout() {
        let bin_dir = TempDirGuard::create().unwrap();
        let bin_path = write_fake_mihomo_script(bin_dir.path(), "#!/bin/sh\nsleep 5\n");

        let err = mihomo_check_with_binary(
            &bin_path,
            "mode: rule\n",
            Duration::from_millis(200),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "MIHOMO_TIMEOUT");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mihomo_check_uses_private_temp_permissions_and_bounds_output() {
        use std::os::unix::fs::PermissionsExt;

        let bin_dir = TempDirGuard::create().unwrap();
        assert_eq!(fs::metadata(bin_dir.path()).unwrap().permissions().mode() & 0o777, 0o700);

        let perms_file = bin_dir.path().join("seen_perms.txt");
        let script = format!(
            "#!/bin/sh\n\
            if [ \"$(uname)\" = \"Darwin\" ]; then\n\
              stat -f '%Lp' \"$3\" \"$5\" > \"{}\"\n\
            else\n\
              stat -c '%a' \"$3\" \"$5\" > \"{}\"\n\
            fi\n\
            head -c 350000 /dev/zero | tr '\\0' 'A'\n\
            exit 0\n",
            perms_file.display(),
            perms_file.display(),
        );
        let bin_path = write_fake_mihomo_script(bin_dir.path(), &script);

        let res = mihomo_check_with_binary(&bin_path, "mode: rule\n", Duration::from_secs(5))
            .await
            .unwrap();
        assert!(res.ok);
        assert!(res.output.contains("[output truncated]"));
        assert!(res.output.len() < 300_000);

        let perms_raw = fs::read_to_string(&perms_file).unwrap();
        let modes: Vec<&str> = perms_raw.lines().collect();
        assert_eq!(modes, vec!["700", "600"]);
    }
}
