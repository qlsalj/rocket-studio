#[cfg(any(target_os = "linux", all(test, unix)))]
mod local;

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::error::{redact_urls_in_text, AppError};

const SERVICE_NAME: &str = "rocket-studio";
const VAULT_ACCOUNT: &str = "vault-v1";
const MAX_KEY_SEGMENT_LEN: usize = 256;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
struct SecretVault {
    version: u32,
    projects: HashMap<String, HashMap<String, String>>,
}

impl SecretVault {
    fn empty() -> Self {
        Self {
            version: 1,
            projects: HashMap::new(),
        }
    }

    fn get(&self, project_id: &str, key: &str) -> Option<&String> {
        self.projects.get(project_id).and_then(|m| m.get(key))
    }

    fn set(&mut self, project_id: &str, key: &str, value: String) {
        self.version = 1;
        self.projects
            .entry(project_id.to_string())
            .or_default()
            .insert(key.to_string(), value);
    }

    fn remove(&mut self, project_id: &str, key: &str) -> bool {
        let Some(proj) = self.projects.get_mut(project_id) else {
            return false;
        };
        let removed = proj.remove(key).is_some();
        if proj.is_empty() {
            self.projects.remove(project_id);
        }
        removed
    }
}

/// Abstracts OS keyring access so unit tests can exercise vault migration and caching without
/// touching the host OS keychain.
trait KeyringBackend {
    fn get_password(&self, service: &str, account: &str) -> Result<Option<String>, AppError>;
    fn set_password(&self, service: &str, account: &str, value: &str) -> Result<(), AppError>;
    fn delete_credential(&self, service: &str, account: &str) -> Result<(), AppError>;
}

struct SystemKeyring;

impl KeyringBackend for SystemKeyring {
    fn get_password(&self, service: &str, account: &str) -> Result<Option<String>, AppError> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| format_keyring_error("无法访问系统钥匙串", &e))?;
        match entry.get_password() {
            Ok(val) => Ok(Some(val)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format_keyring_error(
                "无法从系统钥匙串读取凭据",
                &e,
            )),
        }
    }

    fn set_password(&self, service: &str, account: &str, value: &str) -> Result<(), AppError> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| format_keyring_error("无法访问系统钥匙串", &e))?;
        entry
            .set_password(value)
            .map_err(|e| format_keyring_error("无法将凭据保存到系统钥匙串", &e))
    }

    fn delete_credential(&self, service: &str, account: &str) -> Result<(), AppError> {
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| format_keyring_error("无法访问系统钥匙串", &e))?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format_keyring_error(
                "无法从系统钥匙串删除凭据",
                &e,
            )),
        }
    }
}

/// Process-lifetime mutex & in-memory cache of the consolidated `vault-v1` keychain item.
/// Storing all secrets inside one keychain entry means macOS only ever checks one ACL item
/// (instead of prompting once per subscription URL on every open).
fn vault_state() -> &'static Mutex<Option<SecretVault>> {
    static STATE: OnceLock<Mutex<Option<SecretVault>>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(None))
}

fn load_or_init_vault<B: KeyringBackend>(
    backend: &B,
    cache: &mut Option<SecretVault>,
) -> Result<(), AppError> {
    if cache.is_some() {
        return Ok(());
    }
    let vault = match backend.get_password(SERVICE_NAME, VAULT_ACCOUNT)? {
        Some(raw) if !raw.trim().is_empty() => serde_json::from_str::<SecretVault>(&raw)
            .map_err(|_| {
                AppError::new(
                    "KEYRING_ERROR",
                    "无法解析钥匙串中保存的凭据",
                )
            })?,
        _ => SecretVault::empty(),
    };
    *cache = Some(vault);
    Ok(())
}

fn persist_vault<B: KeyringBackend>(backend: &B, vault: &SecretVault) -> Result<(), AppError> {
    let serialized = serde_json::to_string(vault)
        .map_err(|_| AppError::new("KEYRING_ERROR", "无法生成待保存的凭据"))?;
    backend.set_password(SERVICE_NAME, VAULT_ACCOUNT, &serialized)
}

fn vault_set<B: KeyringBackend>(
    backend: &B,
    cache: &mut Option<SecretVault>,
    project_id: &str,
    key: &str,
    value: String,
) -> Result<(), AppError> {
    vault_set_many(backend, cache, project_id, &[(key, value)])
}

