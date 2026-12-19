//! Only the stable release in this repository is eligible. Neither the renderer
//! nor latest.json can choose the host, authentication parameters or local paths.
use reqwest::header::ACCEPT;
use semver::Version;
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tauri::{AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::{io::AsyncReadExt, process::Command, sync::Mutex, time::timeout};

const RELEASES: &str = "repos/qlsalj/rocket-studio/releases";
const ASSET_BASE: &str = "https://github.com/qlsalj/rocket-studio/releases/download/";
const JSON_LIMIT: u64 = 2 * 1024 * 1024;
const PACKAGE_LIMIT: u64 = 512 * 1024 * 1024;
const BUSY: &str = "正在检查或安装更新，请稍后再试。";
const RECHECK: &str = "请重新检查更新并确认版本。";
const NO_PACKAGE: &str = "此版本没有适用于当前系统的签名更新包。";
const CLI_ERROR: &str =
    "无法读取 GitHub 正式版。可能尚未发布，请确认 GitHub CLI 已登录并有权访问此仓库。";
const NETWORK_ERROR: &str =
    "无法读取 GitHub 正式版。请检查网络，私有仓库可使用已登录的 GitHub CLI。";

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    body: Option<String>,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    id: u64,
    name: String,
    size: u64,
    browser_download_url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    current_version: String,
    version: Option<String>,
    notes: Option<String>,
    can_install: bool,
    reason: Option<&'static str>,
}

#[derive(Clone, Copy)]
enum Resource {
    Latest,
    List,
    Asset(u64),
}

impl Resource {
    fn path(self) -> String {
        match self {
            Self::Latest => format!("{RELEASES}/latest"),
            Self::List => format!("{RELEASES}?per_page=10"),
            Self::Asset(id) => format!("{RELEASES}/assets/{id}"),
        }
    }

    fn accept(self) -> &'static str {
        match self {
            Self::Latest | Self::List => "application/vnd.github+json",
            Self::Asset(_) => "application/octet-stream",
        }
    }
}

enum Source {
    Public(reqwest::Client),
    Cli(PathBuf),
}

// Launch a known executable directly. Do not run a shell, search the current
// directory, read gh's token, or pass the release name or its URLs to gh.
fn gh_path() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    let paths = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"];
    #[cfg(windows)]
    let paths = [
        r"C:\Program Files\GitHub CLI\gh.exe",
        r"C:\Program Files (x86)\GitHub CLI\gh.exe",
    ];
    #[cfg(not(any(target_os = "macos", windows)))]
    let paths = ["/usr/bin/gh", "/usr/local/bin/gh", "/snap/bin/gh"];
    paths
        .into_iter()
        .map(PathBuf::from)
        .find(|path| path.is_file())
}

impl Source {
    fn new(use_github_cli: bool) -> Result<Self, &'static str> {
        if use_github_cli {
            return gh_path()
                .map(Self::Cli)
                .ok_or("未找到 GitHub CLI，请先安装并登录。");
        }
        reqwest::Client::builder()
            .https_only(true)
            .user_agent("Rocket-Studio-updater")
            .build()
            .map(Self::Public)
            .map_err(|_| NETWORK_ERROR)
    }

    async fn fetch(&self, resource: Resource, limit: u64) -> Result<Vec<u8>, &'static str> {
        let seconds = if limit == PACKAGE_LIMIT { 300 } else { 20 };
        timeout(Duration::from_secs(seconds), self.read(resource, limit))
            .await
            .map_err(|_| "连接 GitHub 超时，请稍后重试。")?
    }

    async fn read(&self, resource: Resource, limit: u64) -> Result<Vec<u8>, &'static str> {
        let mut bytes = Vec::new();
        match self {
            Self::Public(client) => {
                let mut response = client
                    .get(format!("https://api.github.com/{}", resource.path()))
                    .header(ACCEPT, resource.accept())
                    .send()
                    .await
                    .and_then(reqwest::Response::error_for_status)
                    .map_err(|_| NETWORK_ERROR)?;
                while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK_ERROR)? {
                    if (bytes.len() + chunk.len()) as u64 > limit {
                        return Err(NO_PACKAGE);
                    }
                    bytes.extend_from_slice(&chunk);
                }
            }
            Self::Cli(exe) => {
                let mut command = Command::new(exe);
                #[cfg(windows)]
                command.creation_flags(0x08000000); // CREATE_NO_WINDOW
                let mut child = command
                    .args([
                        "api",
                        "--hostname",
                        "github.com",
                        "--method",
                        "GET",
                        "--header",
                    ])
                    .arg(format!("Accept: {}", resource.accept()))
                    .arg(resource.path())
                    .env("GH_PROMPT_DISABLED", "1")
                    .env("GH_NO_UPDATE_NOTIFIER", "1")
                    .env_remove("GH_DEBUG")
                    .stdin(Stdio::null())
                    .stderr(Stdio::null())
                    .stdout(Stdio::piped())
                    .kill_on_drop(true)
                    .spawn()
                    .map_err(|_| CLI_ERROR)?;
                child
                    .stdout
                    .take()
                    .ok_or(CLI_ERROR)?
                    .take(limit + 1)
                    .read_to_end(&mut bytes)
                    .await
                    .map_err(|_| CLI_ERROR)?;
                if bytes.len() as u64 > limit {
                    return Err(NO_PACKAGE);
                }
                if !child.wait().await.map_err(|_| CLI_ERROR)?.success() {
                    return Err(CLI_ERROR);
                }
            }
        }
        Ok(bytes)
    }
}

