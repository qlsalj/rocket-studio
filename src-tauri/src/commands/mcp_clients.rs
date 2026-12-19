//! One-click MCP client configuration detection, installation, and removal.
//!
//! Only touches a fixed allowlist of known agent client config files in the user's home/config
//! directory; never accepts arbitrary paths from the frontend, never embeds bearer tokens
//! (always registers the `rocket-studio mcp` stdio bridge), preserves existing file permissions
//! and formatting, and refuses to overwrite unparseable JSON/TOML files.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rand::RngCore;
use serde::{Deserialize, Serialize};

use crate::error::AppError;

const SERVER_KEY: &str = "rocket-studio";
const MAX_CONFIG_FILE_BYTES: u64 = 32 * 1024 * 1024;

static CONFIG_WRITE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum McpClientId {
    Antigravity,
    ClaudeCode,
    Codex,
    ClaudeDesktop,
    Cursor,
}

const ALL_CLIENTS: [McpClientId; 5] = [
    McpClientId::Antigravity,
    McpClientId::ClaudeCode,
    McpClientId::Codex,
    McpClientId::ClaudeDesktop,
    McpClientId::Cursor,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpClientInstallState {
    NotInstalled,
    Installed,
    OutdatedPath,
    CustomConfig,
    ConfigError,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpClientInfo {
    pub id: McpClientId,
    pub name: String,
    pub config_path: String,
    pub detected: bool,
    pub state: McpClientInstallState,
    pub configured_command: Option<String>,
    pub error: Option<String>,
    pub reload_hint: String,
}

#[derive(Debug, Clone)]
struct ClientEnv {
    home: PathBuf,
    app_data: Option<PathBuf>,
    xdg_config: Option<PathBuf>,
    executable: String,
    check_system_apps: bool,
}

impl ClientEnv {
    fn from_system() -> Result<Self, AppError> {
        let home = home_dir().ok_or_else(|| {
            AppError::new("HOME_NOT_FOUND", "无法定位当前用户的主目录")
        })?;
        let executable = std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .map_err(|e| AppError::new("EXE_NOT_FOUND", format!("无法获取当前应用路径：{e}")))?;
        Ok(Self {
            home,
            app_data: std::env::var_os("APPDATA").filter(|v| !v.is_empty()).map(PathBuf::from),
            xdg_config: std::env::var_os("XDG_CONFIG_HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from),
            executable,
            check_system_apps: true,
        })
    }
}

fn home_dir() -> Option<PathBuf> {
    if cfg!(target_os = "windows") {
        std::env::var_os("USERPROFILE")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    } else {
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
}

fn client_name(id: McpClientId) -> &'static str {
    match id {
        McpClientId::Antigravity => "Antigravity",
        McpClientId::ClaudeCode => "Claude Code",
        McpClientId::Codex => "Codex",
        McpClientId::ClaudeDesktop => "Claude 桌面版",
        McpClientId::Cursor => "Cursor",
    }
}

fn client_reload_hint(id: McpClientId) -> &'static str {
    match id {
        McpClientId::Antigravity => {
            "在 Antigravity 里点右上角「… → MCP Servers」刷新，或新开对话即可生效"
        }
        McpClientId::ClaudeCode => "已写入全局配置，新开 Claude Code 会话即可生效",
        McpClientId::Codex => "重启 Codex 或新开会话即可生效",
        McpClientId::ClaudeDesktop => "重启 Claude 桌面版即可生效",
        McpClientId::Cursor => "在 Cursor 的 MCP 设置中刷新或重启 Cursor 即可生效",
    }
}

fn client_config_path(id: McpClientId, env: &ClientEnv) -> PathBuf {
    match id {
        McpClientId::Antigravity => env.home.join(".gemini").join("config").join("mcp_config.json"),
        McpClientId::ClaudeCode => env.home.join(".claude.json"),
        McpClientId::Codex => env.home.join(".codex").join("config.toml"),
        McpClientId::ClaudeDesktop => {
            if cfg!(target_os = "macos") {
                env.home
                    .join("Library")
                    .join("Application Support")
                    .join("Claude")
                    .join("claude_desktop_config.json")
            } else if cfg!(target_os = "windows") {
                env.app_data
                    .clone()
                    .unwrap_or_else(|| env.home.join("AppData").join("Roaming"))
                    .join("Claude")
                    .join("claude_desktop_config.json")
            } else {
                env.xdg_config
                    .clone()
                    .unwrap_or_else(|| env.home.join(".config"))
                    .join("Claude")
                    .join("claude_desktop_config.json")
            }
        }
        McpClientId::Cursor => env.home.join(".cursor").join("mcp.json"),
    }
}

fn display_path(path: &Path, home: &Path) -> String {
    if !cfg!(target_os = "windows") {
        if let Ok(rel) = path.strip_prefix(home) {
            return format!("~/{}", rel.to_string_lossy());
        }
    }
    path.to_string_lossy().into_owned()
}

fn binary_exists_in_common_locations(bin: &str, home: &Path) -> bool {
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            if dir.join(bin).is_file() {
                return true;
            }
        }
    }
    if cfg!(not(target_os = "windows")) {
        let candidates = [
            home.join(".local").join("bin").join(bin),
            PathBuf::from("/opt/homebrew/bin").join(bin),
            PathBuf::from("/usr/local/bin").join(bin),
        ];
        if candidates.iter().any(|p| p.is_file()) {
            return true;
        }
    }
    false
}