fn vault_get_many<B: KeyringBackend>(
    backend: &B,
    cache: &mut Option<SecretVault>,
    project_id: &str,
    keys: &[String],
) -> Result<HashMap<String, String>, AppError> {
    let pid = project_id.trim();
    let mut validated = Vec::with_capacity(keys.len());
    for key in keys {
        let legacy_account = build_account_name(pid, key)?;
        validated.push((key.clone(), key.trim().to_string(), legacy_account));
    }

    load_or_init_vault(backend, cache)?;
    let mut next = cache.clone().unwrap_or_else(SecretVault::empty);
    let mut out = HashMap::new();
    let mut migrated_accounts = Vec::new();

    for (orig_key, trimmed_key, legacy_account) in validated {
        if let Some(val) = next.get(pid, &trimmed_key) {
            out.insert(orig_key, val.clone());
            continue;
        }
        // Transparent one-time migration from legacy per-key keychain items (`{projectId}/{key}`).
        if let Some(legacy_val) = backend.get_password(SERVICE_NAME, &legacy_account)? {
            next.set(pid, &trimmed_key, legacy_val.clone());
            out.insert(orig_key, legacy_val);
            migrated_accounts.push(legacy_account);
        }
    }

    if !migrated_accounts.is_empty() {
        persist_vault(backend, &next)?;
        *cache = Some(next);
        for legacy_account in migrated_accounts {
            let _ = backend.delete_credential(SERVICE_NAME, &legacy_account);
        }
    }

    Ok(out)
}

fn vault_set_many<B: KeyringBackend>(
    backend: &B,
    cache: &mut Option<SecretVault>,
    project_id: &str,
    entries: &[(&str, String)],
) -> Result<(), AppError> {
    if entries.is_empty() {
        return Ok(());
    }
    let pid = project_id.trim();
    let mut validated = Vec::with_capacity(entries.len());
    for (key, value) in entries {
        let legacy_account = build_account_name(pid, key)?;
        validated.push((key.trim().to_string(), value.clone(), legacy_account));
    }

    load_or_init_vault(backend, cache)?;
    let mut next = cache.clone().unwrap_or_else(SecretVault::empty);
    for (trimmed_key, value, _) in &validated {
        next.set(pid, trimmed_key, value.clone());
    }
    persist_vault(backend, &next)?;
    *cache = Some(next);
    for (_, _, legacy_account) in validated {
        let _ = backend.delete_credential(SERVICE_NAME, &legacy_account);
    }
    Ok(())
}

fn vault_delete_many<B: KeyringBackend>(
    backend: &B,
    cache: &mut Option<SecretVault>,
    project_id: &str,
    keys: &[&str],
) -> Result<(), AppError> {
    if keys.is_empty() {
        return Ok(());
    }
    let pid = project_id.trim();
    let mut validated = Vec::with_capacity(keys.len());
    for key in keys {
        let legacy_account = build_account_name(pid, key)?;
        validated.push((key.trim().to_string(), legacy_account));
    }

    load_or_init_vault(backend, cache)?;
    let mut next = cache.clone().unwrap_or_else(SecretVault::empty);
    let mut changed = false;
    for (trimmed_key, _) in &validated {
        if next.remove(pid, trimmed_key) {
            changed = true;
        }
    }
    if changed {
        persist_vault(backend, &next)?;
        *cache = Some(next);
    }
    for (_, legacy_account) in validated {
        let _ = backend.delete_credential(SERVICE_NAME, &legacy_account);
    }
    Ok(())
}

fn vault_delete<B: KeyringBackend>(
    backend: &B,
    cache: &mut Option<SecretVault>,
    project_id: &str,
    key: &str,
) -> Result<(), AppError> {
    vault_delete_many(backend, cache, project_id, &[key])
}

fn build_account_name(project_id: &str, key: &str) -> Result<String, AppError> {
    let pid = project_id.trim();
    let k = key.trim();
    if pid.is_empty() || k.is_empty() {
        return Err(AppError::new(
            "INVALID_SECRET_KEY",
            "缺少项目 ID 或钥匙串条目名称，请重新打开项目。",
        ));
    }
    if pid.len() > MAX_KEY_SEGMENT_LEN || k.len() > MAX_KEY_SEGMENT_LEN {
        return Err(AppError::new(
            "INVALID_SECRET_KEY",
            "项目 ID 或钥匙串条目名称过长。",
        ));
    }
    if pid.contains('/')
        || k.contains('/')
        || pid.chars().any(char::is_control)
        || k.chars().any(char::is_control)
    {
        return Err(AppError::new(
            "INVALID_SECRET_KEY",
            "项目 ID 或钥匙串条目名称中含有无效字符。",
        ));
    }
    Ok(format!("{pid}/{k}"))
}