struct Pending {
    update: Update,
    source: Source,
    asset: u64,
    size: u64,
}

#[derive(Default)]
pub struct UpdateState(Mutex<Option<Pending>>);

fn newer_release(release: &Release, current: &Version) -> Result<Option<String>, &'static str> {
    let version = Version::parse(
        release
            .tag_name
            .strip_prefix('v')
            .unwrap_or(&release.tag_name),
    )
    .map_err(|_| "GitHub 发布版本格式不正确。")?;
    if release.draft || release.prerelease || !version.pre.is_empty() {
        return Err("GitHub 暂无可用正式版。");
    }
    Ok(version
        .cmp_precedence(current)
        .is_gt()
        .then(|| version.to_string()))
}

fn package<'a>(
    release: &'a Release,
    version: &str,
    announced: &str,
    url: &str,
) -> Option<&'a Asset> {
    if announced != version {
        return None;
    }
    let prefix = format!("{ASSET_BASE}{}/", release.tag_name);
    let name = url.strip_prefix(&prefix)?;
    if name.is_empty() || name.contains(['/', '?', '#']) {
        return None;
    }
    release.assets.iter().find(|asset| {
        asset.browser_download_url == url && (1..=PACKAGE_LIMIT).contains(&asset.size)
    })
}

async fn pending(
    app: &AppHandle,
    source: Source,
    release: &Release,
    version: &str,
) -> Result<Pending, &'static str> {
    if cfg!(debug_assertions) {
        return Err("开发版不支持直接安装更新。");
    }
    #[cfg(target_os = "linux")]
    {
        use tauri::Manager;
        if app.env().appimage.is_none() {
            return Err("请使用系统软件包管理器更新此安装版本。");
        }
    }
    let config = &app.config().plugins.0["updater"];
    if config["pubkey"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .is_empty()
        || config["requireSignedVersion"] != true
    {
        return Err("当前安装版本未配置更新签名验证。");
    }
    let manifest = release
        .assets
        .iter()
        .find(|a| a.name == "latest.json" && (1..=JSON_LIMIT).contains(&a.size))
        .ok_or(NO_PACKAGE)?;
    let raw = source
        .fetch(Resource::Asset(manifest.id), JSON_LIMIT)
        .await?;
    // restore_update selects the native OS/architecture and requires a signed
    // version. Its URL is matched against the release but never requested.
    let update = app
        .updater_builder()
        .restart_after_install(true)
        .build()
        .map_err(|_| NO_PACKAGE)?
        .restore_update(serde_json::from_slice(&raw).map_err(|_| NO_PACKAGE)?)
        .map_err(|_| NO_PACKAGE)?
        .ok_or(NO_PACKAGE)?;
    if update.signature.trim().is_empty() {
        return Err(NO_PACKAGE);
    }
    let file = package(
        release,
        version,
        &update.version,
        update.download_url.as_str(),
    )
    .ok_or(NO_PACKAGE)?;
    Ok(Pending {
        update,
        source,
        asset: file.id,
        size: file.size,
    })
}

