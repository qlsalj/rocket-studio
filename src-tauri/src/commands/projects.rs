use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use rand::RngCore;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::error::AppError;

const PROJECT_EXT: &str = ".rsproj.json";
const MAX_IMPORT_BYTES: u64 = 20 * 1024 * 1024;
const MAX_ALLOWED_SAVE_PATHS: usize = 32;
const MAX_ALLOWED_IMPORT_PATHS: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub id: String,
    pub name: String,
    pub updated_at: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedFile {
    pub path: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentDownloadFile {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    pub modified_at_ms: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectHeader {
    schema_version: u32,
    id: String,
    name: String,
    updated_at: String,
}

/// Managed state tracking paths recently chosen via the native save dialog.
/// `write_text_file` refuses any path not present here.
#[derive(Default)]
pub struct AllowedSavePaths {
    paths: Mutex<Vec<PathBuf>>,
}

impl AllowedSavePaths {
    pub fn allow(&self, path: PathBuf) {
        let normalized = normalize_path(&path);
        if let Ok(mut guard) = self.paths.lock() {
            guard.retain(|p| p != &normalized);
            guard.push(normalized);
            if guard.len() > MAX_ALLOWED_SAVE_PATHS {
                let overflow = guard.len() - MAX_ALLOWED_SAVE_PATHS;
                guard.drain(0..overflow);
            }
        }
    }

    pub fn consume_if_allowed(&self, path: &Path) -> bool {
        let normalized = normalize_path(path);
        if let Ok(mut guard) = self.paths.lock() {
            if let Some(pos) = guard.iter().position(|p| p == &normalized) {
                guard.remove(pos);
                return true;
            }
        }
        false
    }
}

/// Managed state tracking candidate config paths surfaced by `list_recent_downloads`.
/// `project_import_file` with an explicit `path` refuses any path not present here
/// (paths picked directly via the native open dialog bypass this check).
#[derive(Default)]
pub struct AllowedImportPaths {
    paths: Mutex<Vec<PathBuf>>,
}

impl AllowedImportPaths {
    pub fn replace_all(&self, items: Vec<PathBuf>) {
        let mut normalized = Vec::with_capacity(items.len().min(MAX_ALLOWED_IMPORT_PATHS));
        for path in items.into_iter().take(MAX_ALLOWED_IMPORT_PATHS) {
            let norm = normalize_existing_path(&path);
            if !normalized.contains(&norm) {
                normalized.push(norm);
            }
        }
        if let Ok(mut guard) = self.paths.lock() {
            *guard = normalized;
        }
    }

    pub fn is_allowed(&self, path: &Path) -> bool {
        let normalized = normalize_existing_path(path);
        self.paths
            .lock()
            .map(|guard| guard.iter().any(|p| p == &normalized))
            .unwrap_or(false)
    }
}

fn normalize_path(path: &Path) -> PathBuf {
    if let (Some(parent), Some(file_name)) = (path.parent(), path.file_name()) {
        if let Ok(canon_parent) = fs::canonicalize(parent) {
            return canon_parent.join(file_name);
        }
    }
    path.to_path_buf()
}

fn normalize_existing_path(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| normalize_path(path))
}

fn sanitize_dialog_file_name(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

pub(super) fn read_bounded_utf8_file(path: &Path, max_bytes: u64) -> Result<String, AppError> {
    let file = File::open(path)
        .map_err(|e| AppError::new("IO_ERROR", format!("无法打开文件。{e}")))?;
    let meta = file
        .metadata()
        .map_err(|e| AppError::new("IO_ERROR", format!("无法读取文件信息。{e}")))?;
    if !meta.is_file() {
        return Err(AppError::new(
            "INVALID_PATH",
            "请选择文件，不能选择文件夹或特殊文件。",
        ));
    }
    if meta.len() > max_bytes {
        return Err(AppError::new(
            "FILE_TOO_LARGE",
            format!("文件过大，最多支持 {} 字节。", max_bytes),
        ));
    }
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(64 * 1024));
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| AppError::new("IO_ERROR", format!("读取文件失败。{e}")))?;
    if bytes.len() as u64 > max_bytes {
        return Err(AppError::new(
            "FILE_TOO_LARGE",
            format!("文件过大，最多支持 {} 字节。", max_bytes),
        ));
    }
    String::from_utf8(bytes)
        .map_err(|e| AppError::new("IO_ERROR", format!("请将文件保存为 UTF-8 编码后重新导入。{e}")))
}

