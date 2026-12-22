//! Google Tasks: OAuth 2.0 for installed apps with PKCE and a loopback
//! redirect, token refresh, task list and task reads, and the single
//! `PATCH` that marks a task complete or not complete.
//!
//! The only write is sent once on an explicit click and is never retried on
//! a server error. Refresh tokens are only ever held as `SecretString`.

use std::fmt;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use quay_core::{GoogleTask, GoogleTaskList, Millis};
use reqwest::StatusCode;
use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderValue};
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use tokio::time::timeout;
use url::Url;
use uuid::Uuid;

pub const TASKS_API_BASE: &str = "https://tasks.googleapis.com/tasks/v1";
pub const OAUTH_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub const OAUTH_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub const TASKS_SCOPE: &str = "https://www.googleapis.com/auth/tasks";

const MAX_PAGES: usize = 50;
const MAX_LISTS: usize = 500;
const MAX_TASKS: usize = 2000;
const MAX_TITLE_CHARS: usize = 300;
const MAX_NOTES_CHARS: usize = 4000;
const ACCESS_MARGIN_MS: i64 = 60_000;
const MAX_LOOPBACK_REQUEST: usize = 16 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum GoogleError {
    /// The OAuth client ID was rejected.
    #[error("Google rejected the client ID")]
    Auth,
    /// The refresh token expired or was revoked: the user must sign in again.
    #[error("Sign in again")]
    SignInAgain,
    #[error("Google returned {status}: {message}")]
    Http { status: u16, message: String },
    #[error("network error: {0}")]
    Network(String),
    #[error("unexpected response: {0}")]
    Decode(String),
    #[error("invalid Google request: {0}")]
    Invalid(String),
    #[error("rate limited by Google")]
    RateLimited,
    #[error("sign-in timed out")]
    Timeout,
    #[error("sign-in was cancelled")]
    Cancelled,
    #[error("sign-in state did not match; try again")]
    StateMismatch,
    #[error("Google OAuth error: {0}")]
    OAuth(String),
}

impl From<std::io::Error> for GoogleError {
    fn from(e: std::io::Error) -> Self {
        Self::Network(e.to_string())
    }
}

impl From<reqwest::Error> for GoogleError {
    fn from(e: reqwest::Error) -> Self {
        if e.is_decode() {
            Self::Decode(e.without_url().to_string())
        } else {
            Self::Network(e.without_url().to_string())
        }
    }
}

pub type Result<T> = std::result::Result<T, GoogleError>;

/// PKCE verifier and S256 challenge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pkce {
    pub verifier: String,
    pub challenge: String,
}

impl Pkce {
    /// A fresh verifier (64 hex characters) and its S256 challenge.
    #[must_use]
    pub fn generate() -> Self {
        let verifier = random_token();
        let challenge = Self::challenge_for(&verifier);
        Self { verifier, challenge }
    }

    #[must_use]
    pub fn challenge_for(verifier: &str) -> String {
        let digest = Sha256::digest(verifier.as_bytes());
        URL_SAFE_NO_PAD.encode(digest)
    }
}

fn random_token() -> String {
    let a = Uuid::new_v4().simple().to_string();
    let b = Uuid::new_v4().simple().to_string();
    format!("{a}{b}")
}