fn is_client_detected(id: McpClientId, config_path: &Path, env: &ClientEnv) -> bool {
    if config_path.is_file() {
        return true;
    }
    let dir_detected = match id {
        McpClientId::Antigravity => {
            env.home.join(".gemini").join("config").is_dir()
                || env.home.join(".gemini").join("antigravity").is_dir()
        }
        McpClientId::ClaudeCode => env.home.join(".claude").is_dir(),
        McpClientId::Codex => env.home.join(".codex").is_dir(),
        McpClientId::ClaudeDesktop => config_path.parent().is_some_and(|p| p.is_dir()),
        McpClientId::Cursor => env.home.join(".cursor").is_dir(),
    };
    if dir_detected {
        return true;
    }
    if !env.check_system_apps {
        return false;
    }
    match id {
        McpClientId::Antigravity => {
            (cfg!(target_os = "macos") && Path::new("/Applications/Antigravity.app").exists())
                || binary_exists_in_common_locations("agy", &env.home)
        }
        McpClientId::ClaudeCode => binary_exists_in_common_locations("claude", &env.home),
        McpClientId::Codex => {
            (cfg!(target_os = "macos") && Path::new("/Applications/Codex.app").exists())
                || binary_exists_in_common_locations("codex", &env.home)
        }
        McpClientId::ClaudeDesktop => {
            cfg!(target_os = "macos") && Path::new("/Applications/Claude.app").exists()
        }
        McpClientId::Cursor => {
            cfg!(target_os = "macos") && Path::new("/Applications/Cursor.app").exists()
        }
    }
}

fn read_existing_config(path: &Path) -> Result<Option<String>, AppError> {
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(AppError::new(
                "CONFIG_READ_ERROR",
                format!("无法读取配置文件：{e}"),
            ))
        }
    };
    if !meta.is_file() {
        return Err(AppError::new(
            "CONFIG_INVALID_PATH",
            "配置路径不是普通文件，无法写入",
        ));
    }
    if meta.len() > MAX_CONFIG_FILE_BYTES {
        return Err(AppError::new(
            "CONFIG_TOO_LARGE",
            "配置文件超过 32 MB 上限，已跳过以免损坏",
        ));
    }
    let content = fs::read_to_string(path)
        .map_err(|e| AppError::new("CONFIG_READ_ERROR", format!("读取配置文件失败：{e}")))?;
    Ok(Some(content))
}

