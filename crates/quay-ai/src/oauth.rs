//! Sign in with ChatGPT: OAuth authorization code with PKCE and a loopback
//! redirect on 127.0.0.1.
//!
//! Following OpenAI's public guide for open-source apps: the first sign-in
//! sends `client_id=dynamic_agent_client` with an `agent_name_hint` and a
//! persistent per-host `ext_agent_host_id`; the callback returns the issued
//! `client_id`, which is kept for later sign-ins. The redirect path is
//! `/auth/callback` on a random port. Tokens are returned to the caller,
//! which stores them through `quay_platform::Secrets`.

use std::fmt;
use std::time::Duration;

use base64::Engine;
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use url::Url;
use uuid::Uuid;

use crate::error::AiError;

pub const CHATGPT_AUTHORIZE_URL: &str = "https://auth.openai.com/api/accounts/authorize";
pub const CHATGPT_TOKEN_URL: &str = "https://auth.openai.com/api/accounts/oauth/token";
pub const CHATGPT_RESOURCE: &str = "https://api.openai.com/v1";
pub const CHATGPT_SCOPES: &str =
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
pub const CHATGPT_DYNAMIC_CLIENT_ID: &str = "dynamic_agent_client";
pub const CHATGPT_APP_NAME: &str = "Quay";
pub const CHATGPT_REDIRECT_PATH: &str = "/auth/callback";
pub const CHATGPT_PLAN_SCOPE: &str = "chatgpt.tokens.use.direct";
/// The listener waits this long for the browser callback.
pub const CALLBACK_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// OAuth endpoints. Production uses OpenAI's; tests point at the mock.
#[derive(Debug, Clone)]
pub struct OAuthEndpoints {
    pub authorize_url: String,
    pub token_url: String,
    pub resource: String,
    pub scopes: String,
}

impl Default for OAuthEndpoints {
    fn default() -> Self {
        Self {
            authorize_url: CHATGPT_AUTHORIZE_URL.to_owned(),
            token_url: CHATGPT_TOKEN_URL.to_owned(),
            resource: CHATGPT_RESOURCE.to_owned(),
            scopes: CHATGPT_SCOPES.to_owned(),
        }
    }
}

/// A fresh per-host identifier, persisted before the first sign-in.
#[must_use]
pub fn new_host_id() -> String {
    format!("urn:uuid:{}", Uuid::new_v4())
}

/// Random URL-safe string for state, nonce and the PKCE verifier.
fn random_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

/// PKCE S256 challenge for a verifier: base64url(SHA-256(verifier)), no padding.
#[must_use]
pub fn pkce_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

/// A pending authorization attempt plus its open loopback listener.
pub struct PendingAuthorization {
    listener: Option<TcpListener>,
    pub state: String,
    pub nonce: String,
    pub code_verifier: String,
    pub code_challenge: String,
    pub redirect_uri: String,
    pub auth_url: String,
    pub initial: bool,
    pub endpoints: OAuthEndpoints,
}

impl fmt::Debug for PendingAuthorization {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PendingAuthorization")
            .field("redirect_uri", &self.redirect_uri)
            .field("initial", &self.initial)
            .finish_non_exhaustive()
    }
}