/// Builds the Google authorization URL for an installed app using PKCE and
/// a loopback redirect. Requests offline access so a refresh token comes back.
pub fn authorize_url(
    auth_url: &str,
    client_id: &str,
    redirect_uri: &str,
    scope: &str,
    state: &str,
    challenge: &str,
) -> Result<Url> {
    let mut url = Url::parse(auth_url).map_err(|e| GoogleError::Invalid(e.to_string()))?;
    {
        let mut query = url.query_pairs_mut();
        query
            .append_pair("client_id", client_id)
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("response_type", "code")
            .append_pair("scope", scope)
            .append_pair("code_challenge", challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", state)
            .append_pair("access_type", "offline")
            .append_pair("prompt", "consent")
            .append_pair("include_granted_scopes", "true");
    }
    Ok(url)
}

/// One pending loopback listener on `127.0.0.1` with a random port.
#[derive(Debug)]
pub struct Loopback {
    listener: TcpListener,
    pub redirect_uri: String,
}

impl Loopback {
    pub async fn bind() -> Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        Ok(Self { listener, redirect_uri: format!("http://127.0.0.1:{port}") })
    }

    /// Waits for the single redirect request, answers it in the browser and
    /// closes the listener. A missing, mismatched or denied state is an error.
    pub async fn wait_for_code(self, expected_state: &str, wait: Duration) -> Result<String> {
        match timeout(wait, self.accept_once(expected_state)).await {
            Ok(result) => result,
            Err(_) => Err(GoogleError::Timeout),
        }
    }

    async fn accept_once(self, expected_state: &str) -> Result<String> {
        let (mut stream, _) = self.listener.accept().await?;
        let target = read_request_target(&mut stream).await?;
        let parsed = Url::parse(&format!("http://127.0.0.1{target}"))
            .map_err(|_| GoogleError::Invalid("malformed redirect".into()))?;
        let params: Vec<(String, String)> =
            url::form_urlencoded::parse(parsed.query().unwrap_or("").as_bytes())
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
        let get = |key: &str| params.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone());
        let state = get("state");
        let error = get("error");
        let code = get("code");

        if error.is_some() {
            let _ = write_response(&mut stream, 200, "Sign in cancelled", "You can close this tab.").await;
            let _ = stream.shutdown().await;
            return Err(GoogleError::Cancelled);
        }
        if state.as_deref() != Some(expected_state) {
            let _ = write_response(
                &mut stream,
                400,
                "Sign in failed",
                "The sign-in response did not match this request. Close this tab and try again.",
            )
            .await;
            let _ = stream.shutdown().await;
            return Err(GoogleError::StateMismatch);
        }
        let Some(code) = code.filter(|c| !c.is_empty()) else {
            let _ =
                write_response(&mut stream, 400, "Sign in failed", "No authorisation code returned.").await;
            let _ = stream.shutdown().await;
            return Err(GoogleError::Invalid("missing authorisation code".into()));
        };
        let _ = write_response(
            &mut stream,
            200,
            "Quay is signed in",
            "You can close this tab and return to Quay.",
        )
        .await;
        let _ = stream.shutdown().await;
        Ok(code)
    }
}

async fn read_request_target(stream: &mut TcpStream) -> Result<String> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..read]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() >= MAX_LOOPBACK_REQUEST {
            break;
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let first = text.lines().next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    if method != "GET" || !target.starts_with('/') {
        return Err(GoogleError::Invalid("unexpected redirect request".into()));
    }
    Ok(target.to_owned())
}

async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    title: &str,
    message: &str,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        405 => "Method Not Allowed",
        _ => "Error",
    };
    let body = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>{title}</title></head>\
         <body style=\"font-family: system-ui, sans-serif; margin: 48px; color: #14171b;\">\
         <h1 style=\"font-size: 20px;\">{title}</h1><p>{message}</p></body></html>"
    );
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await
}

/// One pending OAuth flow: a bound loopback listener, PKCE pair, state and
/// the authorization URL to open in the system browser.
#[derive(Debug)]
pub struct PendingOAuth {
    pub loopback: Loopback,
    pub url: Url,
    pub state: String,
    pub pkce: Pkce,
}

impl PendingOAuth {
    /// Binds the loopback listener and prepares the URL for `auth_url`.
    pub async fn start(client_id: &str, auth_url: &str, scope: &str) -> Result<Self> {
        if client_id.trim().is_empty() {
            return Err(GoogleError::Invalid("A Google OAuth client ID is needed".into()));
        }
        let loopback = Loopback::bind().await?;
        let state = random_token();
        let pkce = Pkce::generate();
        let url = authorize_url(
            auth_url,
            client_id.trim(),
            &loopback.redirect_uri,
            scope,
            &state,
            &pkce.challenge,
        )?;
        Ok(Self { loopback, url, state, pkce })
    }