fn resolve_write_target(path: &Path) -> Result<PathBuf, AppError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            let resolved = fs::canonicalize(path).map_err(|e| {
                AppError::new(
                    "CONFIG_SYMLINK_ERROR",
                    format!("配置文件符号链接指向无效目标：{e}"),
                )
            })?;
            if resolved.is_dir() {
                return Err(AppError::new(
                    "CONFIG_INVALID_PATH",
                    "配置路径指向目录，无法写入",
                ));
            }
            Ok(resolved)
        }
        Ok(meta) if meta.is_dir() => Err(AppError::new(
            "CONFIG_INVALID_PATH",
            "配置路径是目录，无法写入",
        )),
        Ok(_) => Ok(path.to_path_buf()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(path.to_path_buf()),
        Err(e) => Err(AppError::new(
            "CONFIG_READ_ERROR",
            format!("无法检查配置文件状态：{e}"),
        )),
    }
}

fn write_config_atomic(path: &Path, content: &str) -> Result<(), AppError> {
    let target = resolve_write_target(path)?;
    let parent = target
        .parent()
        .ok_or_else(|| AppError::new("CONFIG_WRITE_ERROR", "配置文件缺少父目录"))?;
    fs::create_dir_all(parent)
        .map_err(|e| AppError::new("CONFIG_WRITE_ERROR", format!("创建配置目录失败：{e}")))?;

    #[cfg(unix)]
    let file_mode = {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(&target)
            .ok()
            .map(|m| m.permissions().mode() & 0o777)
            .unwrap_or(0o600)
    };

    let mut rand_bytes = [0u8; 8];
    rand::rngs::OsRng.fill_bytes(&mut rand_bytes);
    let suffix: String = rand_bytes.iter().map(|b| format!("{b:02x}")).collect();
    let tmp = parent.join(format!(".rocket-studio-mcp.{suffix}.tmp"));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(file_mode);
    }

    let mut file = opts
        .open(&tmp)
        .map_err(|e| AppError::new("CONFIG_WRITE_ERROR", format!("创建临时配置文件失败：{e}")))?;
    if let Err(e) = file.write_all(content.as_bytes()).and_then(|_| file.sync_all()) {
        let _ = fs::remove_file(&tmp);
        return Err(AppError::new(
            "CONFIG_WRITE_ERROR",
            format!("写入配置文件失败：{e}"),
        ));
    }
    drop(file);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(file_mode));
    }

    if let Err(e) = fs::rename(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        return Err(AppError::new(
            "CONFIG_WRITE_ERROR",
            format!("保存配置文件失败：{e}"),
        ));
    }
    Ok(())
}

fn is_mcp_args_json(args: Option<&serde_json::Value>) -> bool {
    let Some(arr) = args.and_then(|v| v.as_array()) else {
        return false;
    };
    arr.len() == 1 && arr[0].as_str() == Some("mcp")
}

fn inspect_json_state(
    path: &Path,
    executable: &str,
) -> (McpClientInstallState, Option<String>, Option<String>) {
    let content = match read_existing_config(path) {
        Ok(Some(c)) if !c.trim().is_empty() => c,
        Ok(_) => return (McpClientInstallState::NotInstalled, None, None),
        Err(e) => return (McpClientInstallState::ConfigError, None, Some(e.message)),
    };

    let root: serde_json::Value = match serde_json::from_str(&content) {
        Ok(v) => v,
        Err(_) => {
            return (
                McpClientInstallState::ConfigError,
                None,
                Some("配置文件不是合法的 JSON，已跳过自动修改以免覆盖原有内容".to_string()),
            );
        }
    };

    let Some(obj) = root.as_object() else {
        return (
            McpClientInstallState::ConfigError,
            None,
            Some("配置文件根节点不是 JSON 对象".to_string()),
        );
    };

    let Some(servers_val) = obj.get("mcpServers") else {
        return (McpClientInstallState::NotInstalled, None, None);
    };
    if servers_val.is_null() {
        return (McpClientInstallState::NotInstalled, None, None);
    }
    let Some(servers) = servers_val.as_object() else {
        return (
            McpClientInstallState::ConfigError,
            None,
            Some("配置文件中的 mcpServers 字段不是对象".to_string()),
        );
    };

    let Some(entry) = servers.get(SERVER_KEY) else {
        return (McpClientInstallState::NotInstalled, None, None);
    };
    let Some(entry_obj) = entry.as_object() else {
        return (McpClientInstallState::CustomConfig, None, None);
    };

    let has_url = entry_obj.contains_key("url") || entry_obj.contains_key("serverUrl");
    if !has_url {
        if let Some(cmd) = entry_obj.get("command").and_then(|v| v.as_str()) {
            if is_mcp_args_json(entry_obj.get("args")) {
                if cmd == executable {
                    return (
                        McpClientInstallState::Installed,
                        Some(cmd.to_string()),
                        None,
                    );
                }
                return (
                    McpClientInstallState::OutdatedPath,
                    Some(cmd.to_string()),
                    None,
                );
            }
        }
    }

    let configured = entry_obj
        .get("command")
        .or_else(|| entry_obj.get("url"))
        .or_else(|| entry_obj.get("serverUrl"))
        .and_then(|v| v.as_str())
        .map(String::from);
    (McpClientInstallState::CustomConfig, configured, None)
}