// GitHub also returns 404 for a readable repository which has only drafts.
// Never treat an inaccessible, incomplete or malformed listing as proof of that.
fn no_stable_release(raw: &[u8]) -> bool {
    #[derive(Deserialize)]
    struct Flags {
        draft: bool,
        prerelease: bool,
    }
    serde_json::from_slice::<Vec<Flags>>(raw).is_ok_and(|entries| {
        entries.len() < 10 && entries.iter().all(|entry| entry.draft || entry.prerelease)
    })
}

#[tauri::command]
pub async fn check_app_update(
    app: AppHandle,
    state: State<'_, UpdateState>,
    use_github_cli: bool,
) -> Result<UpdateInfo, &'static str> {
    let mut slot = state.0.try_lock().map_err(|_| BUSY)?;
    *slot = None;
    let source = Source::new(use_github_cli)?;
    let raw = match source.fetch(Resource::Latest, JSON_LIMIT).await {
        Ok(raw) => raw,
        Err(error @ (CLI_ERROR | NETWORK_ERROR)) => {
            if source
                .fetch(Resource::List, JSON_LIMIT)
                .await
                .is_ok_and(|data| no_stable_release(&data))
            {
                return Ok(UpdateInfo {
                    current_version: app.package_info().version.to_string(),
                    version: None,
                    notes: None,
                    can_install: false,
                    reason: Some("尚未发布正式版".into()),
                });
            }
            return Err(error);
        }
        Err(error) => return Err(error),
    };
    let release: Release =
        serde_json::from_slice(&raw).map_err(|_| "无法识别 GitHub 返回的版本信息。")?;
    let current = &app.package_info().version;
    let version = newer_release(&release, current)?;
    let mut reason = None;
    if let Some(new) = version.as_deref() {
        match pending(&app, source, &release, new).await {
            Ok(verified_source) => *slot = Some(verified_source),
            Err(message) => reason = Some(message),
        }
    }
    Ok(UpdateInfo {
        current_version: current.to_string(),
        notes: version
            .as_ref()
            .and(release.body)
            .map(|s| s.chars().take(4096).collect()),
        version,
        can_install: slot.is_some(),
        reason,
    })
}