    /// Waits for the browser redirect and returns the authorisation code.
    pub async fn wait_for_code(self, wait: Duration) -> Result<String> {
        let state = self.state.clone();
        self.loopback.wait_for_code(&state, wait).await
    }

    /// Exchanges the code for tokens, consuming the pending flow.
    pub async fn exchange(
        self,
        http: &reqwest::Client,
        token_url: &str,
        client_id: &str,
        client_secret: Option<&SecretString>,
        wait: Duration,
    ) -> Result<OAuthGrant> {
        let redirect_uri = self.loopback.redirect_uri.clone();
        let verifier = self.pkce.verifier.clone();
        let state = self.state.clone();
        let code = self.loopback.wait_for_code(&state, wait).await?;
        exchange_code(http, token_url, client_id.trim(), client_secret, &redirect_uri, &code, &verifier).await
    }
}

#[derive(Debug, Clone)]
pub struct OAuthGrant {
    pub access_token: SecretString,
    pub refresh_token: Option<SecretString>,
    pub expires_in_secs: Option<i64>,
}

impl OAuthGrant {
    pub fn expires_at_ms(&self) -> Millis {
        let secs = self.expires_in_secs.unwrap_or(3600).max(0);
        Utc::now().timestamp_millis() + secs.saturating_mul(1000)
    }
}

/// Exchanges an authorisation code at the token endpoint. PKCE is always used.
/// The client secret is optional and sent only when one is configured.
pub async fn exchange_code(
    http: &reqwest::Client,
    token_url: &str,
    client_id: &str,
    client_secret: Option<&SecretString>,
    redirect_uri: &str,
    code: &str,
    verifier: &str,
) -> Result<OAuthGrant> {
    let mut form = vec![
        ("grant_type", "authorization_code"),
        ("code", code),
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("code_verifier", verifier),
    ];
    if let Some(secret) = client_secret_value(client_secret) {
        form.push(("client_secret", secret));
    }
    token_request(http, token_url, &form).await
}

/// Uses a stored refresh token to get a fresh access token. The client secret
/// is included when one is configured.
pub async fn refresh_access_token(
    http: &reqwest::Client,
    token_url: &str,
    client_id: &str,
    client_secret: Option<&SecretString>,
    refresh_token: &SecretString,
) -> Result<OAuthGrant> {
    let mut form = vec![
        ("grant_type", "refresh_token"),
        ("client_id", client_id),
        ("refresh_token", refresh_token.expose_secret()),
    ];
    if let Some(secret) = client_secret_value(client_secret) {
        form.push(("client_secret", secret));
    }
    token_request(http, token_url, &form).await
}

fn client_secret_value(secret: Option<&SecretString>) -> Option<&str> {
    secret.map(ExposeSecret::expose_secret).map(str::trim).filter(|s| !s.is_empty())
}