/// Starts an authorization attempt: binds a random loopback port, builds the
/// PKCE pair and returns the browser URL. The listener is owned by the
/// returned value and closes when it drops.
pub async fn begin_authorization(
    endpoints: OAuthEndpoints,
    host_id: &str,
    issued_client_id: Option<&str>,
    id_token_hint: Option<&str>,
    login_hint: Option<&str>,
) -> Result<PendingAuthorization, AiError> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| AiError::OAuth(format!("could not open the sign-in listener: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| AiError::OAuth(format!("could not read the sign-in port: {e}")))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}{CHATGPT_REDIRECT_PATH}");
    let state = random_token();
    let nonce = random_token();
    let code_verifier = random_token();
    let code_challenge = pkce_challenge(&code_verifier);
    let initial = issued_client_id.is_none();

    let mut url = Url::parse(&endpoints.authorize_url)
        .map_err(|e| AiError::OAuth(format!("invalid authorization URL: {e}")))?;
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("client_id", issued_client_id.unwrap_or(CHATGPT_DYNAMIC_CLIENT_ID));
        if initial {
            query.append_pair("agent_name_hint", CHATGPT_APP_NAME);
        }
        query.append_pair("ext_agent_host_id", host_id);
        if let Some(hint) = id_token_hint.filter(|hint| !hint.is_empty()) {
            query.append_pair("id_token_hint", hint);
        }
        if let Some(hint) = login_hint.filter(|hint| !hint.is_empty()) {
            query.append_pair("login_hint", hint);
        }
        query.append_pair("response_type", "code");
        query.append_pair("redirect_uri", &redirect_uri);
        query.append_pair("scope", &endpoints.scopes);
        query.append_pair("resource", &endpoints.resource);
        query.append_pair("state", &state);
        query.append_pair("nonce", &nonce);
        query.append_pair("code_challenge_method", "S256");
        query.append_pair("code_challenge", &code_challenge);
    }

    Ok(PendingAuthorization {
        listener: Some(listener),
        state,
        nonce,
        code_verifier,
        code_challenge,
        redirect_uri,
        auth_url: url.to_string(),
        initial,
        endpoints,
    })
}

impl PendingAuthorization {
    /// Waits for the browser callback on this attempt's loopback listener.
    /// The listener closes after the callback or timeout.
    pub async fn wait_for_callback(&mut self, timeout: Duration) -> Result<OAuthCallback, AiError> {
        let listener = self
            .listener
            .take()
            .ok_or_else(|| AiError::OAuth("this sign-in attempt has already finished".into()))?;
        wait_for_callback(listener, &self.state, timeout).await
    }
}

/// What the loopback callback returned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OAuthCallback {
    pub code: String,
    pub client_id: Option<String>,
    pub scope: Option<String>,
}

/// Waits for the browser to hit the loopback redirect, validates `state`
/// and `error`, then replies and closes the listener.
pub async fn wait_for_callback(
    listener: TcpListener,
    expected_state: &str,
    timeout: Duration,
) -> Result<OAuthCallback, AiError> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(AiError::OAuth("timed out waiting for the browser".into()));
        }
        let (mut socket, _) = tokio::time::timeout(remaining, listener.accept())
            .await
            .map_err(|_| AiError::OAuth("timed out waiting for the browser".into()))?
            .map_err(|e| AiError::OAuth(format!("callback listener failed: {e}")))?;
        let line = read_request_line(&mut socket).await.unwrap_or_default();
        let target = line.split_whitespace().nth(1).unwrap_or("");
        let Some((path, query)) = target.split_once('?') else {
            let _ = write_response(&mut socket, 404, "Not found").await;
            continue;
        };
        if path != CHATGPT_REDIRECT_PATH {
            let _ = write_response(&mut socket, 404, "Not found").await;
            continue;
        }
        // A callback arrived: the listener closes after this one response.
        let result = parse_callback(query, expected_state);
        match &result {
            Ok(_) => {
                let _ = write_response(
                    &mut socket,
                    200,
                    "Signed in. You can close this window and return to Quay.",
                )
                .await;
            }
            Err(_) => {
                let _ =
                    write_response(&mut socket, 400, "Sign-in failed. Return to Quay to try again.").await;
            }
        }
        return result;
    }
}

async fn read_request_line(socket: &mut TcpStream) -> Result<String, std::io::Error> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 512];
    loop {
        let n = socket.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() >= 16_384 {
            break;
        }
    }
    let text = String::from_utf8_lossy(&buf);
    Ok(text.lines().next().unwrap_or("").to_owned())
}

async fn write_response(socket: &mut TcpStream, status: u16, body: &str) -> Result<(), std::io::Error> {
    let reason = if status == 200 { "OK" } else { "Bad Request" };
    let body = format!(
        "<!doctype html><html lang=\"en-GB\"><head><meta charset=\"utf-8\"><title>Quay</title></head><body><p>{body}</p></body></html>"
    );
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    socket.write_all(response.as_bytes()).await?;
    socket.shutdown().await
}