fn format_keyring_error(action: &str, err: &keyring::Error) -> AppError {
    let detail = match err {
        keyring::Error::NoEntry => "no matching entry".to_string(),
        keyring::Error::BadEncoding(_) => "stored value is not valid UTF-8".to_string(),
        keyring::Error::TooLong(attr, limit) => {
            format!("attribute '{attr}' exceeds platform limit of {limit}")
        }
        keyring::Error::Invalid(attr, _) => format!("attribute '{attr}' is invalid"),
        keyring::Error::Ambiguous(items) => {
            format!("matched {} ambiguous keyring entries", items.len())
        }
        keyring::Error::NoStorageAccess(inner) => {
            redact_urls_in_text(&format!("secure storage unavailable: {inner}"))
        }
        keyring::Error::PlatformFailure(inner) => {
            redact_urls_in_text(&format!("platform keyring error: {inner}"))
        }
        _ => "unexpected keyring error".to_string(),
    };
    AppError::new("KEYRING_ERROR", format!("{action}: {detail}"))
}

/// Crate-internal access to the vault for other commands (e.g. Cloudflare publishing), which keep
/// their credentials in the same single keychain item. Blocking: call from `spawn_blocking`.
pub(crate) fn vault_read(project_id: &str, keys: &[&str]) -> Result<HashMap<String, String>, AppError> {
    let keys: Vec<String> = keys.iter().map(|k| k.to_string()).collect();
    let mut cache = vault_state().lock().unwrap_or_else(|e| e.into_inner());
    vault_get_many(&SystemKeyring, &mut cache, project_id, &keys).map_err(user_error)
}

pub(crate) fn vault_write(project_id: &str, entries: &[(&str, String)]) -> Result<(), AppError> {
    let mut cache = vault_state().lock().unwrap_or_else(|e| e.into_inner());
    vault_set_many(&SystemKeyring, &mut cache, project_id, entries).map_err(user_error)
}

pub(crate) fn vault_remove(project_id: &str, keys: &[&str]) -> Result<(), AppError> {
    let mut cache = vault_state().lock().unwrap_or_else(|e| e.into_inner());
    vault_delete_many(&SystemKeyring, &mut cache, project_id, keys).map_err(user_error)
}

#[derive(Serialize, Clone)]
pub struct CredentialStorage {
    mode: &'static str,
    path: Option<std::path::PathBuf>,
    detail: Option<String>,
}

impl CredentialStorage {
    fn system() -> Self {
        Self {
            mode: "system",
            path: None,
            detail: None,
        }
    }
}

// Keep diagnostics out of ordinary errors, toasts, MCP responses and project files.
// This contains neither the machine ID nor any credential data.
fn storage_state() -> &'static Mutex<CredentialStorage> {
    static STATE: OnceLock<Mutex<CredentialStorage>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(CredentialStorage::system()))
}