fn validate_project_id(id: &str) -> Result<(), AppError> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(AppError::new(
            "INVALID_PROJECT_ID",
            "项目 ID 须为 1 到 128 个字符，只能使用英文字母、数字、短横线和下划线。",
        ));
    }
    Ok(())
}

fn validate_project_value(project: &serde_json::Value) -> Result<ProjectHeader, AppError> {
    let header: ProjectHeader = serde_json::from_value(project.clone()).map_err(|e| {
        AppError::new(
            "INVALID_PROJECT",
            format!("项目文件缺少必要信息，请检查备份是否完整。{e}"),
        )
    })?;
    if header.schema_version != 1 {
        return Err(AppError::new(
            "INVALID_SCHEMA_VERSION",
            format!(
                "项目格式版本为 {}，当前仅支持版本 1。",
                header.schema_version
            ),
        ));
    }
    validate_project_id(&header.id)?;
    Ok(header)
}

fn projects_dir(app: &AppHandle) -> Result<PathBuf, AppError> {
    let data_dir = app.path().app_data_dir().map_err(|e| {
        AppError::new(
            "APP_DATA_DIR_ERROR",
            format!("找不到应用数据目录。{e}"),
        )
    })?;
    let dir = data_dir.join("projects");
    fs::create_dir_all(&dir).map_err(|e| {
        AppError::new(
            "IO_ERROR",
            format!("无法创建项目文件夹。{e}"),
        )
    })?;
    Ok(dir)
}

fn atomic_write_file(target: &Path, bytes: &[u8]) -> Result<(), AppError> {
    let parent = target.parent().ok_or_else(|| {
        AppError::new("INVALID_PATH", "请选择有效的保存位置。")
    })?;
    fs::create_dir_all(parent)
        .map_err(|e| AppError::new("IO_ERROR", format!("无法创建目标文件夹。{e}")))?;

    let mut rand_bytes = [0u8; 8];
    rand::rngs::OsRng.fill_bytes(&mut rand_bytes);
    let suffix: String = rand_bytes.iter().map(|b| format!("{b:02x}")).collect();
    let file_name = target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let tmp_path = parent.join(format!(".{file_name}.{suffix}.tmp"));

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
        return Err(AppError::new("IO_ERROR", format!("无法写入临时文件。{e}")));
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
        return Err(AppError::new("IO_ERROR", format!("无法用新文件替换原文件。{e}")));
    }

    Ok(())
}

pub fn list_projects_in_dir(dir: &Path) -> Result<Vec<ProjectSummary>, AppError> {
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut items = Vec::new();
    let entries = fs::read_dir(dir)
        .map_err(|e| AppError::new("IO_ERROR", format!("无法读取项目列表。{e}")))?;

    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() || ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !name.ends_with(PROJECT_EXT) || name.starts_with('.') {
            continue;
        }
        let Ok(raw) = read_bounded_utf8_file(&path, MAX_IMPORT_BYTES) else {
            continue;
        };
        let Ok(header) = serde_json::from_str::<ProjectHeader>(&raw) else {
            continue;
        };
        if header.schema_version != 1 || validate_project_id(&header.id).is_err() {
            continue;
        }
        if name != format!("{}{PROJECT_EXT}", header.id) {
            continue;
        }
        items.push(ProjectSummary {
            id: header.id,
            name: header.name,
            updated_at: header.updated_at,
            path: path.to_string_lossy().into_owned(),
        });
    }

    items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(items)
}

