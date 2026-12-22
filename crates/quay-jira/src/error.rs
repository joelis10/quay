use std::time::Duration;

#[derive(Debug, thiserror::Error)]
pub enum JiraError {
    /// The site URL isn't usable (not https, or not a URL at all).
    #[error("invalid site address: {0}")]
    InvalidSite(String),
    /// 401 or 403: the email and token don't work for this site.
    #[error("Jira rejected the credentials")]
    Auth,
    /// 429 that didn't clear after retrying.
    #[error("rate limited by Jira, retry after {0:?}")]
    RateLimited(Duration),
    #[error("not found")]
    NotFound,
    /// Any other non-success status, with Jira's own error messages.
    #[error("Jira returned {status}: {}", messages.join("; "))]
    Http { status: u16, messages: Vec<String> },
    #[error("network error: {0}")]
    Network(String),
    #[error("unexpected response: {0}")]
    Decode(String),
    /// An attachment is bigger than the hard download cap.
    #[error("attachment is too large")]
    TooLarge,
    /// `search/jql` handed back a page token it had already given us.
    #[error("Jira paging repeated itself, stopped to avoid a loop")]
    PagingLoop,
}

impl From<reqwest::Error> for JiraError {
    fn from(e: reqwest::Error) -> Self {
        if e.is_decode() { Self::Decode(e.to_string()) } else { Self::Network(e.without_url().to_string()) }
    }
}

pub type Result<T> = std::result::Result<T, JiraError>;
