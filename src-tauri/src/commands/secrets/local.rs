//! Linux-only outage journal. It contains just the changes made while Secret Service
//! was unavailable, never a copy of the rest of the keyring or Cloudflare credentials.
//! A machine-bound key allows unattended recovery. The machine ID isn't a password:
//! the file's 0600 permissions form the local user boundary, not protection from
//! another program running as the same user.
use super::*;
use ring::{
    aead, hkdf,
    rand::{SecureRandom, SystemRandom},
};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
};

// Null entries record deletions so a formerly unavailable link can't reappear.
type Changes = HashMap<String, HashMap<String, Option<String>>>;
const MAGIC: &[u8; 4] = b"RSC1";
const SALT: usize = 32;
const HEADER: usize = MAGIC.len() + SALT + aead::NONCE_LEN;

fn storage_error() -> AppError {
    AppError::new(
        "LOCAL_STORAGE_ERROR",
        "无法保存本机凭据，请检查应用数据目录权限和磁盘空间。",
    )
}

fn unreadable() -> AppError {
    AppError::new(
        "LOCAL_STORAGE_ERROR",
        "无法读取本机加密凭据，请在原设备上打开或恢复凭据文件。",
    )
}

pub(super) struct Journal {
    pub path: PathBuf,
    pub app_id: String,
    pub machine_id: Option<String>,
}

#[cfg(target_os = "linux")]
impl Journal {
    pub fn new(app: &tauri::AppHandle) -> Result<Self, AppError> {
        use tauri::Manager;
        let path = app
            .path()
            .app_data_dir()
            .map_err(|_| storage_error())?
            .join("subscriptions.v1.enc");
        let machine_id = ["/etc/machine-id", "/var/lib/dbus/machine-id"]
            .into_iter()
            .filter_map(|path| fs::read_to_string(path).ok())
            .map(|s| s.trim().to_ascii_lowercase())
            .find(|s| {
                s.len() == 32
                    && s.bytes().all(|c| c.is_ascii_hexdigit())
                    && s.bytes().any(|b| b != b'0')
            });
        Ok(Self {
            path,
            app_id: app.config().identifier.clone(),
            machine_id,
        })
    }
}

