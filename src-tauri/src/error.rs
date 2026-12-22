//! The error type every command returns. It crosses into TypeScript as a
//! tagged union, so the interface can branch on `kind`.

use serde::Serialize;
use specta::Type;

#[derive(Debug, Clone, Serialize, Type, thiserror::Error)]
#[serde(tag = "kind", content = "message", rename_all = "camelCase")]
pub enum CommandError {
    /// No Jira site is connected yet.
    #[error("not connected")]
    NotConnected,
    /// Jira or Tempo rejected the credentials.
    #[error("auth: {0}")]
    Auth(String),
    #[error("network: {0}")]
    Network(String),
    #[error("storage: {0}")]
    Storage(String),
    #[error("keychain: {0}")]
    Keychain(String),
    /// The request itself was invalid, for example a malformed URL.
    #[error("invalid: {0}")]
    Invalid(String),
    /// An AI provider or AI settings problem, already in plain words.
    #[error("ai: {0}")]
    Ai(String),
}

impl From<quay_platform::SecretError> for CommandError {
    fn from(e: quay_platform::SecretError) -> Self {
        Self::Keychain(e.to_string())
    }
}

pub type CommandResult<T> = Result<T, CommandError>;