pub fn load_project_in_dir(dir: &Path, id: &str) -> Result<serde_json::Value, AppError> {
    validate_project_id(id)?;
    let path = dir.join(format!("{id}{PROJECT_EXT}"));
    let sym_meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(AppError::new(
                "PROJECT_NOT_FOUND",
                format!("找不到项目「{}」，请刷新项目列表。", id),
            ));
        }
        Err(e) => {
            return Err(AppError::new(
                "IO_ERROR",
                format!("无法读取项目文件信息。{e}"),
            ));
        }
    };
    if sym_meta.file_type().is_symlink() || !sym_meta.is_file() {
        return Err(AppError::new(
            "INVALID_PATH",
            "请选择有效的项目文件。",
        ));
    }
    let raw = read_bounded_utf8_file(&path, MAX_IMPORT_BYTES)?;
    let value: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|e| AppError::new("INVALID_PROJECT", format!("项目文件格式有误，请尝试从备份恢复。{e}")))?;
    let header = validate_project_value(&value)?;
    if header.id != id {
        return Err(AppError::new(
            "INVALID_PROJECT",
            "文件中的项目 ID 与所选项目不一致，请检查项目文件。",
        ));
    }
    Ok(value)
}

pub fn save_project_in_dir(
    dir: &Path,
    project: &serde_json::Value,
) -> Result<ProjectSummary, AppError> {
    let header = validate_project_value(project)?;
    let path = dir.join(format!("{}{PROJECT_EXT}", header.id));
    let serialized = serde_json::to_vec_pretty(project)
        .map_err(|e| AppError::new("SERIALIZE_ERROR", format!("无法生成项目文件。{e}")))?;
    atomic_write_file(&path, &serialized)?;
    Ok(ProjectSummary {
        id: header.id,
        name: header.name,
        updated_at: header.updated_at,
        path: path.to_string_lossy().into_owned(),
    })
}

pub fn delete_project_in_dir(dir: &Path, id: &str) -> Result<(), AppError> {
    validate_project_id(id)?;
    let path = dir.join(format!("{id}{PROJECT_EXT}"));
    if path.exists() {
        fs::remove_file(&path)
            .map_err(|e| AppError::new("IO_ERROR", format!("无法删除项目。{e}")))?;
    }
    Ok(())
}

pub fn write_text_file_impl(
    allowed: &AllowedSavePaths,
    path: &str,
    text: &str,
) -> Result<(), AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(AppError::new("INVALID_PATH", "请先选择保存位置。"));
    }
    let target = PathBuf::from(trimmed);
    if !allowed.consume_if_allowed(&target) {
        return Err(AppError::new(
            "PATH_NOT_ALLOWED",
            "请在「保存」窗口中重新选择文件位置。",
        ));
    }
    atomic_write_file(&target, text.as_bytes())
}

pub fn import_allowed_file_impl(
    allowed: &AllowedImportPaths,
    path: &str,
) -> Result<ImportedFile, AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(AppError::new("INVALID_PATH", "请选择要导入的文件。"));
    }
    let target = PathBuf::from(trimmed);
    if !allowed.is_allowed(&target) {
        return Err(AppError::new(
            "PATH_NOT_ALLOWED",
            "请从「选择本地文件」或最近下载的配置中重新选择文件。",
        ));
    }
    let sym_meta = fs::symlink_metadata(&target)
        .map_err(|e| AppError::new("IO_ERROR", format!("无法读取文件信息。{e}")))?;
    if sym_meta.file_type().is_symlink() || !sym_meta.is_file() {
        return Err(AppError::new(
            "INVALID_PATH",
            "请导入文件，不能选择文件夹或特殊文件。",
        ));
    }
    let text = read_bounded_utf8_file(&target, MAX_IMPORT_BYTES)?;
    Ok(ImportedFile {
        path: target.to_string_lossy().into_owned(),
        text,
    })
}

fn file_path_to_pathbuf(fp: FilePath) -> Result<PathBuf, AppError> {
    fp.into_path()
        .map_err(|e| AppError::new("INVALID_PATH", format!("无法使用所选路径，请重新选择。{e}")))
}