#[tauri::command]
pub fn secret_storage_status() -> CredentialStorage {
    storage_state()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

// Cloudflare administration tokens must stay in the system keyring even when
// subscription links use the Linux fallback.
fn user_error(err: AppError) -> AppError {
    if err.code == "KEYRING_ERROR" {
        AppError::new(
            "KEYRING_ERROR",
            "系统钥匙串不可用，请启动并解锁钥匙串后重试。",
        )
    } else {
        err
    }
}

async fn access_secrets(
    app: tauri::AppHandle,
    project_id: String,
    keys: Vec<String>,
    edit: Option<(String, Option<String>)>,
) -> Result<HashMap<String, String>, AppError> {
    for key in keys.iter().chain(edit.iter().map(|(key, _)| key)) {
        build_account_name(&project_id, key)?;
    }
    tokio::task::spawn_blocking(move || {
        let mut cache = vault_state().lock().unwrap_or_else(|e| e.into_inner());
        let pid = project_id.trim();
        #[cfg(target_os = "linux")]
        let result = local::Journal::new(&app)
            .and_then(|journal| journal.access(&SystemKeyring, &mut cache, pid, &keys, edit));
        #[cfg(not(target_os = "linux"))]
        let result = {
            let _ = app;
            match edit {
                Some((key, Some(value))) => {
                    vault_set(&SystemKeyring, &mut cache, pid, &key, value).map(|_| HashMap::new())
                }
                Some((key, None)) => {
                    vault_delete(&SystemKeyring, &mut cache, pid, &key).map(|_| HashMap::new())
                }
                None => vault_get_many(&SystemKeyring, &mut cache, pid, &keys),
            }
            .map(|v| (v, CredentialStorage::system()))
        };
        let mut status = storage_state().lock().unwrap_or_else(|e| e.into_inner());
        match result {
            Ok((values, storage)) => {
                *status = storage;
                Ok(values)
            }
            Err(err) => {
                *status = CredentialStorage {
                    mode: "unavailable",
                    path: None,
                    detail: Some(err.message.clone()),
                };
                Err(user_error(err))
            }
        }
    })
    .await
    .map_err(|_| AppError::new("TASK_ERROR", "无法访问凭据，请重试。"))?
}

#[tauri::command]
pub async fn secret_set(
    app: tauri::AppHandle,
    project_id: String,
    key: String,
    value: String,
) -> Result<(), AppError> {
    access_secrets(app, project_id, vec![], Some((key, Some(value))))
        .await
        .map(|_| ())
}

#[tauri::command]
pub async fn secret_get(
    app: tauri::AppHandle,
    project_id: String,
    key: String,
) -> Result<Option<String>, AppError> {
    let mut map = access_secrets(app, project_id, vec![key.clone()], None).await?;
    Ok(map.remove(&key))
}

#[tauri::command]
pub async fn secret_delete(
    app: tauri::AppHandle,
    project_id: String,
    key: String,
) -> Result<(), AppError> {
    access_secrets(app, project_id, vec![], Some((key, None)))
        .await
        .map(|_| ())
}

#[tauri::command]
pub async fn secret_get_many(
    app: tauri::AppHandle,
    project_id: String,
    keys: Vec<String>,
) -> Result<HashMap<String, String>, AppError> {
    access_secrets(app, project_id, keys, None).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct MemoryKeyring {
        entries: RefCell<HashMap<(String, String), String>>,
        reads: RefCell<usize>,
        writes: RefCell<usize>,
    }

    impl MemoryKeyring {
        fn new() -> Self {
            Self {
                entries: RefCell::new(HashMap::new()),
                reads: RefCell::new(0),
                writes: RefCell::new(0),
            }
        }
    }

    impl KeyringBackend for MemoryKeyring {
        fn get_password(&self, service: &str, account: &str) -> Result<Option<String>, AppError> {
            *self.reads.borrow_mut() += 1;
            Ok(self
                .entries
                .borrow()
                .get(&(service.to_string(), account.to_string()))
                .cloned())
        }

        fn set_password(&self, service: &str, account: &str, value: &str) -> Result<(), AppError> {
            *self.writes.borrow_mut() += 1;
            self.entries
                .borrow_mut()
                .insert((service.to_string(), account.to_string()), value.to_string());
            Ok(())
        }

        fn delete_credential(&self, service: &str, account: &str) -> Result<(), AppError> {
            self.entries
                .borrow_mut()
                .remove(&(service.to_string(), account.to_string()));
            Ok(())
        }
    }

    #[test]
    fn account_name_formats_and_validates() {
        assert_eq!(
            build_account_name("proj-1", "sec-vps").unwrap(),
            "proj-1/sec-vps"
        );
        assert!(build_account_name("", "sec-vps").is_err());
        assert!(build_account_name("proj-1", "").is_err());
        assert!(build_account_name("bad/id", "sec-vps").is_err());
        assert!(build_account_name("proj-1", "bad/key").is_err());
        assert!(build_account_name("proj-1", "bad\nkey").is_err());
        assert!(build_account_name("proj-1", &"a".repeat(300)).is_err());
    }

    #[test]
    fn keyring_error_redacts_urls_and_bad_encoding_bytes() {
        let bad = format_keyring_error("read", &keyring::Error::BadEncoding(b"SECRET_RAW".to_vec()));
        assert!(!bad.message.contains("SECRET_RAW"));
        let platform = format_keyring_error(
            "read",
            &keyring::Error::PlatformFailure("failed https://sub.example.com?token=XYZ".into()),
        );
        assert!(!platform.message.contains("XYZ"));
        assert!(platform.message.contains("?…"));
    }

    #[test]
    fn vault_migrates_legacy_entries_into_single_item_and_caches_subsequent_reads() {
        let backend = MemoryKeyring::new();
        backend
            .set_password(SERVICE_NAME, "proj-1/sec-a", "https://a.example/sub")
            .unwrap();
        backend
            .set_password(SERVICE_NAME, "proj-1/sec-b", "https://b.example/sub")
            .unwrap();

        let mut cache: Option<SecretVault> = None;
        let got = vault_get_many(
            &backend,
            &mut cache,
            "proj-1",
            &["sec-a".to_string(), "sec-b".to_string()],
        )
        .unwrap();
        assert_eq!(got.get("sec-a").map(String::as_str), Some("https://a.example/sub"));
        assert_eq!(got.get("sec-b").map(String::as_str), Some("https://b.example/sub"));

        // Legacy per-key entries were deleted and consolidated into the single `vault-v1` entry.
        assert_eq!(backend.entries.borrow().len(), 1);
        assert!(backend
            .entries
            .borrow()
            .contains_key(&(SERVICE_NAME.to_string(), VAULT_ACCOUNT.to_string())));

        // Subsequent reads hit memory cache with zero additional keyring reads.
        let reads_before = *backend.reads.borrow();
        let got2 = vault_get_many(
            &backend,
            &mut cache,
            "proj-1",
            &["sec-a".to_string(), "sec-b".to_string()],
        )
        .unwrap();
        assert_eq!(got2, got);
        assert_eq!(*backend.reads.borrow(), reads_before);

        // Fresh process reload reads ONLY the single `vault-v1` entry (1 read total for N keys).
        let mut fresh_cache: Option<SecretVault> = None;
        let reads_before_reload = *backend.reads.borrow();
        let got3 = vault_get_many(
            &backend,
            &mut fresh_cache,
            "proj-1",
            &["sec-a".to_string(), "sec-b".to_string()],
        )
        .unwrap();
        assert_eq!(got3, got);
        assert_eq!(*backend.reads.borrow(), reads_before_reload + 1);

        // Deletion removes from vault cleanly.
        vault_delete(&backend, &mut fresh_cache, "proj-1", "sec-a").unwrap();
        let got4 = vault_get_many(
            &backend,
            &mut fresh_cache,
            "proj-1",
            &["sec-a".to_string(), "sec-b".to_string()],
        )
        .unwrap();
        assert!(!got4.contains_key("sec-a"));
        assert_eq!(got4.get("sec-b").map(String::as_str), Some("https://b.example/sub"));
    }

    #[test]
    fn vault_batch_write_and_delete_persist_once_atomically() {
        let backend = MemoryKeyring::new();
        let mut cache: Option<SecretVault> = None;

        // Invalid key in batch aborts before any keyring write.
        let err = vault_set_many(
            &backend,
            &mut cache,
            "proj-cf",
            &[
                ("cf.linkToken", "tok".into()),
                ("bad/key", "oops".into()),
            ],
        );
        assert!(err.is_err());
        assert_eq!(*backend.writes.borrow(), 0);

        // 5 keys persisted in exactly 1 keyring write.
        vault_set_many(
            &backend,
            &mut cache,
            "proj-cf",
            &[
                ("cf.linkToken", "tok123".into()),
                ("cf.subdomain", "alice".into()),
                ("cf.publishedAt", "2026-12-18T10:00:00Z".into()),
                ("cf.formats", "shadowrocket".into()),
                ("cf.account", "0123456789abcdef0123456789abcdef".into()),
            ],
        )
        .unwrap();
        assert_eq!(*backend.writes.borrow(), 1);

        // Removing all 5 keys persists in exactly 1 keyring write.
        vault_delete_many(
            &backend,
            &mut cache,
            "proj-cf",
            &[
                "cf.linkToken",
                "cf.subdomain",
                "cf.publishedAt",
                "cf.formats",
                "cf.account",
            ],
        )
        .unwrap();
        assert_eq!(*backend.writes.borrow(), 2);

        // Removing already-absent keys does 0 keyring writes.
        vault_delete_many(&backend, &mut cache, "proj-cf", &["cf.linkToken"]).unwrap();
        assert_eq!(*backend.writes.borrow(), 2);
    }
}