async fn token_request(http: &reqwest::Client, token_url: &str, form: &[(&str, &str)]) -> Result<OAuthGrant> {
    let encoded =
        url::form_urlencoded::Serializer::new(String::new()).extend_pairs(form.iter().copied()).finish();
    let res = http
        .post(token_url)
        .timeout(Duration::from_secs(30))
        .header(ACCEPT, "application/json")
        .header(reqwest::header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(encoded)
        .send()
        .await?;
    let status = res.status();
    let bytes = res.bytes().await?;
    if status.is_success() {
        let raw: TokenRaw = serde_json::from_slice(&bytes).map_err(|e| GoogleError::Decode(e.to_string()))?;
        let access_token = raw
            .access_token
            .filter(|t| !t.is_empty())
            .ok_or_else(|| GoogleError::Decode("missing access token".into()))?;
        return Ok(OAuthGrant {
            access_token: SecretString::from(access_token),
            refresh_token: raw.refresh_token.filter(|t| !t.is_empty()).map(SecretString::from),
            expires_in_secs: raw.expires_in,
        });
    }
    let oauth: OAuthErrorRaw = serde_json::from_slice(&bytes).unwrap_or_default();
    let rate_limited = oauth.is_rate_limited();
    let code = oauth.error.unwrap_or_default();
    if status == StatusCode::TOO_MANY_REQUESTS || rate_limited {
        return Err(GoogleError::RateLimited);
    }
    match code.as_str() {
        "invalid_grant" => Err(GoogleError::SignInAgain),
        "invalid_client" | "unauthorized_client" => Err(GoogleError::Auth),
        _ => Err(GoogleError::OAuth(if code.is_empty() {
            status.canonical_reason().unwrap_or("token request failed").to_owned()
        } else {
            code
        })),
    }
}

/// Client for Google Tasks with automatic access-token refresh.
pub struct GoogleClient {
    http: reqwest::Client,
    api_base: Url,
    token_url: Url,
    client_id: String,
    client_secret: Option<SecretString>,
    tokens: Mutex<TokenState>,
}

impl fmt::Debug for GoogleClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GoogleClient").field("api_base", &self.api_base.as_str()).finish_non_exhaustive()
    }
}

struct TokenState {
    access: Option<SecretString>,
    expires_at_ms: Option<Millis>,
    refresh: SecretString,
}

impl GoogleClient {
    /// Production endpoints for a stored refresh token.
    pub fn new(
        client_id: &str,
        client_secret: Option<&SecretString>,
        refresh_token: &SecretString,
    ) -> Result<Self> {
        Self::with_endpoints(TASKS_API_BASE, OAUTH_TOKEN_URL, client_id, client_secret, refresh_token)
    }

    /// Explicit endpoints, used by tests against the local mock.
    pub fn with_endpoints(
        api_base: &str,
        token_url: &str,
        client_id: &str,
        client_secret: Option<&SecretString>,
        refresh_token: &SecretString,
    ) -> Result<Self> {
        let api_base = Url::parse(api_base.trim_end_matches('/'))
            .map_err(|e| GoogleError::Invalid(format!("invalid Tasks address: {e}")))?;
        let token_url =
            Url::parse(token_url).map_err(|e| GoogleError::Invalid(format!("invalid token address: {e}")))?;
        let client_secret =
            client_secret.and_then(|secret| client_secret_value(Some(secret))).map(SecretString::from);
        Ok(Self {
            http: build_http()?,
            api_base,
            token_url,
            client_id: client_id.trim().to_owned(),
            client_secret,
            tokens: Mutex::new(TokenState {
                access: None,
                expires_at_ms: None,
                refresh: refresh_token.clone(),
            }),
        })
    }

    /// Sets an access token obtained during sign-in so the first request
    /// doesn't need a refresh.
    pub async fn set_access_token(&self, token: SecretString, expires_at_ms: Millis) {
        let mut state = self.tokens.lock().await;
        state.access = Some(token);
        state.expires_at_ms = Some(expires_at_ms);
    }

    /// Returns the current access token, refreshing it when needed.
    async fn access_token(&self, force: bool) -> Result<SecretString> {
        {
            let state = self.tokens.lock().await;
            if !force
                && let Some(token) = &state.access
                && state
                    .expires_at_ms
                    .is_some_and(|exp| exp - ACCESS_MARGIN_MS > Utc::now().timestamp_millis())
            {
                return Ok(token.clone());
            }
        }
        let refresh = { self.tokens.lock().await.refresh.clone() };
        let grant = refresh_access_token(
            &self.http,
            self.token_url.as_str(),
            &self.client_id,
            self.client_secret.as_ref(),
            &refresh,
        )
        .await?;
        let expires_at = grant.expires_at_ms();
        let mut state = self.tokens.lock().await;
        state.access = Some(grant.access_token.clone());
        state.expires_at_ms = Some(expires_at);
        if let Some(new_refresh) = grant.refresh_token {
            state.refresh = new_refresh;
        }
        Ok(grant.access_token)
    }