#[tauri::command]
pub async fn project_list(app: AppHandle) -> Result<Vec<ProjectSummary>, AppError> {
    let dir = projects_dir(&app)?;
    tokio::task::spawn_blocking(move || list_projects_in_dir(&dir))
        .await
        .map_err(|e| AppError::new("TASK_ERROR", format!("无法加载项目列表。{e}")))?
}

#[tauri::command]
pub async fn project_load(app: AppHandle, id: String) -> Result<serde_json::Value, AppError> {
    let dir = projects_dir(&app)?;
    tokio::task::spawn_blocking(move || load_project_in_dir(&dir, &id))
        .await
        .map_err(|e| AppError::new("TASK_ERROR", format!("无法打开项目。{e}")))?
}

#[tauri::command]
pub async fn project_save(
    app: AppHandle,
    project: serde_json::Value,
) -> Result<ProjectSummary, AppError> {
    let dir = projects_dir(&app)?;
    tokio::task::spawn_blocking(move || save_project_in_dir(&dir, &project))
        .await
        .map_err(|e| AppError::new("TASK_ERROR", format!("无法保存项目。{e}")))?
}

#[tauri::command]
pub async fn project_delete(app: AppHandle, id: String) -> Result<(), AppError> {
    let dir = projects_dir(&app)?;
    tokio::task::spawn_blocking(move || delete_project_in_dir(&dir, &id))
        .await
        .map_err(|e| AppError::new("TASK_ERROR", format!("无法删除项目。{e}")))?
}

/// Opens a native save dialog and remembers the returned path in `AllowedSavePaths`
/// so a subsequent `write_text_file` or `project_export` call can write to it.
#[tauri::command]
pub async fn pick_save_path(
    app: AppHandle,
    allowed: State<'_, AllowedSavePaths>,
    default_name: Option<String>,
    filter_name: Option<String>,
    extensions: Option<Vec<String>>,
) -> Result<Option<String>, AppError> {
    let mut builder = app.dialog().file();
    if let Some(name) = default_name.as_deref().filter(|s| !s.trim().is_empty()) {
        let safe = sanitize_dialog_file_name(name, "export");
        builder = builder.set_file_name(&safe);
    }
    if let Some(exts) = extensions.as_ref().filter(|v| !v.is_empty()) {
        let refs: Vec<&str> = exts.iter().map(String::as_str).collect();
        let label = filter_name.as_deref().unwrap_or("File");
        builder = builder.add_filter(label, &refs);
    }

    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.save_file(move |selected| {
        let _ = tx.send(selected);
    });

    let selected = rx
        .await
        .map_err(|_| AppError::new("DIALOG_ERROR", "保存窗口已关闭，请重试。"))?;

    match selected {
        Some(fp) => {
            let pb = file_path_to_pathbuf(fp)?;
            allowed.allow(pb.clone());
            Ok(Some(pb.to_string_lossy().into_owned()))
        }
        None => Ok(None),
    }
}

#[tauri::command]
pub async fn write_text_file(
    allowed: State<'_, AllowedSavePaths>,
    path: String,
    text: String,
) -> Result<(), AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(AppError::new("INVALID_PATH", "请先选择保存位置。"));
    }
    let target = PathBuf::from(trimmed);
    if !allowed.consume_if_allowed(&target) {
        return Err(AppError::new(
            "PATH_NOT_ALLOWED",
            "请在「保存」窗口中重新选择文件位置。",
        ));
    }
    tokio::task::spawn_blocking(move || atomic_write_file(&target, text.as_bytes()))
        .await
        .map_err(|e| AppError::new("TASK_ERROR", format!("无法写入文件。{e}")))?
}