fn inspect_codex_state(
    path: &Path,
    executable: &str,
) -> (McpClientInstallState, Option<String>, Option<String>) {
    let content = match read_existing_config(path) {
        Ok(Some(c)) if !c.trim().is_empty() => c,
        Ok(_) => return (McpClientInstallState::NotInstalled, None, None),
        Err(e) => return (McpClientInstallState::ConfigError, None, Some(e.message)),
    };

    let doc: toml_edit::DocumentMut = match content.parse() {
        Ok(d) => d,
        Err(_) => {
            return (
                McpClientInstallState::ConfigError,
                None,
                Some("配置文件不是合法的 TOML，已跳过自动修改以免覆盖原有内容".to_string()),
            );
        }
    };

    let Some(mcp_servers_item) = doc.get("mcp_servers") else {
        return (McpClientInstallState::NotInstalled, None, None);
    };
    let Some(mcp_servers) = mcp_servers_item.as_table_like() else {
        return (
            McpClientInstallState::ConfigError,
            None,
            Some("配置文件中的 mcp_servers 不是 TOML 表".to_string()),
        );
    };

    let Some(entry_item) = mcp_servers.get(SERVER_KEY) else {
        return (McpClientInstallState::NotInstalled, None, None);
    };
    let Some(entry) = entry_item.as_table_like() else {
        return (McpClientInstallState::CustomConfig, None, None);
    };

    let has_url = entry.get("url").is_some();
    let args_match = entry
        .get("args")
        .and_then(|v| v.as_array())
        .is_some_and(|arr| arr.len() == 1 && arr.get(0).and_then(|v| v.as_str()) == Some("mcp"));

    if !has_url && args_match {
        if let Some(cmd) = entry.get("command").and_then(|v| v.as_str()) {
            if cmd == executable {
                return (
                    McpClientInstallState::Installed,
                    Some(cmd.to_string()),
                    None,
                );
            }
            return (
                McpClientInstallState::OutdatedPath,
                Some(cmd.to_string()),
                None,
            );
        }
    }

    let configured = entry
        .get("command")
        .or_else(|| entry.get("url"))
        .and_then(|v| v.as_str())
        .map(String::from);
    (McpClientInstallState::CustomConfig, configured, None)
}

fn inspect_client(id: McpClientId, env: &ClientEnv) -> McpClientInfo {
    let path = client_config_path(id, env);
    let detected = is_client_detected(id, &path, env);
    let (state, configured_command, error) = match id {
        McpClientId::Codex => inspect_codex_state(&path, &env.executable),
        _ => inspect_json_state(&path, &env.executable),
    };
    McpClientInfo {
        id,
        name: client_name(id).to_string(),
        config_path: display_path(&path, &env.home),
        detected,
        state,
        configured_command,
        error,
        reload_hint: client_reload_hint(id).to_string(),
    }
}