    async fn send_authorized(
        &self,
        method: reqwest::Method,
        url: Url,
        body: Option<serde_json::Value>,
    ) -> Result<Vec<u8>> {
        let mut force_refresh = false;
        for attempt in 0..2 {
            let token = self.access_token(force_refresh).await?;
            let mut header = HeaderValue::from_str(&format!("Bearer {}", token.expose_secret()))
                .map_err(|_| GoogleError::Auth)?;
            header.set_sensitive(true);
            let mut req = self
                .http
                .request(method.clone(), url.clone())
                .header(AUTHORIZATION, header)
                .header(ACCEPT, "application/json");
            if let Some(body) = &body {
                req = req.json(body);
            }
            let res = req.send().await?;
            let status = res.status();
            let bytes = res.bytes().await?.to_vec();
            if status.is_success() {
                return Ok(bytes);
            }
            if status == StatusCode::UNAUTHORIZED && attempt == 0 {
                // Access tokens last an hour; a 401 means refresh once.
                force_refresh = true;
                continue;
            }
            return Err(self.response_error(status, &bytes));
        }
        Err(GoogleError::Auth)
    }

    fn response_error(&self, status: StatusCode, bytes: &[u8]) -> GoogleError {
        if status == StatusCode::TOO_MANY_REQUESTS {
            return GoogleError::RateLimited;
        }
        if status == StatusCode::UNAUTHORIZED {
            return GoogleError::SignInAgain;
        }
        let message = parse_api_error(bytes)
            .unwrap_or_else(|| status.canonical_reason().unwrap_or("request failed").to_owned());
        GoogleError::Http { status: status.as_u16(), message }
    }

    fn endpoint(&self, segments: &[&str], query: &[(&str, String)]) -> Url {
        let mut url = self.api_base.clone();
        if let Ok(mut parts) = url.path_segments_mut() {
            parts.pop_if_empty();
            for segment in segments {
                parts.push(segment);
            }
        }
        if !query.is_empty() {
            let mut pairs = url.query_pairs_mut();
            for (key, value) in query {
                pairs.append_pair(key, value);
            }
        }
        url
    }