/// Validates the callback query: `state` first, then OAuth `error`, then `code`.
pub fn parse_callback(query: &str, expected_state: &str) -> Result<OAuthCallback, AiError> {
    let mut map = std::collections::HashMap::new();
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        map.insert(key.into_owned(), value.into_owned());
    }
    if map.get("state").map(String::as_str) != Some(expected_state) {
        return Err(AiError::OAuth("the sign-in response did not match this attempt".into()));
    }
    if let Some(error) = map.get("error") {
        let description = map.get("error_description").map(String::as_str).unwrap_or("");
        if error == "access_denied" {
            return Err(AiError::OAuthDenied);
        }
        return Err(AiError::OAuth(if description.is_empty() {
            error.clone()
        } else {
            format!("{error}: {description}")
        }));
    }
    let code = map
        .get("code")
        .filter(|code| !code.is_empty())
        .cloned()
        .ok_or_else(|| AiError::OAuth("the sign-in response had no code".into()))?;
    Ok(OAuthCallback {
        code,
        client_id: map.get("client_id").filter(|id| !id.is_empty()).cloned(),
        scope: map.get("scope").filter(|scope| !scope.is_empty()).cloned(),
    })
}

/// Tokens returned by the token endpoint.
#[derive(Clone)]
pub struct OAuthTokens {
    pub access_token: SecretString,
    pub refresh_token: Option<SecretString>,
    pub id_token: Option<SecretString>,
    pub expires_in: u64,
    pub scopes: Vec<String>,
    pub client_id: String,
    pub email: Option<String>,
    pub subject: Option<String>,
}

impl fmt::Debug for OAuthTokens {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OAuthTokens")
            .field("expires_in", &self.expires_in)
            .field("scopes", &self.scopes)
            .field("client_id", &self.client_id)
            .field("has_refresh_token", &self.refresh_token.is_some())
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Deserialize)]
struct RawTokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    id_token: Option<String>,
    expires_in: Option<u64>,
    scope: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    error_description: Option<String>,
}

fn scopes_from(raw: &Option<String>) -> Vec<String> {
    raw.as_deref().unwrap_or("").split_whitespace().map(str::to_owned).collect()
}

async fn post_token(
    http: &reqwest::Client,
    token_url: &str,
    form: &[(&str, &str)],
) -> Result<RawTokenResponse, AiError> {
    let encoded =
        url::form_urlencoded::Serializer::new(String::new()).extend_pairs(form.iter().copied()).finish();
    let response = http
        .post(token_url)
        .header(reqwest::header::USER_AGENT, crate::provider::QUAY_USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/json")
        .header(reqwest::header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(encoded)
        .timeout(Duration::from_secs(25))
        .send()
        .await
        .map_err(|e| AiError::OAuth(format!("could not reach the token endpoint: {e}")))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let parsed: RawTokenResponse = serde_json::from_str(&text).map_err(|_| {
        AiError::OAuth(format!("the token endpoint returned an unexpected reply ({})", status.as_u16()))
    })?;
    if !status.is_success() {
        let code = parsed.error.clone().unwrap_or_default();
        let description = parsed.error_description.clone().unwrap_or_default();
        if code == "invalid_grant"
            || description.to_ascii_lowercase().contains("invalid_grant")
            || description.to_ascii_lowercase().contains("refresh token")
        {
            return Err(AiError::SignInRequired);
        }
        let message = if description.is_empty() { code } else { description };
        return Err(AiError::OAuth(if message.is_empty() {
            format!("token request failed ({})", status.as_u16())
        } else {
            message
        }));
    }
    Ok(parsed)
}

/// Exchanges the authorization code for tokens. For a first registration,
/// the issued `client_id` from the callback is required and returned.
pub async fn exchange_code(
    http: &reqwest::Client,
    pending: &PendingAuthorization,
    callback: &OAuthCallback,
    retained_client_id: Option<&str>,
) -> Result<OAuthTokens, AiError> {
    let client_id = match (callback.client_id.clone(), retained_client_id) {
        (Some(returned), Some(retained)) if returned != retained => {
            return Err(AiError::OAuth(
                "the sign-in returned a different client than this account's registration".into(),
            ));
        }
        (Some(returned), _) => returned,
        (None, Some(retained)) => retained.to_owned(),
        (None, None) => {
            return Err(AiError::OAuth("the sign-in did not return a client id".into()));
        }
    };
    if pending.initial && callback.client_id.is_none() {
        return Err(AiError::OAuth("registration did not return a client id".into()));
    }
    let raw = post_token(
        http,
        &pending.endpoints.token_url,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", &client_id),
            ("code", &callback.code),
            ("code_verifier", &pending.code_verifier),
            ("redirect_uri", &pending.redirect_uri),
            ("resource", &pending.endpoints.resource),
        ],
    )
    .await?;
    build_tokens(raw, client_id, pending, callback.scope.as_deref())
}

/// Refreshes an access token. The refresh token may rotate; callers replace
/// both tokens together.
pub async fn refresh_tokens(
    http: &reqwest::Client,
    endpoints: &OAuthEndpoints,
    client_id: &str,
    refresh_token: &SecretString,
) -> Result<OAuthTokens, AiError> {
    let raw = post_token(
        http,
        &endpoints.token_url,
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token.expose_secret()),
            ("client_id", client_id),
            ("resource", &endpoints.resource),
        ],
    )
    .await?;
    let Some(access_token) = raw.access_token.clone() else {
        return Err(AiError::SignInRequired);
    };
    let mut scopes = scopes_from(&raw.scope);
    if scopes.is_empty() {
        scopes = endpoints.scopes.split_whitespace().map(str::to_owned).collect();
    }
    if !scopes.iter().any(|scope| scope == CHATGPT_PLAN_SCOPE) {
        return Err(AiError::OAuth("this ChatGPT account does not allow plan use".into()));
    }
    let claims = raw.id_token.as_deref().and_then(id_token_claims).unwrap_or_default();
    Ok(OAuthTokens {
        access_token: SecretString::from(access_token),
        refresh_token: raw.refresh_token.filter(|t| !t.is_empty()).map(SecretString::from),
        id_token: raw.id_token.filter(|t| !t.is_empty()).map(SecretString::from),
        expires_in: raw.expires_in.unwrap_or(3600),
        scopes,
        client_id: client_id.to_owned(),
        email: claims.email,
        subject: claims.subject,
    })
}