impl Journal {
    fn key(&self, header: &[u8]) -> Result<(aead::LessSafeKey, aead::Nonce), AppError> {
        let machine_id = self.machine_id.as_ref().ok_or_else(|| {
            AppError::new(
                "LOCAL_STORAGE_ERROR",
                "缺少设备标识，请恢复系统钥匙串或初始化系统的 machine-id。",
            )
        })?;
        let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, &header[MAGIC.len()..MAGIC.len() + SALT]);
        let prk = salt.extract(machine_id.as_bytes());
        let context = [self.app_id.as_bytes(), b"/subscriptions/v1"];
        let key = prk
            .expand(&context, &aead::AES_256_GCM)
            .map_err(|_| unreadable())?;
        let nonce = aead::Nonce::try_assume_unique_for_key(&header[MAGIC.len() + SALT..])
            .map_err(|_| unreadable())?;
        Ok((aead::LessSafeKey::new(key.into()), nonce))
    }

    fn load(&self) -> Result<Changes, AppError> {
        let mut data = match fs::read(&self.path) {
            Ok(data) => data,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Changes::new()),
            Err(_) => return Err(unreadable()),
        };
        if data.len() < HEADER || !data.starts_with(MAGIC) {
            return Err(unreadable());
        }
        let (header, ciphertext) = data.split_at_mut(HEADER);
        let (key, nonce) = self.key(header)?;
        let plain = key
            .open_in_place(nonce, aead::Aad::from(header), ciphertext)
            .map_err(|_| unreadable())?;
        serde_json::from_slice(plain).map_err(|_| unreadable())
    }

    fn save(&self, changes: &Changes) -> Result<(), AppError> {
        let mut header = [0_u8; HEADER];
        header[..MAGIC.len()].copy_from_slice(MAGIC);
        SystemRandom::new()
            .fill(&mut header[MAGIC.len()..])
            .map_err(|_| storage_error())?;
        let (key, nonce) = self.key(&header)?;
        let mut data = serde_json::to_vec(changes).map_err(|_| storage_error())?;
        key.seal_in_place_append_tag(nonce, aead::Aad::from(header), &mut data)
            .map_err(|_| storage_error())?;

        let dir = self.path.parent().ok_or_else(storage_error)?;
        fs::create_dir_all(dir).map_err(|_| storage_error())?;
        let tmp = dir.join(format!(".credentials-{}.tmp", rand::random::<u128>()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|_| storage_error())?;
        let mut write = || -> io::Result<()> {
            file.write_all(&header)?;
            file.write_all(&data)?;
            file.sync_all()?;
            fs::rename(&tmp, &self.path)?;
            fs::File::open(dir)?.sync_all()
        };
        write().map_err(|_| {
            let _ = fs::remove_file(tmp);
            storage_error()
        })
    }

    // Called under the same lock as the system vault. Persist the entire merge before
    // deleting the journal. A crash in between will replay the same changes safely.
    pub fn access<B: KeyringBackend>(
        &self,
        backend: &B,
        cache: &mut Option<SecretVault>,
        project_id: &str,
        keys: &[String],
        edit: Option<(String, Option<String>)>,
    ) -> Result<(HashMap<String, String>, CredentialStorage), AppError> {
        let mut pending = self.load()?;
        let had_journal = !pending.is_empty();
        let writing = edit.is_some();
        if let Some((name, value)) = edit {
            pending
                .entry(project_id.to_owned())
                .or_default()
                .insert(name.trim().to_owned(), value);
        }
        let mut flush = || -> Result<HashMap<String, String>, AppError> {
            // Re-read a recovered service instead of replacing it with an old memory snapshot.
            if had_journal {
                *cache = None;
            }
            load_or_init_vault(backend, cache)?;
            if !pending.is_empty() {
                let mut merged = cache.clone().unwrap_or_else(SecretVault::empty);
                for (pid, entries) in &pending {
                    for (key, value) in entries {
                        build_account_name(pid, key)?;
                        match value {
                            Some(value) => merged.set(pid, key, value.clone()),
                            None => {
                                merged.remove(pid, key);
                            }
                        }
                    }
                }
                persist_vault(backend, &merged)?;
                *cache = Some(merged);
                for (pid, entries) in &pending {
                    for key in entries.keys() {
                        backend.delete_credential(SERVICE_NAME, &build_account_name(pid, key)?)?;
                    }
                }
                if had_journal {
                    fs::remove_file(&self.path).map_err(|_| storage_error())?;
                }
            }
            vault_get_many(backend, cache, project_id, keys)
        };
        match flush() {
            Ok(values) => Ok((values, CredentialStorage::system())),
            Err(err) if err.code == "KEYRING_ERROR" => {
                if writing {
                    self.save(&pending)?;
                }
                let mut values = HashMap::new();
                for key in keys {
                    let value = match pending.get(project_id).and_then(|m| m.get(key.trim())) {
                        Some(entry) => entry.as_ref(),
                        None => cache.as_ref().and_then(|v| v.get(project_id, key.trim())),
                    };
                    if let Some(value) = value {
                        values.insert(key.clone(), value.clone());
                    }
                }
                Ok((
                    values,
                    CredentialStorage {
                        mode: "local",
                        path: Some(self.path.clone()),
                        detail: Some(err.message),
                    },
                ))
            }
            Err(err) => Err(err),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::{Cell, RefCell},
        os::unix::fs::PermissionsExt,
    };

    #[derive(Default)]
    struct Service {
        missing: Cell<bool>,
        locked: Cell<bool>,
        values: RefCell<HashMap<String, String>>,
    }

    impl KeyringBackend for Service {
        fn get_password(&self, _: &str, account: &str) -> Result<Option<String>, AppError> {
            if self.missing.get() {
                return Err(AppError::new(
                    "KEYRING_ERROR",
                    "DBus error: The name org.freedesktop.secrets was not provided",
                ));
            }
            Ok(self.values.borrow().get(account).cloned())
        }
        fn set_password(&self, _: &str, account: &str, value: &str) -> Result<(), AppError> {
            if self.locked.get() {
                return Err(AppError::new("KEYRING_ERROR", "unlock prompt dismissed"));
            }
            self.values
                .borrow_mut()
                .insert(account.to_owned(), value.to_owned());
            Ok(())
        }
        fn delete_credential(&self, _: &str, account: &str) -> Result<(), AppError> {
            self.values.borrow_mut().remove(account);
            Ok(())
        }
    }

    fn test_journal() -> Journal {
        Journal {
            path: std::env::temp_dir()
                .join(format!("rocket-secrets-{}", rand::random::<u128>()))
                .join("subscriptions.v1.enc"),
            app_id: "com.rocketstudio.app".into(),
            machine_id: Some("test-machine".into()),
        }
    }

    #[test]
    fn missing_service_open_offline_update_delete_restart_and_restore() {
        let backend = Service::default();
        let local = test_journal();
        let mut old = SecretVault::empty();
        old.set("p", "unchanged", "old".into());
        old.set("p", "remove", "old link".into());
        old.set("p", "update", "another old link".into());
        old.set("admin", "token", "CLOUD_ACCOUNT_SECRET".into());
        persist_vault(&backend, &old).unwrap();
        backend.missing.set(true);
        let keys = ["unchanged", "remove", "update"].map(String::from);
        let (empty, status) = local.access(&backend, &mut None, "p", &keys, None).unwrap();
        assert!(empty.is_empty());
        assert_eq!(status.mode, "local");
        assert!(status.detail.unwrap().contains("DBus"));
        assert!(!local.path.exists());
        let secret = "https://example.test/private?token=123";
        for (p, k, v) in [
            ("p", "update", Some(secret)),
            ("p", "remove", None),
            ("q", "new", Some(secret)),
        ] {
            let (_, status) = local
                .access(
                    &backend,
                    &mut None,
                    p,
                    &[],
                    Some((k.into(), v.map(String::from))),
                )
                .unwrap();
            assert_eq!(status.path.as_ref(), Some(&local.path));
        }
        assert_eq!(
            fs::metadata(&local.path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(!String::from_utf8_lossy(&fs::read(&local.path).unwrap()).contains("token=123"));
        assert!(!local.load().unwrap().contains_key("admin"));
        let (values, _) = local.access(&backend, &mut None, "p", &keys, None).unwrap();
        assert_eq!(
            values,
            HashMap::from([("update".to_owned(), secret.to_owned())])
        );

        backend.missing.set(false);
        backend.locked.set(true);
        let (values, status) = local.access(&backend, &mut None, "p", &keys, None).unwrap();
        assert_eq!(values["unchanged"], "old");
        assert_eq!(values["update"], secret);
        assert!(!values.contains_key("remove"));
        assert_eq!(status.mode, "local");
        assert!(local.path.exists());

        backend.locked.set(false);
        let (restored, status) = local.access(&backend, &mut None, "p", &keys, None).unwrap();
        assert_eq!(status.mode, "system");
        assert_eq!(restored, values);
        assert!(!local.path.exists());
        let mut next = None;
        load_or_init_vault(&backend, &mut next).unwrap();
        let next = next.unwrap();
        assert_eq!(next.get("q", "new").unwrap(), secret);
        assert_eq!(next.get("admin", "token").unwrap(), "CLOUD_ACCOUNT_SECRET");
        fs::remove_dir(local.path.parent().unwrap()).unwrap();
    }

    #[test]
    fn cancelled_unlock_on_first_save_and_failed_recovery_keep_the_local_copy() {
        let backend = Service::default();
        let local = test_journal();
        backend.locked.set(true);
        let edit = || Some(("sub".to_owned(), Some("link".to_owned())));
        let (_, status) = local.access(&backend, &mut None, "p", &[], edit()).unwrap();
        assert_eq!(status.mode, "local");
        let first = fs::read(&local.path).unwrap();
        local.access(&backend, &mut None, "p", &[], edit()).unwrap();
        let second = fs::read(&local.path).unwrap();
        assert_ne!(first, second);
        let mut damaged = second;
        *damaged.last_mut().unwrap() ^= 1;
        fs::write(&local.path, &damaged).unwrap();
        backend.locked.set(false);
        assert!(local.access(&backend, &mut None, "p", &[], edit()).is_err());
        assert_eq!(fs::read(&local.path).unwrap(), damaged);
        assert!(backend.values.borrow().is_empty());
        fs::remove_dir_all(local.path.parent().unwrap()).unwrap();
    }
}