    /// Every task list for the signed-in user, following page tokens.
    pub async fn lists(&self) -> Result<Vec<GoogleTaskList>> {
        let mut out: Vec<GoogleTaskList> = Vec::new();
        let mut page_token: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let mut query = vec![("maxResults", "100".to_owned())];
            if let Some(token) = &page_token {
                query.push(("pageToken", token.clone()));
            }
            let url = self.endpoint(&["users", "@me", "lists"], &query);
            let bytes = self.send_authorized(reqwest::Method::GET, url, None).await?;
            let page: ListsPage =
                serde_json::from_slice(&bytes).map_err(|e| GoogleError::Decode(e.to_string()))?;
            for raw in page.items {
                if raw.id.trim().is_empty() {
                    continue;
                }
                let title = raw.title.unwrap_or_else(|| "Untitled list".to_owned());
                out.push(GoogleTaskList { id: raw.id, title: truncate(title.trim(), MAX_TITLE_CHARS) });
                if out.len() >= MAX_LISTS {
                    break;
                }
            }
            match page.next_page_token.filter(|t| !t.is_empty()) {
                Some(token) if out.len() < MAX_LISTS => page_token = Some(token),
                _ => break,
            }
        }
        Ok(out)
    }

    /// Tasks in one list. Completed tasks are hidden unless `show_completed`.
    pub async fn tasks(&self, list_id: &str, show_completed: bool) -> Result<Vec<GoogleTask>> {
        let mut out: Vec<GoogleTask> = Vec::new();
        let mut page_token: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let mut query = vec![
                ("maxResults", "100".to_owned()),
                ("showCompleted", show_completed.to_string()),
                ("showHidden", "false".to_owned()),
            ];
            if let Some(token) = &page_token {
                query.push(("pageToken", token.clone()));
            }
            let url = self.endpoint(&["lists", list_id, "tasks"], &query);
            let bytes = self.send_authorized(reqwest::Method::GET, url, None).await?;
            let page: TasksPage =
                serde_json::from_slice(&bytes).map_err(|e| GoogleError::Decode(e.to_string()))?;
            for raw in page.items {
                if raw.deleted == Some(true) {
                    continue;
                }
                if let Some(task) = normalise_task(raw, list_id) {
                    out.push(task);
                } else {
                    tracing::debug!("skipping Google task that could not be mapped");
                }
                if out.len() >= MAX_TASKS {
                    break;
                }
            }
            match page.next_page_token.filter(|t| !t.is_empty()) {
                Some(token) if out.len() < MAX_TASKS => page_token = Some(token),
                _ => break,
            }
        }
        Ok(out)
    }

    /// Marks a task complete or not complete with one PATCH. Never retried.
    pub async fn set_completed(&self, list_id: &str, task_id: &str, completed: bool) -> Result<GoogleTask> {
        let url = self.endpoint(&["lists", list_id, "tasks", task_id], &[]);
        let body = serde_json::json!({
            "status": if completed { "completed" } else { "needsAction" }
        });
        let token = self.access_token(false).await?;
        let mut header = HeaderValue::from_str(&format!("Bearer {}", token.expose_secret()))
            .map_err(|_| GoogleError::Auth)?;
        header.set_sensitive(true);
        let res = self
            .http
            .patch(url)
            .header(AUTHORIZATION, header)
            .header(ACCEPT, "application/json")
            .json(&body)
            .send()
            .await?;
        let status = res.status();
        let bytes = res.bytes().await?.to_vec();
        if !status.is_success() {
            return Err(self.response_error(status, &bytes));
        }
        let raw: TaskRaw = serde_json::from_slice(&bytes).map_err(|e| GoogleError::Decode(e.to_string()))?;
        normalise_task(raw, list_id).ok_or_else(|| GoogleError::Decode("unexpected task response".into()))
    }
}

fn build_http() -> Result<reqwest::Client> {
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .pool_idle_timeout(Duration::from_secs(90))
        .build()?;
    Ok(http)
}

fn normalise_task(raw: TaskRaw, list_id: &str) -> Option<GoogleTask> {
    let id = raw.id?;
    if id.trim().is_empty() {
        return None;
    }
    let title = truncate(raw.title.unwrap_or_else(|| "Untitled task".into()).trim(), MAX_TITLE_CHARS);
    let notes = raw
        .notes
        .map(|n| n.trim().to_owned())
        .filter(|n| !n.is_empty())
        .map(|n| truncate(&n, MAX_NOTES_CHARS));
    let due = raw.due.as_deref().and_then(parse_rfc3339);
    let completed = raw.status.as_deref() == Some("completed");
    let updated = raw.updated.as_deref().and_then(parse_rfc3339).unwrap_or(0);
    let web_view_link = raw.web_view_link.filter(|u| u.starts_with("https://") || u.starts_with("http://"));
    Some(GoogleTask {
        id,
        list_id: list_id.to_owned(),
        title: if title.is_empty() { "Untitled task".to_owned() } else { title },
        notes,
        due,
        completed,
        updated,
        web_view_link,
    })
}

fn parse_rfc3339(text: &str) -> Option<Millis> {
    DateTime::parse_from_rfc3339(text.trim()).ok().map(|dt| dt.with_timezone(&Utc).timestamp_millis())
}

fn parse_api_error(bytes: &[u8]) -> Option<String> {
    #[derive(Deserialize)]
    struct Envelope {
        error: Option<ErrorValue>,
    }
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum ErrorValue {
        Message { message: Option<String> },
        Text(String),
    }
    let envelope: Envelope = serde_json::from_slice(bytes).ok()?;
    match envelope.error? {
        ErrorValue::Message { message } => message.filter(|m| !m.trim().is_empty()),
        ErrorValue::Text(text) => Some(text),
    }
}