fn build_tokens(
    raw: RawTokenResponse,
    client_id: String,
    pending: &PendingAuthorization,
    callback_scope: Option<&str>,
) -> Result<OAuthTokens, AiError> {
    let Some(access_token) = raw.access_token.clone() else {
        return Err(AiError::OAuth("the token response had no access token".into()));
    };
    let mut scopes = scopes_from(&raw.scope);
    if scopes.is_empty()
        && let Some(scope) = callback_scope
    {
        scopes = scope.split_whitespace().map(str::to_owned).collect();
    }
    if !scopes.iter().any(|scope| scope == CHATGPT_PLAN_SCOPE) {
        return Err(AiError::OAuth("ChatGPT plan use is not enabled for this account".into()));
    }
    let claims = raw.id_token.as_deref().and_then(id_token_claims).unwrap_or_default();
    // The nonce in the ID token must match this attempt when present.
    if let Some(nonce) = claims.nonce.as_deref()
        && nonce != pending.nonce
    {
        return Err(AiError::OAuth("the sign-in response did not match this attempt".into()));
    }
    Ok(OAuthTokens {
        access_token: SecretString::from(access_token),
        refresh_token: raw.refresh_token.filter(|t| !t.is_empty()).map(SecretString::from),
        id_token: raw.id_token.filter(|t| !t.is_empty()).map(SecretString::from),
        expires_in: raw.expires_in.unwrap_or(3600),
        scopes,
        client_id,
        email: claims.email,
        subject: claims.subject,
    })
}

/// Claims read from the ID token payload. The signature is verified by the
/// identity provider on the browser side; Quay reads the email and subject
/// for display and treats the token as an opaque hint.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IdTokenClaims {
    pub email: Option<String>,
    pub subject: Option<String>,
    pub nonce: Option<String>,
}