#[tauri::command]
pub async fn project_export(
    app: AppHandle,
    allowed: State<'_, AllowedSavePaths>,
    project: serde_json::Value,
    path: Option<String>,
) -> Result<Option<String>, AppError> {
    let header = validate_project_value(&project)?;
    let serialized = serde_json::to_string_pretty(&project)
        .map_err(|e| AppError::new("SERIALIZE_ERROR", format!("无法生成项目文件。{e}")))?;

    let target_path = match path {
        Some(p) if !p.trim().is_empty() => {
            let target = PathBuf::from(p.trim());
            if !allowed.consume_if_allowed(&target) {
                return Err(AppError::new(
                    "PATH_NOT_ALLOWED",
                    "请在「保存」窗口中重新选择文件位置。",
                ));
            }
            let out_str = target.to_string_lossy().into_owned();
            tokio::task::spawn_blocking(move || atomic_write_file(&target, serialized.as_bytes()))
                .await
                .map_err(|e| AppError::new("TASK_ERROR", format!("无法保存导出文件。{e}")))??;
            out_str
        }
        _ => {
            let safe_base = sanitize_dialog_file_name(&header.name, "project");
            let default_name = format!("{safe_base}{PROJECT_EXT}");
            let (tx, rx) = tokio::sync::oneshot::channel();
            app.dialog()
                .file()
                .set_file_name(&default_name)
                .add_filter("Rocket Studio Project", &["json"])
                .save_file(move |selected| {
                    let _ = tx.send(selected);
                });
            let selected = rx
                .await
                .map_err(|_| AppError::new("DIALOG_ERROR", "导出窗口已关闭，请重试。"))?;
            let Some(fp) = selected else {
                return Ok(None);
            };
            let pb = file_path_to_pathbuf(fp)?;
            let out_str = pb.to_string_lossy().into_owned();
            tokio::task::spawn_blocking(move || atomic_write_file(&pb, serialized.as_bytes()))
                .await
                .map_err(|e| AppError::new("TASK_ERROR", format!("无法保存导出文件。{e}")))??;
            out_str
        }
    };

    Ok(Some(target_path))
}

#[tauri::command]
pub async fn project_import_file(
    app: AppHandle,
    allowed_imports: State<'_, AllowedImportPaths>,
    path: Option<String>,
) -> Result<Option<ImportedFile>, AppError> {
    if let Some(p) = path.filter(|s| !s.trim().is_empty()) {
        let target = PathBuf::from(p.trim());
        if !allowed_imports.is_allowed(&target) {
            return Err(AppError::new(
                "PATH_NOT_ALLOWED",
                "请从「选择本地文件」或最近下载的配置中重新选择文件。",
            ));
        }
        let imported = tokio::task::spawn_blocking(move || -> Result<ImportedFile, AppError> {
            let sym_meta = fs::symlink_metadata(&target)
                .map_err(|e| AppError::new("IO_ERROR", format!("无法读取文件信息。{e}")))?;
            if sym_meta.file_type().is_symlink() || !sym_meta.is_file() {
                return Err(AppError::new(
                    "INVALID_PATH",
                    "请导入文件，不能选择文件夹或特殊文件。",
                ));
            }
            let text = read_bounded_utf8_file(&target, MAX_IMPORT_BYTES)?;
            Ok(ImportedFile {
                path: target.to_string_lossy().into_owned(),
                text,
            })
        })
        .await
        .map_err(|e| AppError::new("TASK_ERROR", format!("导入失败。{e}")))??;
        return Ok(Some(imported));
    }

    let (tx, rx) = tokio::sync::oneshot::channel();
    // No extension filter: configs often arrive without one (a saved
    // subscription URL, `xxx.conf.download`, `config`), and the importer
    // sniffs the format from the content anyway.
    let mut dialog = app.dialog().file();
    // Start where downloaded configs usually land, not in "Recent".
    let downloads = app
        .path()
        .download_dir()
        .ok()
        .or_else(|| app.path().home_dir().ok().map(|h| h.join("Downloads")))
        .filter(|d| d.is_dir());
    if let Some(dir) = downloads {
        dialog = dialog.set_directory(dir);
    }
    dialog.pick_file(move |selected| {
        let _ = tx.send(selected);
    });
    let selected = rx
        .await
        .map_err(|_| AppError::new("DIALOG_ERROR", "文件选择窗口已关闭，请重试。"))?;
    let Some(fp) = selected else {
        return Ok(None);
    };
    let pb = file_path_to_pathbuf(fp)?;

    let pb_clone = pb.clone();
    let text = tokio::task::spawn_blocking(move || read_bounded_utf8_file(&pb_clone, MAX_IMPORT_BYTES))
        .await
        .map_err(|e| AppError::new("TASK_ERROR", format!("导入失败。{e}")))??;

    Ok(Some(ImportedFile {
        path: pb.to_string_lossy().into_owned(),
        text,
    }))
}