fn truncate(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('\u{2026}');
    out
}

#[derive(Debug, Default, Deserialize)]
struct TokenRaw {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
}

#[derive(Debug, Default, Deserialize)]
struct OAuthErrorRaw {
    error: Option<String>,
}

impl OAuthErrorRaw {
    fn is_rate_limited(&self) -> bool {
        self.error.as_deref() == Some("rate_limit_exceeded")
    }
}

#[derive(Debug, Deserialize)]
struct ListsPage {
    #[serde(default)]
    items: Vec<ListRaw>,
    #[serde(default, rename = "nextPageToken")]
    next_page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ListRaw {
    #[serde(default)]
    id: String,
    #[serde(default)]
    title: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TasksPage {
    #[serde(default)]
    items: Vec<TaskRaw>,
    #[serde(default, rename = "nextPageToken")]
    next_page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TaskRaw {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    due: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    updated: Option<String>,
    #[serde(default)]
    deleted: Option<bool>,
    #[serde(default, rename = "webViewLink")]
    web_view_link: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_is_s256_base64url() {
        let pkce = Pkce::generate();
        assert_eq!(pkce.verifier.len(), 64);
        assert!(!pkce.challenge.contains('='));
        let digest = Sha256::digest(pkce.verifier.as_bytes());
        assert_eq!(pkce.challenge, URL_SAFE_NO_PAD.encode(digest));
        assert_ne!(Pkce::generate().verifier, pkce.verifier);
    }

    #[test]
    fn authorize_url_has_pkce_state_and_offline_access() {
        let url = authorize_url(
            OAUTH_AUTH_URL,
            "client-123.apps.googleusercontent.com",
            "http://127.0.0.1:49152",
            TASKS_SCOPE,
            "state-abc",
            "challenge-xyz",
        )
        .unwrap();
        let query: std::collections::HashMap<String, String> = url.query_pairs().into_owned().collect();
        assert_eq!(query.get("client_id").map(String::as_str), Some("client-123.apps.googleusercontent.com"));
        assert_eq!(query.get("redirect_uri").map(String::as_str), Some("http://127.0.0.1:49152"));
        assert_eq!(query.get("response_type").map(String::as_str), Some("code"));
        assert_eq!(query.get("scope").map(String::as_str), Some(TASKS_SCOPE));
        assert_eq!(query.get("code_challenge_method").map(String::as_str), Some("S256"));
        assert_eq!(query.get("state").map(String::as_str), Some("state-abc"));
        assert_eq!(query.get("access_type").map(String::as_str), Some("offline"));
        assert_eq!(query.get("prompt").map(String::as_str), Some("consent"));
    }

    #[test]
    fn normalises_task_fields_and_truncates_long_text() {
        let raw: TaskRaw = serde_json::from_str(
            r#"{"id":"t1","title":"  Check invoice  ","notes":"Line one","due":"2026-12-18T00:00:00.000Z","status":"completed","updated":"2026-12-17T10:00:00.000Z","webViewLink":"https://tasks.google.com/task/t1"}"#,
        )
        .unwrap();
        let task = normalise_task(raw, "list-1").unwrap();
        assert_eq!(task.id, "t1");
        assert_eq!(task.list_id, "list-1");
        assert_eq!(task.title, "Check invoice");
        assert_eq!(task.due, Some(1_797_552_000_000));
        assert!(task.completed);
        assert_eq!(task.web_view_link.as_deref(), Some("https://tasks.google.com/task/t1"));

        let long = "word ".repeat(1000);
        let raw: TaskRaw =
            serde_json::from_value(serde_json::json!({"id":"t2","title": long, "notes": long})).unwrap();
        let task = normalise_task(raw, "list-1").unwrap();
        assert!(task.title.chars().count() <= MAX_TITLE_CHARS);
        assert!(task.notes.unwrap_or_default().chars().count() <= MAX_NOTES_CHARS);
    }
}