fn install_json_client(id: McpClientId, path: &Path, executable: &str) -> Result<(), AppError> {
    let mut root: serde_json::Value = match read_existing_config(path)? {
        Some(c) if !c.trim().is_empty() => serde_json::from_str(&c).map_err(|_| {
            AppError::new(
                "CONFIG_PARSE_ERROR",
                "配置文件 JSON 语法有误，已拒绝覆盖以保护原有配置",
            )
        })?,
        _ => serde_json::json!({}),
    };

    let root_obj = root.as_object_mut().ok_or_else(|| {
        AppError::new(
            "CONFIG_PARSE_ERROR",
            "配置文件根节点不是 JSON 对象，已拒绝覆盖",
        )
    })?;

    if !root_obj.contains_key("mcpServers") || root_obj.get("mcpServers").is_some_and(|v| v.is_null())
    {
        root_obj.insert("mcpServers".to_string(), serde_json::json!({}));
    }
    let servers = root_obj
        .get_mut("mcpServers")
        .and_then(|v| v.as_object_mut())
        .ok_or_else(|| {
            AppError::new(
                "CONFIG_PARSE_ERROR",
                "配置文件中的 mcpServers 不是对象，已拒绝覆盖",
            )
        })?;

    let entry = match id {
        McpClientId::ClaudeCode => serde_json::json!({
            "type": "stdio",
            "command": executable,
            "args": ["mcp"],
            "env": {},
        }),
        _ => serde_json::json!({
            "command": executable,
            "args": ["mcp"],
        }),
    };
    servers.insert(SERVER_KEY.to_string(), entry);

    let mut serialized = serde_json::to_string_pretty(&root)
        .map_err(|e| AppError::new("CONFIG_WRITE_ERROR", format!("序列化 JSON 失败：{e}")))?;
    serialized.push('\n');
    write_config_atomic(path, &serialized)
}

fn uninstall_json_client(path: &Path) -> Result<(), AppError> {
    let Some(content) = read_existing_config(path)? else {
        return Ok(());
    };
    if content.trim().is_empty() {
        return Ok(());
    }
    let mut root: serde_json::Value = serde_json::from_str(&content).map_err(|_| {
        AppError::new(
            "CONFIG_PARSE_ERROR",
            "配置文件 JSON 语法有误，已拒绝修改以保护原有配置",
        )
    })?;
    let Some(servers) = root
        .as_object_mut()
        .and_then(|o| o.get_mut("mcpServers"))
        .and_then(|v| v.as_object_mut())
    else {
        return Ok(());
    };
    if servers.shift_remove(SERVER_KEY).is_none() {
        return Ok(());
    }
    let mut serialized = serde_json::to_string_pretty(&root)
        .map_err(|e| AppError::new("CONFIG_WRITE_ERROR", format!("序列化 JSON 失败：{e}")))?;
    serialized.push('\n');
    write_config_atomic(path, &serialized)
}

fn install_codex_client(path: &Path, executable: &str) -> Result<(), AppError> {
    let mut doc: toml_edit::DocumentMut = match read_existing_config(path)? {
        Some(c) if !c.trim().is_empty() => c.parse().map_err(|_| {
            AppError::new(
                "CONFIG_PARSE_ERROR",
                "~/.codex/config.toml 语法有误，已拒绝覆盖以保护原有配置",
            )
        })?,
        _ => toml_edit::DocumentMut::new(),
    };

    if doc.get("mcp_servers").is_none() {
        let mut t = toml_edit::Table::new();
        t.set_implicit(true);
        doc.insert("mcp_servers", toml_edit::Item::Table(t));
    }

    let Some(mcp_servers_item) = doc.get_mut("mcp_servers") else {
        return Err(AppError::new(
            "CONFIG_PARSE_ERROR",
            "无法在 ~/.codex/config.toml 中定位 mcp_servers",
        ));
    };

    if let Some(inline) = mcp_servers_item.as_inline_table() {
        // Convert inline `mcp_servers = { ... }` to a normal table without losing sibling keys.
        let mut expanded = inline.clone().into_table();
        expanded.set_implicit(false);
        *mcp_servers_item = toml_edit::Item::Table(expanded);
    }

    let Some(mcp_servers) = mcp_servers_item.as_table_mut() else {
        return Err(AppError::new(
            "CONFIG_PARSE_ERROR",
            "~/.codex/config.toml 中的 mcp_servers 不是表，已拒绝覆盖",
        ));
    };

    let mut entry = toml_edit::Table::new();
    entry.insert("command", toml_edit::value(executable));
    let mut args = toml_edit::Array::new();
    args.push("mcp");
    entry.insert("args", toml_edit::value(args));
    mcp_servers.insert(SERVER_KEY, toml_edit::Item::Table(entry));

    let mut serialized = doc.to_string();
    if !serialized.ends_with('\n') {
        serialized.push('\n');
    }
    write_config_atomic(path, &serialized)
}

