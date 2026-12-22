//! OS keychain access: macOS Keychain, or the Secret Service (GNOME Keyring,
//! KWallet) over D-Bus on Linux.
//!
//! Secrets leave this module as `SecretString`, which zeroes its memory on
//! drop and never prints its contents in `Debug` output.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};

use secrecy::{ExposeSecret, SecretString};

const SERVICE: &str = "app.quay.desktop";

/// The secrets Quay stores. Each maps to one keychain entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretKind {
    JiraToken,
    TempoToken,
    AiKey,
    AiKeyGo,
    AiKeyZen,
    AiKeyOther,
    ChatGptAccessToken,
    ChatGptRefreshToken,
    ChatGptIdToken,
    GithubToken,
    CalendarUrl,
    GoogleRefreshToken,
    GoogleClientSecret,
}

impl SecretKind {
    fn account(self) -> &'static str {
        match self {
            Self::JiraToken => "jira-api-token",
            Self::TempoToken => "tempo-api-token",
            Self::AiKey => "ai-api-key",
            Self::AiKeyGo => "ai-opencode-go-key",
            Self::AiKeyZen => "ai-opencode-zen-key",
            Self::AiKeyOther => "ai-other-key",
            Self::ChatGptAccessToken => "ai-chatgpt-access-token",
            Self::ChatGptRefreshToken => "ai-chatgpt-refresh-token",
            Self::ChatGptIdToken => "ai-chatgpt-id-token",
            Self::GithubToken => "github-token",
            Self::CalendarUrl => "calendar-ical-url",
            Self::GoogleRefreshToken => "google-refresh-token",
            Self::GoogleClientSecret => "google-client-secret",
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SecretError {
    #[error("the system keychain is unavailable: {0}")]
    Unavailable(String),
    #[error("the keychain refused access: {0}")]
    Denied(String),
}

impl From<keyring::Error> for SecretError {
    fn from(e: keyring::Error) -> Self {
        match e {
            keyring::Error::NoStorageAccess(inner) => Self::Denied(inner.to_string()),
            other => Self::Unavailable(other.to_string()),
        }
    }
}

/// Keychain access scoped to one profile, so several Jira sites can coexist.
#[derive(Debug, Clone)]
pub struct Secrets {
    profile: String,
    /// Development builds only: a file readable by the user alone, used
    /// instead of the keychain. macOS ties keychain access for apps without
    /// an Apple team ID to the binary's hash, so every rebuild would prompt.
    dev_file: Option<Arc<DevFile>>,
}

#[derive(Debug)]
struct DevFile {
    path: PathBuf,
    lock: Mutex<()>,
}

impl DevFile {
    fn read(&self) -> Result<BTreeMap<String, String>, SecretError> {
        match std::fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| SecretError::Unavailable(format!("dev secrets file is unreadable: {e}"))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(e) => Err(SecretError::Unavailable(e.to_string())),
        }
    }

    fn write(&self, map: &BTreeMap<String, String>) -> Result<(), SecretError> {
        use std::io::Write;
        let io = |e: std::io::Error| SecretError::Unavailable(e.to_string());
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(io)?;
        }
        let tmp = self.path.with_extension("tmp");
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp).map_err(io)?;
        let bytes = serde_json::to_vec(map).map_err(|e| SecretError::Unavailable(e.to_string()))?;
        file.write_all(&bytes).map_err(io)?;
        file.sync_all().map_err(io)?;
        std::fs::rename(&tmp, &self.path).map_err(io)
    }
}

impl Secrets {
    #[must_use]
    pub fn new(profile: impl Into<String>) -> Self {
        Self { profile: profile.into(), dev_file: None }
    }

    /// For development builds: keeps secrets in `path` (owner-only
    /// permissions) instead of the keychain. A secret still in the keychain
    /// is copied over the first time it's read.
    #[must_use]
    pub fn with_dev_file(profile: impl Into<String>, path: PathBuf) -> Self {
        Self { profile: profile.into(), dev_file: Some(Arc::new(DevFile { path, lock: Mutex::new(()) })) }
    }

    fn key(&self, kind: SecretKind) -> String {
        format!("{}:{}", self.profile, kind.account())
    }

    fn entry(&self, kind: SecretKind) -> Result<keyring::Entry, SecretError> {
        Ok(keyring::Entry::new(SERVICE, &self.key(kind))?)
    }

    /// Returns `Ok(None)` when nothing is stored yet.
    pub fn get(&self, kind: SecretKind) -> Result<Option<SecretString>, SecretError> {
        if let Some(dev) = &self.dev_file {
            let _guard = dev.lock.lock().unwrap_or_else(PoisonError::into_inner);
            let mut map = dev.read()?;
            if let Some(value) = map.get(&self.key(kind)) {
                return Ok(Some(SecretString::from(value.clone())));
            }
            // Carry over a secret saved by an earlier build, then stop using the keychain for it.
            let Some(value) = self.keychain_get(kind)? else { return Ok(None) };
            map.insert(self.key(kind), value.expose_secret().to_owned());
            dev.write(&map)?;
            return Ok(Some(value));
        }
        self.keychain_get(kind)
    }

    fn keychain_get(&self, kind: SecretKind) -> Result<Option<SecretString>, SecretError> {
        match self.entry(kind)?.get_password() {
            Ok(s) => Ok(Some(SecretString::from(s))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn set(&self, kind: SecretKind, value: &SecretString) -> Result<(), SecretError> {
        if let Some(dev) = &self.dev_file {
            let _guard = dev.lock.lock().unwrap_or_else(PoisonError::into_inner);
            let mut map = dev.read()?;
            map.insert(self.key(kind), value.expose_secret().to_owned());
            return dev.write(&map);
        }
        self.entry(kind)?.set_password(value.expose_secret())?;
        Ok(())
    }

    /// Deleting a missing entry is not an error.
    pub fn delete(&self, kind: SecretKind) -> Result<(), SecretError> {
        if let Some(dev) = &self.dev_file {
            let _guard = dev.lock.lock().unwrap_or_else(PoisonError::into_inner);
            let mut map = dev.read()?;
            if map.remove(&self.key(kind)).is_some() {
                dev.write(&map)?;
            }
        }
        match self.entry(kind)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dev_file_round_trip_with_owner_only_permissions() {
        let dir = std::env::temp_dir().join(format!("quay-secrets-test-{}", std::process::id()));
        let path = dir.join("dev-secrets.json");
        let secrets = Secrets::with_dev_file("test", path.clone());
        let dev = secrets.dev_file.clone().unwrap();
        // Write straight to the file so the test never touches the keychain.
        let mut map = BTreeMap::new();
        map.insert(secrets.key(SecretKind::TempoToken), "t-123".to_owned());
        dev.write(&map).unwrap();
        assert_eq!(secrets.get(SecretKind::TempoToken).unwrap().unwrap().expose_secret(), "t-123");
        secrets.set(SecretKind::TempoToken, &SecretString::from("t-456")).unwrap();
        assert_eq!(dev.read().unwrap().get("test:tempo-api-token").map(String::as_str), Some("t-456"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
