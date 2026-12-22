//! AI errors, phrased in plain words for the interface.

/// Something went wrong talking to an AI provider.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AiError {
    /// 401: bad key, or a revoked ChatGPT sign-in.
    #[error("unauthorized")]
    Unauthorized,
    /// 403: out of allowance, or the provider refused the request.
    #[error("forbidden: {0}")]
    Forbidden(String),
    /// The model name was rejected or doesn't exist.
    #[error("model not found")]
    ModelNotFound,
    /// 429. `retry_after` is the provider's `Retry-After`, in seconds.
    #[error("rate limited")]
    RateLimited { retry_after: Option<u64> },
    /// Connection refused, DNS, timeout or TLS failure.
    #[error("can't reach the provider: {0}")]
    Unreachable(String),
    /// Any other HTTP error.
    #[error("provider returned {status}: {message}")]
    Http { status: u16, message: String },
    /// The stream or JSON body was not what the wire format promises.
    #[error("unexpected response: {0}")]
    InvalidResponse(String),
    /// The user cancelled the request.
    #[error("cancelled")]
    Cancelled,
    /// Missing or invalid settings.
    #[error("invalid: {0}")]
    InvalidInput(String),
    /// The ChatGPT sign-in expired or was revoked.
    #[error("sign in again with ChatGPT")]
    SignInRequired,
    /// The user declined the OAuth consent screen.
    #[error("sign-in was cancelled")]
    OAuthDenied,
    /// Any other OAuth problem.
    #[error("sign-in failed: {0}")]
    OAuth(String),
}

impl AiError {
    /// Maps an HTTP error response to an [`AiError`]. `body` is the response
    /// text or parsed error message; secrets never appear in it.
    #[must_use]
    pub fn from_status(status: u16, body: &str, retry_after: Option<u64>) -> Self {
        let lower = body.to_ascii_lowercase();
        match status {
            401 => Self::Unauthorized,
            403 => Self::Forbidden(body.trim().to_owned()),
            404 => Self::ModelNotFound,
            429 => Self::RateLimited { retry_after },
            400 | 422 => {
                if lower.contains("model_not_found")
                    || lower.contains("model not found")
                    || lower.contains("does not exist")
                    || (lower.contains("model") && lower.contains("not"))
                {
                    Self::ModelNotFound
                } else {
                    Self::Http { status, message: clean_error_body(body) }
                }
            }
            _ => Self::Http { status, message: clean_error_body(body) },
        }
    }

    /// The plain sentence shown in the interface.
    #[must_use]
    pub fn plain(&self) -> String {
        match self {
            Self::Unauthorized => "The AI key was rejected. Check it in Settings › AI.".to_owned(),
            Self::Forbidden(body) => {
                let lower = body.to_ascii_lowercase();
                if lower.contains("subscription") || lower.contains("entitlement") {
                    "Your OpenCode Go subscription is not active.".to_owned()
                } else if lower.contains("allowance")
                    || lower.contains("limit")
                    || lower.contains("usage")
                    || lower.contains("quota")
                {
                    "Out of allowance. Check your plan or try again later.".to_owned()
                } else if body.trim().is_empty() {
                    "The provider refused the request.".to_owned()
                } else {
                    format!("The provider refused the request: {}", clean_error_body(body))
                }
            }
            Self::ModelNotFound => "Model not found. Choose another model in Settings › AI.".to_owned(),
            Self::RateLimited { retry_after: Some(secs) } => {
                format!("Rate limited. Try again in {secs} seconds.")
            }
            Self::RateLimited { retry_after: None } => "Rate limited. Try again later.".to_owned(),
            Self::Unreachable(_) => "Can't reach the AI provider.".to_owned(),
            Self::Http { status, message } => {
                if message.is_empty() {
                    format!("The AI provider returned an error ({status}).")
                } else {
                    format!("The AI provider returned an error ({status}): {message}")
                }
            }
            Self::InvalidResponse(_) => "The AI provider sent an unexpected response.".to_owned(),
            Self::Cancelled => "Cancelled".to_owned(),
            Self::InvalidInput(message) => message.clone(),
            Self::SignInRequired => {
                "Your ChatGPT sign-in has expired. Sign in again in Settings › AI.".to_owned()
            }
            Self::OAuthDenied => "ChatGPT sign-in was cancelled.".to_owned(),
            Self::OAuth(message) => format!("ChatGPT sign-in failed: {message}"),
        }
    }

    /// Whether the error is a cancelled request, which the interface ignores.
    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        matches!(self, Self::Cancelled)
    }

    /// Whether this error means the ChatGPT tokens are no longer usable.
    #[must_use]
    pub fn is_sign_in_problem(&self) -> bool {
        matches!(self, Self::SignInRequired | Self::OAuthDenied | Self::OAuth(_) | Self::Unauthorized)
    }
}

impl From<reqwest::Error> for AiError {
    fn from(e: reqwest::Error) -> Self {
        if e.is_timeout() || e.is_connect() || e.is_request() {
            Self::Unreachable(e.to_string())
        } else {
            Self::InvalidResponse(e.to_string())
        }
    }
}

impl From<serde_json::Error> for AiError {
    fn from(e: serde_json::Error) -> Self {
        Self::InvalidResponse(e.to_string())
    }
}

/// Pulls the human message out of common provider error bodies, dropping
/// anything long or noisy.
fn clean_error_body(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
        let message = value
            .pointer("/error/message")
            .or_else(|| value.pointer("/error/type"))
            .or_else(|| value.pointer("/message"))
            .or_else(|| value.pointer("/errorMessages/0"))
            .and_then(serde_json::Value::as_str);
        if let Some(message) = message {
            return truncate(message.trim(), 160);
        }
    }
    truncate(trimmed, 160)
}

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}