/// Decodes the payload segment of a JWT. Never used for authorization.
#[must_use]
pub fn id_token_claims(token: &str) -> Option<IdTokenClaims> {
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    Some(IdTokenClaims {
        email: value.get("email").and_then(serde_json::Value::as_str).map(str::to_owned),
        subject: value.get("sub").and_then(serde_json::Value::as_str).map(str::to_owned),
        nonce: value.get("nonce").and_then(serde_json::Value::as_str).map(str::to_owned),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_matches_rfc7636_vector() {
        // RFC 7636 appendix B.
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    async fn pending(issued: Option<&str>) -> PendingAuthorization {
        begin_authorization(OAuthEndpoints::default(), "urn:uuid:host-1", issued, None, None).await.unwrap()
    }

    #[tokio::test]
    async fn initial_url_uses_dynamic_client_host_pkce_and_loopback() {
        let p = pending(None).await;
        let url = Url::parse(&p.auth_url).unwrap();
        let params: std::collections::HashMap<String, String> =
            url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
        assert_eq!(url.origin().ascii_serialization(), "https://auth.openai.com");
        assert_eq!(url.path(), "/api/accounts/authorize");
        assert_eq!(params["client_id"], "dynamic_agent_client");
        assert_eq!(params["agent_name_hint"], "Quay");
        assert_eq!(params["ext_agent_host_id"], "urn:uuid:host-1");
        assert_eq!(params["response_type"], "code");
        assert_eq!(params["code_challenge_method"], "S256");
        assert_eq!(params["code_challenge"], pkce_challenge(&p.code_verifier));
        assert_eq!(params["resource"], "https://api.openai.com/v1");
        assert!(params["scope"].contains("chatgpt.tokens.use.direct"));
        assert!(params["scope"].contains("offline_access"));
        assert!(p.redirect_uri.starts_with("http://127.0.0.1:"));
        assert!(p.redirect_uri.ends_with("/auth/callback"));
        assert_eq!(params["redirect_uri"], p.redirect_uri);
        assert_eq!(params["state"], p.state);
        assert_eq!(params["nonce"], p.nonce);
        assert_ne!(p.state, p.nonce);
    }

    #[tokio::test]
    async fn returning_url_uses_issued_client_without_agent_hint() {
        let p = begin_authorization(
            OAuthEndpoints::default(),
            "urn:uuid:host-1",
            Some("oaiapp_abc"),
            Some("id-token"),
            Some("user@example.com"),
        )
        .await
        .unwrap();
        let url = Url::parse(&p.auth_url).unwrap();
        let params: std::collections::HashMap<String, String> =
            url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
        assert_eq!(params["client_id"], "oaiapp_abc");
        assert!(!params.contains_key("agent_name_hint"));
        assert_eq!(params["id_token_hint"], "id-token");
        assert_eq!(params["login_hint"], "user@example.com");
        assert!(!p.initial);
    }

    #[test]
    fn callback_validates_state_before_code_and_handles_denial() {
        let ok = parse_callback("code=abc&state=s1&client_id=oaiapp_1&scope=openid", "s1").unwrap();
        assert_eq!(ok.code, "abc");
        assert_eq!(ok.client_id.as_deref(), Some("oaiapp_1"));
        assert!(matches!(parse_callback("code=abc&state=wrong", "s1"), Err(AiError::OAuth(_))));
        assert!(matches!(parse_callback("error=access_denied&state=s1", "s1"), Err(AiError::OAuthDenied)));
        assert!(matches!(parse_callback("error=access_denied&state=no", "s1"), Err(AiError::OAuth(_))));
        assert!(matches!(parse_callback("state=s1", "s1"), Err(AiError::OAuth(_))));
    }

    #[test]
    fn id_token_claims_are_decoded() {
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(r#"{"sub":"user-1","email":"sam@example.com","nonce":"n-1"}"#);
        let token = format!("h.{payload}.sig");
        let claims = id_token_claims(&token).unwrap();
        assert_eq!(claims.subject.as_deref(), Some("user-1"));
        assert_eq!(claims.email.as_deref(), Some("sam@example.com"));
        assert_eq!(claims.nonce.as_deref(), Some("n-1"));
        assert!(id_token_claims("garbage").is_none());
    }

    #[tokio::test]
    async fn loopback_listener_times_out() {
        let mut p = pending(None).await;
        let result = p.wait_for_callback(Duration::from_millis(40)).await;
        assert!(matches!(result, Err(AiError::OAuth(_))));
    }
}