fn uninstall_codex_client(path: &Path) -> Result<(), AppError> {
    let Some(content) = read_existing_config(path)? else {
        return Ok(());
    };
    if content.trim().is_empty() {
        return Ok(());
    }
    let mut doc: toml_edit::DocumentMut = content.parse().map_err(|_| {
        AppError::new(
            "CONFIG_PARSE_ERROR",
            "~/.codex/config.toml 语法有误，已拒绝修改以保护原有配置",
        )
    })?;
    let removed = match doc.get_mut("mcp_servers") {
        Some(item) if item.is_table() => item
            .as_table_mut()
            .and_then(|t| t.remove(SERVER_KEY))
            .is_some(),
        Some(item) if item.is_inline_table() => item
            .as_inline_table_mut()
            .and_then(|t| t.remove(SERVER_KEY))
            .is_some(),
        _ => false,
    };
    if !removed {
        return Ok(());
    }
    let mut serialized = doc.to_string();
    if !serialized.is_empty() && !serialized.ends_with('\n') {
        serialized.push('\n');
    }
    write_config_atomic(path, &serialized)
}

fn quick_connect_clients(linux: bool) -> impl Iterator<Item = McpClientId> {
    ALL_CLIENTS
        .into_iter()
        .filter(move |id| !linux || *id != McpClientId::ClaudeDesktop)
}

fn list_clients_with_env(env: &ClientEnv) -> Vec<McpClientInfo> {
    quick_connect_clients(cfg!(target_os = "linux"))
        .map(|id| inspect_client(id, env))
        .collect()
}

fn install_client_with_env(id: McpClientId, env: &ClientEnv) -> Result<McpClientInfo, AppError> {
    let _guard = CONFIG_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = client_config_path(id, env);
    match id {
        McpClientId::Codex => install_codex_client(&path, &env.executable)?,
        _ => install_json_client(id, &path, &env.executable)?,
    }
    Ok(inspect_client(id, env))
}

fn uninstall_client_with_env(id: McpClientId, env: &ClientEnv) -> Result<McpClientInfo, AppError> {
    let _guard = CONFIG_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = client_config_path(id, env);
    match id {
        McpClientId::Codex => uninstall_codex_client(&path)?,
        _ => uninstall_json_client(&path)?,
    }
    Ok(inspect_client(id, env))
}

#[tauri::command]
pub fn mcp_clients_status() -> Result<Vec<McpClientInfo>, AppError> {
    let env = ClientEnv::from_system()?;
    Ok(list_clients_with_env(&env))
}

#[tauri::command]
pub fn mcp_client_install(client_id: McpClientId) -> Result<McpClientInfo, AppError> {
    let env = ClientEnv::from_system()?;
    install_client_with_env(client_id, &env)
}

