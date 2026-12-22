#[derive(Debug, thiserror::Error)]
pub enum TempoError {
    /// 401 or 403: the token doesn't work for Tempo.
    #[error("Tempo rejected the credentials")]
    Auth,
    /// 429 that didn't clear after retrying.
    #[error("rate limited by Tempo")]
    RateLimited,
    /// Any other non-success status, with Tempo's own error message.
    #[error("Tempo returned {status}: {message}")]
    Http { status: u16, message: String },
    #[error("network error: {0}")]
    Network(String),
    #[error("unexpected response: {0}")]
    Decode(String),
}

impl From<reqwest::Error> for TempoError {
    fn from(e: reqwest::Error) -> Self {
        if e.is_decode() { Self::Decode(e.to_string()) } else { Self::Network(e.without_url().to_string()) }
    }
}

pub type Result<T> = std::result::Result<T, TempoError>;