#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    state: State<'_, UpdateState>,
    version: String,
) -> Result<(), &'static str> {
    let slot = state.0.try_lock().map_err(|_| BUSY)?;
    let candidate = slot
        .as_ref()
        .filter(|p| p.update.version == version)
        .ok_or(RECHECK)?;
    let bytes = candidate
        .source
        .fetch(Resource::Asset(candidate.asset), PACKAGE_LIMIT)
        .await?;
    if bytes.len() as u64 != candidate.size {
        return Err("更新包下载不完整，请重新检查更新。");
    }
    // Tauri verifies both the package bytes and the signed version before
    // writing anything. Windows hands restart over to its installer and exits.
    let update = candidate.update.clone();
    tauri::async_runtime::spawn_blocking(move || update.install(bytes))
        .await
        .map_err(|_| "安装更新失败，请稍后重试。")?
        .map_err(|_| "更新包签名、版本校验或安装失败，请重新检查更新。")?;
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::json;
    use tauri::test::{mock_builder, mock_context, noop_assets};

    fn release() -> Release {
        Release {
            tag_name: "v2.0.0".into(),
            draft: false,
            prerelease: false,
            body: None,
            assets: vec![Asset {
                id: 123,
                name: "Rocket.Studio.app.tar.gz".into(),
                size: 4,
                browser_download_url: format!("{ASSET_BASE}v2.0.0/Rocket.Studio.app.tar.gz"),
            }],
        }
    }

    #[test]
    fn distinguishes_a_draft_only_repository_from_unavailable_release_data() {
        assert!(no_stable_release(b"[]"));
        assert!(no_stable_release(
            br#"[{"draft":true,"prerelease":false},{"draft":false,"prerelease":true}]"#
        ));
        assert!(!no_stable_release(
            br#"[{"draft":false,"prerelease":false}]"#
        ));
        assert!(!no_stable_release(br#"{"message":"Not Found"}"#));
        let page = vec![json!({"draft":true,"prerelease":false}); 10];
        assert!(!no_stable_release(&serde_json::to_vec(&page).unwrap()));
    }

    #[test]
    fn accepts_only_newer_stable_releases() {
        let current = Version::new(0, 1, 2);
        let mut r = release();
        assert_eq!(
            newer_release(&r, &current).unwrap().as_deref(),
            Some("2.0.0")
        );
        r.draft = true;
        assert!(newer_release(&r, &current).is_err());
        r.draft = false;
        r.prerelease = true;
        assert!(newer_release(&r, &current).is_err());
        r.prerelease = false;
        for invalid in ["v2.0.0-beta.1", "other", "v2.0.0/path"] {
            r.tag_name = invalid.into();
            assert!(newer_release(&r, &current).is_err());
        }
        for old in ["v0.1.1", "0.1.2", "v0.1.2+newbuild"] {
            r.tag_name = old.into();
            assert_eq!(newer_release(&r, &current).unwrap(), None);
        }
    }

    #[test]
    fn only_downloads_an_asset_from_the_checked_tag_by_its_numeric_id() {
        let mut r = release();
        let url = r.assets[0].browser_download_url.clone();
        assert_eq!(package(&r, "2.0.0", "2.0.0", &url).unwrap().id, 123);
        assert!(package(&r, "2.0.0", "1.0.0", &url).is_none());
        assert!(package(&r, "2.0.0", "2.0.0", &format!("{url}.sig")).is_none());
        for invalid in [
            url.replace("github.com", "example.org"),
            url.replace("/v2.", "/v1."),
            url.replace("qlsalj", "other"),
            url.replace("/rocket-studio/", "/unrelated-repository/"),
            format!("{url}?extra=true"),
        ] {
            r.assets[0].browser_download_url = invalid.clone();
            assert!(package(&r, "2.0.0", "2.0.0", &invalid).is_none());
        }
        assert_eq!(
            Resource::Asset(123).path(),
            "repos/qlsalj/rocket-studio/releases/assets/123"
        );
        assert_eq!(
            Resource::Latest.path(),
            "repos/qlsalj/rocket-studio/releases/latest"
        );
    }

    #[test]
    fn verifies_signed_version_and_bytes_without_installing_or_contacting_github() {
        // Public test vector from tauri-plugin-updater 2.14.1, src/updater.rs.
        const PUBLIC: &str = "untrusted comment: minisign public key: A49EF4746FA6E6D7\nRWTX5qZvdPSepDGWg2bz8n6ArQnBMwgQK1geVosorcbLzcunD+KJ+cYe";
        const SIGNATURE: &str = "untrusted comment: signature from tauri secret key\nRUTX5qZvdPSepPF2zsjvP/L/TQtBLRnWRvaq+4omK1UEugtQp/USrGiI1v762sDy3id3aor7bRC9ETyeot6lMHHrWoZ5hjUM1Qc=\ntrusted comment: timestamp:1791649051\tfile:payload\tversion:2.0.0\nDDq2CLOEl5cQmC2eJRHlnZPVViOZsu1CjpPKQoei4A/XBfkDqGO0B+QMrcrHgEQ5qV3mne75tdFWhJpqUXh9AA==";
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let mut plugin = config["plugins"]["updater"].clone();
        assert_eq!(plugin["requireSignedVersion"], true);
        assert_eq!(plugin["allowDowngrades"], false);
        plugin["pubkey"] = json!(STANDARD.encode(PUBLIC));
        let mut ctx = mock_context(noop_assets());
        ctx.package_info_mut().version = Version::new(0, 1, 2);
        ctx.config_mut()
            .plugins
            .0
            .insert("updater".to_string(), plugin);
        let app = mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(ctx)
            .unwrap();
        let updater = app
            .updater_builder()
            .target("test-target")
            .configure_client(|_| panic!("unexpected network request"))
            .build()
            .unwrap();
        let restore = |version: &str| {
            updater
                .restore_update(json!({
                    "version": version,
                    "platforms": {"test-target": {
                        "url": "https://example.invalid/test",
                        "signature": STANDARD.encode(SIGNATURE)
                    }}
                }))
                .unwrap()
                .unwrap()
        };
        let update = restore("2.0.0");
        update.verify(b"test").unwrap();
        assert!(update.verify(b"modified").is_err());
        assert!(restore("9.0.0").verify(b"test").is_err());
    }
}