#[tauri::command]
pub fn mcp_client_uninstall(client_id: McpClientId) -> Result<McpClientInfo, AppError> {
    let env = ClientEnv::from_system()?;
    uninstall_client_with_env(client_id, &env)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_quick_connect_omits_only_claude_desktop() {
        use McpClientId::*;
        assert_eq!(
            quick_connect_clients(true).collect::<Vec<_>>(),
            [Antigravity, ClaudeCode, Codex, Cursor]
        );
        assert_eq!(quick_connect_clients(false).collect::<Vec<_>>(), ALL_CLIENTS);
    }

    fn temp_env(tag: &str, executable: &str) -> (PathBuf, ClientEnv) {
        let mut bytes = [0u8; 8];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let home = std::env::temp_dir().join(format!("rocket-studio-mcp-clients-{tag}-{hex}"));
        fs::create_dir_all(&home).unwrap();
        let env = ClientEnv {
            home: home.clone(),
            app_data: Some(home.join("AppData")),
            xdg_config: Some(home.join(".config")),
            executable: executable.to_string(),
            check_system_apps: false,
        };
        (home, env)
    }

    #[test]
    fn antigravity_install_handles_empty_existing_file_and_uninstall() {
        let (home, env) = temp_env(
            "antigravity",
            "/Applications/Rocket Studio.app/Contents/MacOS/rocket-studio",
        );
        let cfg = client_config_path(McpClientId::Antigravity, &env);
        fs::create_dir_all(cfg.parent().unwrap()).unwrap();
        // Mimic real Antigravity setup where ~/.gemini/config/mcp_config.json starts as 0 bytes.
        fs::write(&cfg, "").unwrap();

        let before = inspect_client(McpClientId::Antigravity, &env);
        assert!(before.detected);
        assert_eq!(before.state, McpClientInstallState::NotInstalled);

        let installed = install_client_with_env(McpClientId::Antigravity, &env).unwrap();
        assert_eq!(installed.state, McpClientInstallState::Installed);
        assert_eq!(
            installed.configured_command.as_deref(),
            Some("/Applications/Rocket Studio.app/Contents/MacOS/rocket-studio")
        );

        let parsed: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(
            parsed["mcpServers"]["rocket-studio"]["command"],
            "/Applications/Rocket Studio.app/Contents/MacOS/rocket-studio"
        );
        assert_eq!(
            parsed["mcpServers"]["rocket-studio"]["args"],
            serde_json::json!(["mcp"])
        );

        // Moving executable path triggers OutdatedPath and reinstall fixes it.
        let mut moved_env = env.clone();
        moved_env.executable = "/Users/dev/Rocket Studio.app/Contents/MacOS/rocket-studio".into();
        let outdated = inspect_client(McpClientId::Antigravity, &moved_env);
        assert_eq!(outdated.state, McpClientInstallState::OutdatedPath);

        let updated = install_client_with_env(McpClientId::Antigravity, &moved_env).unwrap();
        assert_eq!(updated.state, McpClientInstallState::Installed);

        let removed = uninstall_client_with_env(McpClientId::Antigravity, &moved_env).unwrap();
        assert_eq!(removed.state, McpClientInstallState::NotInstalled);

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn claude_code_preserves_existing_keys_and_permissions() {
        let (home, env) = temp_env(
            "claude-code",
            "/Applications/Rocket Studio.app/Contents/MacOS/rocket-studio",
        );
        let cfg = client_config_path(McpClientId::ClaudeCode, &env);
        fs::write(
            &cfg,
            r#"{
  "numStartups": 42,
  "mcpServers": {
    "other-server": {
      "command": "npx",
      "args": ["-y", "other"]
    }
  },
  "projects": {}
}
"#,
        )
        .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&cfg, fs::Permissions::from_mode(0o600)).unwrap();
        }

        let installed = install_client_with_env(McpClientId::ClaudeCode, &env).unwrap();
        assert_eq!(installed.state, McpClientInstallState::Installed);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&cfg).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "must preserve 0600 permissions on ~/.claude.json");
        }

        let parsed: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(parsed["numStartups"], 42);
        assert_eq!(parsed["mcpServers"]["other-server"]["command"], "npx");
        assert_eq!(parsed["mcpServers"]["rocket-studio"]["type"], "stdio");
        assert_eq!(
            parsed["mcpServers"]["rocket-studio"]["command"],
            "/Applications/Rocket Studio.app/Contents/MacOS/rocket-studio"
        );
        assert_eq!(
            parsed["mcpServers"]["rocket-studio"]["args"],
            serde_json::json!(["mcp"])
        );

        let removed = uninstall_client_with_env(McpClientId::ClaudeCode, &env).unwrap();
        assert_eq!(removed.state, McpClientInstallState::NotInstalled);
        let after_remove: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(after_remove["numStartups"], 42);
        assert_eq!(after_remove["mcpServers"]["other-server"]["command"], "npx");
        assert!(after_remove["mcpServers"].get("rocket-studio").is_none());

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn codex_toml_preserves_comments_other_servers_and_arrays() {
        let (home, env) = temp_env(
            "codex",
            "/Applications/Rocket Studio.app/Contents/MacOS/rocket-studio",
        );
        let cfg = client_config_path(McpClientId::Codex, &env);
        fs::create_dir_all(cfg.parent().unwrap()).unwrap();
        fs::write(
            &cfg,
            r#"# User comment must survive
model = "gpt-5"

[plugins."build-web-apps@openai-curated"]
enabled = true

[mcp_servers]

[mcp_servers.computer-use]
command = "cu"
args = ["--stdio"]

[mcp_servers.node_repl]
command = "node"

[mcp_servers.node_repl.env]
NODE_ENV = "test"

[[skills.config]]
name = "demo"
"#,
        )
        .unwrap();

        let installed = install_client_with_env(McpClientId::Codex, &env).unwrap();
        assert_eq!(installed.state, McpClientInstallState::Installed);

        let text = fs::read_to_string(&cfg).unwrap();
        assert!(text.contains("# User comment must survive"));
        assert!(text.contains("[plugins.\"build-web-apps@openai-curated\"]"));
        assert!(text.contains("[[skills.config]]"));
        let doc: toml_edit::DocumentMut = text.parse().unwrap();
        assert_eq!(
            doc["mcp_servers"]["computer-use"]["command"].as_str(),
            Some("cu")
        );
        assert_eq!(
            doc["mcp_servers"]["node_repl"]["env"]["NODE_ENV"].as_str(),
            Some("test")
        );
        assert_eq!(
            doc["mcp_servers"]["rocket-studio"]["command"].as_str(),
            Some("/Applications/Rocket Studio.app/Contents/MacOS/rocket-studio")
        );
        assert_eq!(
            doc["mcp_servers"]["rocket-studio"]["args"]
                .as_array()
                .unwrap()
                .get(0)
                .unwrap()
                .as_str(),
            Some("mcp")
        );

        let removed = uninstall_client_with_env(McpClientId::Codex, &env).unwrap();
        assert_eq!(removed.state, McpClientInstallState::NotInstalled);
        let after = fs::read_to_string(&cfg).unwrap();
        assert!(after.contains("# User comment must survive"));
        assert!(after.contains("[mcp_servers.computer-use]"));
        assert!(!after.contains("rocket-studio"));

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn refuses_to_overwrite_invalid_json_or_toml() {
        let (home, env) = temp_env("invalid", "/bin/rocket-studio");
        let agy_cfg = client_config_path(McpClientId::Antigravity, &env);
        fs::create_dir_all(agy_cfg.parent().unwrap()).unwrap();
        fs::write(&agy_cfg, "{ broken json").unwrap();

        let status = inspect_client(McpClientId::Antigravity, &env);
        assert_eq!(status.state, McpClientInstallState::ConfigError);
        assert!(install_client_with_env(McpClientId::Antigravity, &env).is_err());
        assert_eq!(fs::read_to_string(&agy_cfg).unwrap(), "{ broken json");

        let codex_cfg = client_config_path(McpClientId::Codex, &env);
        fs::create_dir_all(codex_cfg.parent().unwrap()).unwrap();
        fs::write(&codex_cfg, "[mcp_servers\nbroken = ").unwrap();

        let codex_status = inspect_client(McpClientId::Codex, &env);
        assert_eq!(codex_status.state, McpClientInstallState::ConfigError);
        assert!(install_client_with_env(McpClientId::Codex, &env).is_err());
        assert_eq!(
            fs::read_to_string(&codex_cfg).unwrap(),
            "[mcp_servers\nbroken = "
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn detects_custom_http_config_without_false_positive() {
        let (home, env) = temp_env("custom", "/bin/rocket-studio");
        let agy_cfg = client_config_path(McpClientId::Antigravity, &env);
        fs::create_dir_all(agy_cfg.parent().unwrap()).unwrap();
        fs::write(
            &agy_cfg,
            r#"{"mcpServers":{"rocket-studio":{"url":"http://127.0.0.1:47830/mcp"}}}"#,
        )
        .unwrap();

        let status = inspect_client(McpClientId::Antigravity, &env);
        assert_eq!(status.state, McpClientInstallState::CustomConfig);
        assert_eq!(
            status.configured_command.as_deref(),
            Some("http://127.0.0.1:47830/mcp")
        );

        let _ = fs::remove_dir_all(&home);
    }
}