fn is_candidate_config_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower.starts_with('.') {
        return false;
    }
    lower.ends_with(".conf")
        || lower.ends_with(".yaml")
        || lower.ends_with(".yml")
        || lower.ends_with(PROJECT_EXT)
}

pub(crate) fn list_recent_downloads_in_dir(dir: &Path, limit: usize) -> Vec<RecentDownloadFile> {
    let Ok(canon_dir) = fs::canonicalize(dir) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(&canon_dir) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() || ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_candidate_config_file(name) {
            continue;
        }
        let Ok(canon_path) = fs::canonicalize(&path) else {
            continue;
        };
        if !canon_path.starts_with(&canon_dir) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_IMPORT_BYTES {
            continue;
        }
        let modified_at_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        items.push(RecentDownloadFile {
            name: name.to_string(),
            path: canon_path.to_string_lossy().into_owned(),
            size_bytes: meta.len(),
            modified_at_ms,
        });
    }
    items.sort_by(|a, b| {
        b.modified_at_ms
            .cmp(&a.modified_at_ms)
            .then_with(|| a.name.cmp(&b.name))
    });
    items.truncate(limit);
    items
}

/// Returns recent config files (.conf, .yaml, .yml, .rsproj.json) from the
/// user's Downloads folder sorted by modification time descending.
/// Only reads directory metadata (never file contents) and gracefully returns
/// an empty list if Downloads cannot be read.
#[tauri::command]
pub async fn list_recent_downloads(
    app: AppHandle,
    allowed_imports: State<'_, AllowedImportPaths>,
    limit: Option<usize>,
) -> Result<Vec<RecentDownloadFile>, AppError> {
    let max_items = limit.unwrap_or(8).clamp(1, 20);
    let downloads = app
        .path()
        .download_dir()
        .ok()
        .or_else(|| app.path().home_dir().ok().map(|h| h.join("Downloads")));
    let Some(dir) = downloads else {
        allowed_imports.replace_all(Vec::new());
        return Ok(Vec::new());
    };
    let items = tokio::task::spawn_blocking(move || list_recent_downloads_in_dir(&dir, max_items))
        .await
        .map_err(|e| AppError::new("TASK_ERROR", format!("无法读取“下载”文件夹。{e}")))?;
    allowed_imports.replace_all(items.iter().map(|i| PathBuf::from(&i.path)).collect());
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_test_dir(tag: &str) -> PathBuf {
        let mut r = [0u8; 8];
        rand::rngs::OsRng.fill_bytes(&mut r);
        let hex: String = r.iter().map(|b| format!("{b:02x}")).collect();
        let dir = std::env::temp_dir().join(format!("rocket-studio-test-{tag}-{hex}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn project_save_load_list_delete_and_schema_validation() {
        let dir = temp_test_dir("projects");
        let valid = json!({
            "schemaVersion": 1,
            "id": "proj-alpha",
            "name": "Alpha",
            "updatedAt": "2026-12-17T00:00:00Z"
        });

        let summary = save_project_in_dir(&dir, &valid).unwrap();
        assert_eq!(summary.id, "proj-alpha");
        assert_eq!(summary.name, "Alpha");

        let list = list_projects_in_dir(&dir).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "proj-alpha");

        let loaded = load_project_in_dir(&dir, "proj-alpha").unwrap();
        assert_eq!(loaded["name"], "Alpha");

        // Reject wrong schemaVersion
        let bad_schema = json!({
            "schemaVersion": 2,
            "id": "proj-beta",
            "name": "Beta",
            "updatedAt": "2026-12-17T00:00:00Z"
        });
        assert_eq!(
            save_project_in_dir(&dir, &bad_schema).unwrap_err().code,
            "INVALID_SCHEMA_VERSION"
        );

        // Reject path traversal IDs
        assert_eq!(
            load_project_in_dir(&dir, "../escape").unwrap_err().code,
            "INVALID_PROJECT_ID"
        );

        delete_project_in_dir(&dir, "proj-alpha").unwrap();
        assert!(list_projects_in_dir(&dir).unwrap().is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_text_file_enforces_allowed_save_paths() {
        let dir = temp_test_dir("write");
        let target = dir.join("out.conf");
        let allowed = AllowedSavePaths::default();

        // Unregistered path must be rejected
        let err = write_text_file_impl(&allowed, target.to_str().unwrap(), "secret").unwrap_err();
        assert_eq!(err.code, "PATH_NOT_ALLOWED");
        assert!(!target.exists());

        // Allowed path succeeds once, then is consumed
        allowed.allow(target.clone());
        write_text_file_impl(&allowed, target.to_str().unwrap(), "[General]\nipv6 = false\n")
            .unwrap();
        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            "[General]\nipv6 = false\n"
        );

        let err2 =
            write_text_file_impl(&allowed, target.to_str().unwrap(), "overwrite").unwrap_err();
        assert_eq!(err2.code, "PATH_NOT_ALLOWED");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_recent_downloads_filters_and_sorts_configs() {
        let dir = temp_test_dir("downloads");
        fs::write(dir.join("ignore.pdf"), "pdf").unwrap();
        fs::write(dir.join(".hidden.conf"), "[General]").unwrap();
        fs::write(dir.join("empty.conf"), "").unwrap();
        fs::write(dir.join("first.conf"), "[General]\nipv6 = false\n").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(dir.join("second.yaml"), "proxies: []\n").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(dir.join("backup.rsproj.json"), "{}").unwrap();

        let items = list_recent_downloads_in_dir(&dir, 8);
        let names: Vec<&str> = items.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, vec!["backup.rsproj.json", "second.yaml", "first.conf"]);

        let limited = list_recent_downloads_in_dir(&dir, 2);
        assert_eq!(limited.len(), 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_allowed_file_rejects_arbitrary_paths_and_skips_symlinks() {
        let dir = temp_test_dir("imports");
        let dl_file = dir.join("recent.conf");
        let secret_file = dir.join("secret.txt");
        fs::write(&dl_file, "[General]\nipv6 = false\n").unwrap();
        fs::write(&secret_file, "PRIVATE_KEY").unwrap();

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&secret_file, dir.join("link.conf")).unwrap();
        }

        let items = list_recent_downloads_in_dir(&dir, 8);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].name, "recent.conf");

        let allowed = AllowedImportPaths::default();
        allowed.replace_all(items.iter().map(|i| PathBuf::from(&i.path)).collect());

        // Allowed recent download succeeds
        let imported = import_allowed_file_impl(&allowed, &items[0].path).unwrap();
        assert!(imported.text.contains("ipv6 = false"));

        // Arbitrary unallowlisted path is rejected
        let err = import_allowed_file_impl(&allowed, secret_file.to_str().unwrap()).unwrap_err();
        assert_eq!(err.code, "PATH_NOT_ALLOWED");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn project_list_and_load_reject_mismatched_id_and_oversized_or_symlink_files() {
        let dir = temp_test_dir("proj-mismatch");
        let mismatched = json!({
            "schemaVersion": 1,
            "id": "different-id",
            "name": "Sneaky",
            "updatedAt": "2026-12-17T00:00:00Z"
        });
        fs::write(
            dir.join("expected-id.rsproj.json"),
            serde_json::to_string(&mismatched).unwrap(),
        )
        .unwrap();

        assert!(list_projects_in_dir(&dir).unwrap().is_empty());
        assert_eq!(
            load_project_in_dir(&dir, "expected-id").unwrap_err().code,
            "INVALID_PROJECT"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
