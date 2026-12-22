//! One provider trait with two wire formats: Chat Completions and Responses.
//!
//! Every provider takes its base URL in its constructor. The production URLs
//! are constants; tests point the same clients at the mock server.

use std::fmt;
use std::time::Duration;

use futures::StreamExt;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue, RETRY_AFTER, USER_AGENT};
use reqwest::{Client, RequestBuilder};
use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use specta::Type;
use tokio_util::sync::CancellationToken;

use crate::error::AiError;
use crate::settings::ProviderKind;

/// Quay's own User-Agent. OpenCode asks clients to identify themselves
/// rather than using a generic HTTP-library name.
pub const QUAY_USER_AGENT: &str = concat!("Quay/", env!("CARGO_PKG_VERSION"));

pub const CHATGPT_BASE_URL: &str = "https://api.openai.com/v1";
pub const OPENCODE_GO_BASE_URL: &str = "https://opencode.ai/inference/go";
pub const OPENCODE_ZEN_BASE_URL: &str = "https://opencode.ai/inference";

/// Longest `Retry-After` Quay will wait and retry in place, in seconds.
pub const MAX_RETRY_WAIT_SECS: u64 = 60;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// The two wire formats.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WireFormat {
    ChatCompletions,
    Responses,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    System,
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: Role,
    pub content: String,
}

impl ChatMessage {
    #[must_use]
    pub fn system(content: impl Into<String>) -> Self {
        Self { role: Role::System, content: content.into() }
    }

    #[must_use]
    pub fn user(content: impl Into<String>) -> Self {
        Self { role: Role::User, content: content.into() }
    }

    #[must_use]
    pub fn assistant(content: impl Into<String>) -> Self {
        Self { role: Role::Assistant, content: content.into() }
    }
}

/// A generation request. `messages` is always the full history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatRequest {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    /// Stable per conversation; sent as `x-opencode-session` to OpenCode.
    pub session_id: String,
}

/// The common provider interface.
pub trait Provider: Send + Sync + fmt::Debug {
    fn kind(&self) -> ProviderKind;
    fn wire(&self) -> WireFormat;
    /// Full URL for chat generation.
    fn chat_url(&self) -> String;
    /// Headers for a request. `session_id` is the conversation's stable id.
    fn headers(&self, session_id: &str) -> Result<HeaderMap, AiError>;
    /// Applies the provider's auth to `req` (already has the headers).
    fn authorize(&self, req: RequestBuilder) -> RequestBuilder {
        req
    }
}

/// Shared request builder headers: UA, content type, SSE accept.
fn base_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, HeaderValue::from_static(QUAY_USER_AGENT));
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
    headers
}

fn bearer_headers(token: &SecretString) -> Result<HeaderMap, AiError> {
    let mut headers = base_headers();
    let value = HeaderValue::from_str(&format!("Bearer {}", token.expose_secret()))
        .map_err(|_| AiError::InvalidInput("The AI key contains characters that aren't allowed".into()))?;
    let mut value = value;
    value.set_sensitive(true);
    headers.insert(AUTHORIZATION, value);
    Ok(headers)
}

/// The ChatGPT plan's Responses endpoint.
#[derive(Clone)]
pub struct ChatGptProvider {
    base_url: String,
    access_token: SecretString,
}

impl fmt::Debug for ChatGptProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ChatGptProvider").field("base_url", &self.base_url).finish_non_exhaustive()
    }
}

impl ChatGptProvider {
    pub fn new(base_url: &str, access_token: SecretString) -> Result<Self, AiError> {
        let base = base_url.trim().trim_end_matches('/').to_owned();
        validate_url(&base)?;
        Ok(Self { base_url: base, access_token })
    }
}

impl Provider for ChatGptProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::ChatGpt
    }

    fn wire(&self) -> WireFormat {
        WireFormat::Responses
    }

    fn chat_url(&self) -> String {
        format!("{}/responses", self.base_url)
    }

    fn headers(&self, _session_id: &str) -> Result<HeaderMap, AiError> {
        bearer_headers(&self.access_token)
    }
}

/// OpenCode Go and Zen, and any other OpenAI-compatible endpoint. All three
/// speak Chat Completions.
#[derive(Clone)]
pub struct OpenAiCompatibleProvider {
    kind: ProviderKind,
    base_url: String,
    api_key: Option<SecretString>,
    /// OpenCode wants Quay's own UA and a stable session header.
    opencode: bool,
}

impl fmt::Debug for OpenAiCompatibleProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OpenAiCompatibleProvider")
            .field("kind", &self.kind)
            .field("base_url", &self.base_url)
            .field("has_key", &self.api_key.is_some())
            .finish()
    }
}

impl OpenAiCompatibleProvider {
    pub fn new(kind: ProviderKind, base_url: &str, api_key: Option<SecretString>) -> Result<Self, AiError> {
        if matches!(kind, ProviderKind::ChatGpt) {
            return Err(AiError::InvalidInput("ChatGPT uses its own provider".into()));
        }
        let base = base_url.trim().trim_end_matches('/').to_owned();
        validate_url(&base)?;
        let opencode = matches!(kind, ProviderKind::OpenCodeGo | ProviderKind::OpenCodeZen);
        Ok(Self { kind, base_url: base, api_key, opencode })
    }

    /// Base URL for a kind in production, or the custom endpoint's URL.
    pub fn base_url(&self) -> &str {
        &self.base_url
    }
}

impl Provider for OpenAiCompatibleProvider {
    fn kind(&self) -> ProviderKind {
        self.kind
    }

    fn wire(&self) -> WireFormat {
        WireFormat::ChatCompletions
    }

    fn chat_url(&self) -> String {
        match self.kind {
            ProviderKind::OpenCodeGo | ProviderKind::OpenCodeZen => {
                format!("{}/openai/v1/chat/completions", self.base_url)
            }
            ProviderKind::Other | ProviderKind::ChatGpt => {
                format!("{}/chat/completions", self.base_url)
            }
        }
    }

    fn headers(&self, session_id: &str) -> Result<HeaderMap, AiError> {
        let mut headers = match &self.api_key {
            Some(key) => bearer_headers(key)?,
            None => base_headers(),
        };
        if self.opencode && !session_id.trim().is_empty() {
            let value = HeaderValue::from_str(session_id.trim())
                .map_err(|_| AiError::InvalidInput("Invalid AI conversation id".into()))?;
            headers.insert("x-opencode-session", value);
        }
        Ok(headers)
    }
}

fn validate_url(raw: &str) -> Result<(), AiError> {
    if raw.trim().is_empty() {
        return Err(AiError::InvalidInput("Enter the AI provider's base URL".into()));
    }
    let url =
        url::Url::parse(raw).map_err(|_| AiError::InvalidInput("That isn't a valid base URL".into()))?;
    match url.scheme() {
        "http" | "https" if url.host_str().is_some() => Ok(()),
        _ => Err(AiError::InvalidInput("The base URL must start with https:// or http://".into())),
    }
}

/// Builds the JSON body for the given wire format and full history.
#[must_use]
pub fn chat_body(wire: WireFormat, request: &ChatRequest) -> Value {
    match wire {
        WireFormat::ChatCompletions => json!({
            "model": request.model,
            "stream": true,
            "messages": request.messages.iter().map(|message| json!({
                "role": role_name(message.role),
                "content": message.content,
            })).collect::<Vec<_>>(),
        }),
        WireFormat::Responses => {
            // The ChatGPT plan asks for full history, `store: false`, `stream: true`,
            // and no temperature or output-token limits.
            let input: Vec<Value> = request
                .messages
                .iter()
                .map(|message| {
                    let text_type =
                        if message.role == Role::Assistant { "output_text" } else { "input_text" };
                    json!({
                        "type": "message",
                        "role": role_name(message.role),
                        "content": [{ "type": text_type, "text": message.content }],
                    })
                })
                .collect();
            json!({
                "model": request.model,
                "input": input,
                "store": false,
                "stream": true,
            })
        }
    }
}

fn role_name(role: Role) -> &'static str {
    match role {
        Role::System => "system",
        Role::User => "user",
        Role::Assistant => "assistant",
    }
}

/// One server-sent event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: String,
}

/// Incremental server-sent-event parser. Chunks may split anywhere.
#[derive(Debug, Default)]
pub struct SseDecoder {
    buf: String,
}

impl SseDecoder {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &str) -> Vec<SseEvent> {
        self.buf.push_str(chunk);
        let mut out = Vec::new();
        while let Some((index, len)) = find_boundary(&self.buf) {
            let raw: String = self.buf.drain(..index + len).take(index).collect();
            if let Some(event) = parse_event(&raw) {
                out.push(event);
            }
        }
        out
    }

    /// Flushes a final event without a trailing blank line.
    pub fn finish(&mut self) -> Option<SseEvent> {
        if self.buf.trim().is_empty() {
            self.buf.clear();
            return None;
        }
        let raw = std::mem::take(&mut self.buf);
        parse_event(&raw)
    }
}

fn find_boundary(buf: &str) -> Option<(usize, usize)> {
    let bytes = buf.as_bytes();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'\n' && bytes[i + 1] == b'\n' {
            return Some((i, 2));
        }
        if bytes[i] == b'\r' && bytes[i + 1] == b'\r' {
            return Some((i, 2));
        }
        if i + 3 < bytes.len()
            && bytes[i] == b'\r'
            && bytes[i + 1] == b'\n'
            && bytes[i + 2] == b'\r'
            && bytes[i + 3] == b'\n'
        {
            return Some((i, 4));
        }
        i += 1;
    }
    None
}

fn parse_event(raw: &str) -> Option<SseEvent> {
    let mut event = None;
    let mut data: Vec<&str> = Vec::new();
    for line in raw.split(['\n', '\r']) {
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        let (field, value) = match line.split_once(':') {
            Some((field, value)) => (field, value.strip_prefix(' ').unwrap_or(value)),
            None => (line, ""),
        };
        match field {
            "event" => event = Some(value.to_owned()),
            "data" => data.push(value),
            _ => {}
        }
    }
    if data.is_empty() {
        return None;
    }
    Some(SseEvent { event, data: data.join("\n") })
}

/// What one SSE event means for a stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireEvent {
    Delta(String),
    Completed { text: Option<String> },
    Failed(String),
}

/// Decodes SSE events for one wire format.
#[derive(Debug, Clone)]
pub struct StreamParser {
    wire: WireFormat,
}

impl StreamParser {
    #[must_use]
    pub fn new(wire: WireFormat) -> Self {
        Self { wire }
    }

    pub fn decode(&self, event: &SseEvent) -> Result<Option<WireEvent>, AiError> {
        let data = event.data.trim();
        if data.is_empty() {
            return Ok(None);
        }
        match self.wire {
            WireFormat::ChatCompletions => self.decode_chat(data),
            WireFormat::Responses => self.decode_responses(data),
        }
    }

    fn decode_chat(&self, data: &str) -> Result<Option<WireEvent>, AiError> {
        if data == "[DONE]" {
            return Ok(Some(WireEvent::Completed { text: None }));
        }
        let value: Value = serde_json::from_str(data)?;
        if let Some(error) = value.get("error").filter(|e| !e.is_null()) {
            return Ok(Some(WireEvent::Failed(error_message(error))));
        }
        let choice = value.pointer("/choices/0");
        let Some(choice) = choice else {
            return Ok(None);
        };
        if let Some(delta) = choice.pointer("/delta/content").and_then(Value::as_str)
            && !delta.is_empty()
        {
            return Ok(Some(WireEvent::Delta(delta.to_owned())));
        }
        if choice.get("finish_reason").is_some_and(|reason| !reason.is_null()) {
            return Ok(Some(WireEvent::Completed { text: None }));
        }
        Ok(None)
    }

    fn decode_responses(&self, data: &str) -> Result<Option<WireEvent>, AiError> {
        let value: Value = serde_json::from_str(data)?;
        let kind = value.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "response.output_text.delta" => {
                let delta = value.get("delta").and_then(Value::as_str).unwrap_or("");
                Ok(if delta.is_empty() { None } else { Some(WireEvent::Delta(delta.to_owned())) })
            }
            "response.completed" | "response.incomplete" => {
                let text = value.pointer("/response/output").and_then(extract_output_text);
                Ok(Some(WireEvent::Completed { text }))
            }
            "response.failed" | "error" => {
                let message = value
                    .pointer("/response/error/message")
                    .or_else(|| value.pointer("/error/message"))
                    .or_else(|| value.pointer("/message"))
                    .and_then(Value::as_str)
                    .unwrap_or("The AI provider failed to respond");
                Ok(Some(WireEvent::Failed(message.to_owned())))
            }
            _ => Ok(None),
        }
    }
}

fn error_message(error: &Value) -> String {
    error
        .get("message")
        .or_else(|| error.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("The AI provider failed to respond")
        .to_owned()
}

fn extract_output_text(output: &Value) -> Option<String> {
    let mut out = String::new();
    for item in output.as_array()? {
        let content = item.get("content").and_then(Value::as_array)?;
        for part in content {
            if let Some(text) = part.get("text").and_then(Value::as_str) {
                out.push_str(text);
            }
        }
    }
    Some(out)
}

/// The shared HTTP client for AI endpoints.
#[derive(Debug, Clone)]
pub struct AiHttp {
    client: Client,
}

impl AiHttp {
    pub fn new() -> Result<Self, AiError> {
        let client = Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .pool_idle_timeout(Duration::from_secs(90))
            .build()?;
        Ok(Self { client })
    }

    #[must_use]
    pub fn client(&self) -> &Client {
        &self.client
    }

    /// Streams one chat completion, calling `on_delta` for each text chunk.
    /// Retries at most once on 429 when `Retry-After` asks for a wait of up
    /// to [`MAX_RETRY_WAIT_SECS`]. Never retries anything else.
    pub async fn stream_chat(
        &self,
        provider: &dyn Provider,
        request: &ChatRequest,
        cancel: &CancellationToken,
        mut on_delta: impl FnMut(&str),
    ) -> Result<String, AiError> {
        let headers = provider.headers(&request.session_id)?;
        let body = chat_body(provider.wire(), request);
        let mut attempt = 0u32;
        loop {
            let mut req = self.client.post(provider.chat_url()).headers(headers.clone()).json(&body);
            req = provider.authorize(req);
            let response = tokio::select! {
                biased;
                () = cancel.cancelled() => return Err(AiError::Cancelled),
                result = req.send() => result?,
            };
            let status = response.status();
            if status.is_success() {
                return self.read_stream(provider.wire(), response, cancel, &mut on_delta).await;
            }
            let retry_after = parse_retry_after(response.headers());
            let text = tokio::select! {
                biased;
                () = cancel.cancelled() => return Err(AiError::Cancelled),
                body = response.text() => body.unwrap_or_default(),
            };
            if status.as_u16() == 429 {
                if attempt == 0
                    && let Some(secs) = retry_after
                    && secs <= MAX_RETRY_WAIT_SECS
                {
                    attempt = 1;
                    tracing::warn!(secs, "AI rate limit, waiting before one retry");
                    tokio::select! {
                        biased;
                        () = cancel.cancelled() => return Err(AiError::Cancelled),
                        () = tokio::time::sleep(Duration::from_secs(secs)) => {}
                    }
                    continue;
                }
                return Err(AiError::RateLimited { retry_after });
            }
            return Err(AiError::from_status(status.as_u16(), &text, retry_after));
        }
    }

    async fn read_stream(
        &self,
        wire: WireFormat,
        response: reqwest::Response,
        cancel: &CancellationToken,
        on_delta: &mut impl FnMut(&str),
    ) -> Result<String, AiError> {
        let mut stream = response.bytes_stream();
        let mut sse = SseDecoder::new();
        let parser = StreamParser::new(wire);
        let mut utf8 = Utf8Buffer::default();
        let mut text = String::new();
        let mut completed = false;
        while let Some(chunk) = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(AiError::Cancelled),
            next = stream.next() => next,
        } {
            let chunk = chunk?;
            let decoded = utf8.push(&chunk);
            let events = sse.push(&decoded);
            for event in events {
                if let Some(wire_event) = parser.decode(&event)? {
                    match wire_event {
                        WireEvent::Delta(delta) => {
                            text.push_str(&delta);
                            on_delta(&delta);
                        }
                        WireEvent::Completed { text: Some(full) } => {
                            if text.is_empty() && !full.is_empty() {
                                text.push_str(&full);
                                on_delta(&full);
                            }
                            completed = true;
                        }
                        WireEvent::Completed { text: None } => {
                            completed = true;
                        }
                        WireEvent::Failed(message) => {
                            return Err(AiError::InvalidResponse(message));
                        }
                    }
                }
            }
            if completed {
                break;
            }
        }
        if !completed
            && let Some(event) = sse.finish()
            && let Some(wire_event) = parser.decode(&event)?
            && let WireEvent::Delta(delta) = wire_event
        {
            text.push_str(&delta);
            on_delta(&delta);
        }
        if text.trim().is_empty() {
            return Err(AiError::InvalidResponse("The response was empty".into()));
        }
        Ok(text)
    }

    /// Fetches the model list for a provider. Zen hides zero-priced models.
    pub async fn list_models(
        &self,
        kind: ProviderKind,
        base_url: &str,
        key: Option<&SecretString>,
    ) -> Result<Vec<ModelOption>, AiError> {
        let url = match kind {
            ProviderKind::OpenCodeGo | ProviderKind::OpenCodeZen => {
                format!("{}/v1/models", base_url.trim_end_matches('/'))
            }
            ProviderKind::Other => format!("{}/models", base_url.trim_end_matches('/')),
            ProviderKind::ChatGpt => return Ok(Vec::new()),
        };
        let mut headers = HeaderMap::new();
        headers.insert(USER_AGENT, HeaderValue::from_static(QUAY_USER_AGENT));
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        if let Some(key) = key {
            let mut value =
                HeaderValue::from_str(&format!("Bearer {}", key.expose_secret())).map_err(|_| {
                    AiError::InvalidInput("The AI key contains characters that aren't allowed".into())
                })?;
            value.set_sensitive(true);
            headers.insert(AUTHORIZATION, value);
        }
        let response = self.client.get(&url).headers(headers).timeout(Duration::from_secs(20)).send().await?;
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(AiError::from_status(status.as_u16(), &text, None));
        }
        parse_models(&text, kind == ProviderKind::OpenCodeZen)
    }

    /// Fetches OpenCode Go usage meters.
    pub async fn opencode_go_usage(&self, base_url: &str, key: &SecretString) -> Result<GoUsage, AiError> {
        let url = format!("{}/v1/usage", base_url.trim_end_matches('/'));
        let mut headers = HeaderMap::new();
        headers.insert(USER_AGENT, HeaderValue::from_static(QUAY_USER_AGENT));
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        let mut auth = HeaderValue::from_str(&format!("Bearer {}", key.expose_secret())).map_err(|_| {
            AiError::InvalidInput("The AI key contains characters that aren't allowed".into())
        })?;
        auth.set_sensitive(true);
        headers.insert(AUTHORIZATION, auth);
        let response = self.client.get(&url).headers(headers).timeout(Duration::from_secs(20)).send().await?;
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(AiError::from_status(status.as_u16(), &text, None));
        }
        parse_go_usage(&text)
    }
}

/// One selectable model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ModelOption {
    pub id: String,
    pub name: String,
}

/// One OpenCode Go usage meter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UsageMeter {
    /// `ok` or `rate-limited`.
    pub status: String,
    /// Whole percentage from 0 to 100.
    pub percent: u8,
    /// ISO 8601 reset time.
    pub resets_at: String,
}

/// OpenCode Go's three usage limits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GoUsage {
    /// The 5-hour rolling window.
    pub rolling: UsageMeter,
    pub weekly: UsageMeter,
    pub monthly: UsageMeter,
}

fn parse_models(text: &str, hide_free: bool) -> Result<Vec<ModelOption>, AiError> {
    let value: Value = serde_json::from_str(text)?;
    let data = value
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| AiError::InvalidResponse("Model list is missing data".into()))?;
    let mut models = Vec::new();
    for entry in data {
        let Some(id) = entry.get("id").and_then(Value::as_str).filter(|id| !id.trim().is_empty()) else {
            continue;
        };
        if hide_free && is_zero_priced(entry) {
            continue;
        }
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.trim().is_empty())
            .unwrap_or(id)
            .to_owned();
        models.push(ModelOption { id: id.to_owned(), name });
    }
    models
        .sort_by(|a, b| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()).then(a.id.cmp(&b.id)));
    Ok(models)
}

/// True when a model's pricing/cost object exists and every number in it is zero.
fn is_zero_priced(entry: &Value) -> bool {
    for key in ["pricing", "cost", "price"] {
        if let Some(object) = entry.get(key).and_then(Value::as_object) {
            let mut saw_number = false;
            let mut all_zero = true;
            for value in object.values() {
                let number = match value {
                    Value::Number(n) => n.as_f64(),
                    Value::String(s) => s.trim().parse::<f64>().ok(),
                    _ => None,
                };
                if let Some(n) = number {
                    saw_number = true;
                    if n != 0.0 {
                        all_zero = false;
                    }
                }
            }
            if saw_number && all_zero {
                return true;
            }
        }
    }
    false
}

fn parse_go_usage(text: &str) -> Result<GoUsage, AiError> {
    let value: Value = serde_json::from_str(text)?;
    let usage = value.get("usage").unwrap_or(&value);
    let meter = |name: &str| -> Result<UsageMeter, AiError> {
        let node =
            usage.get(name).ok_or_else(|| AiError::InvalidResponse(format!("Usage is missing {name}")))?;
        let status = node.get("status").and_then(Value::as_str).unwrap_or("ok").to_owned();
        let percent = node.get("percent").and_then(Value::as_f64).unwrap_or(0.0);
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let percent = percent.round().clamp(0.0, 100.0) as u8;
        let resets_at = node.get("resetsAt").and_then(Value::as_str).unwrap_or("").to_owned();
        Ok(UsageMeter { status, percent, resets_at })
    };
    Ok(GoUsage { rolling: meter("rolling")?, weekly: meter("weekly")?, monthly: meter("monthly")? })
}

fn parse_retry_after(headers: &HeaderMap) -> Option<u64> {
    let value = headers.get(RETRY_AFTER)?.to_str().ok()?.trim();
    value.parse::<u64>().ok()
}

/// Converts raw HTTP chunks to UTF-8 text without splitting characters.
#[derive(Debug, Default)]
struct Utf8Buffer {
    pending: Vec<u8>,
}

impl Utf8Buffer {
    fn push(&mut self, chunk: &[u8]) -> String {
        self.pending.extend_from_slice(chunk);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(text) => {
                    out.push_str(text);
                    self.pending.clear();
                    break;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    if valid > 0 {
                        out.push_str(&String::from_utf8_lossy(&self.pending[..valid]));
                    }
                    match error.error_len() {
                        Some(invalid) => {
                            out.push('\u{fffd}');
                            self.pending.drain(..valid + invalid);
                        }
                        None => {
                            self.pending.drain(..valid);
                            break;
                        }
                    }
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> ChatRequest {
        ChatRequest {
            model: "glm-5.3".into(),
            messages: vec![
                ChatMessage::system("You help a support desk."),
                ChatMessage::user("Hello [Person 1]"),
                ChatMessage::assistant("Hi"),
                ChatMessage::user("Next"),
            ],
            session_id: "quay-HAL-1".into(),
        }
    }

    #[test]
    fn chat_completions_body_has_full_history_and_streams() {
        let body = chat_body(WireFormat::ChatCompletions, &request());
        assert_eq!(body["model"], "glm-5.3");
        assert_eq!(body["stream"], true);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 4);
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(messages[1]["content"], "Hello [Person 1]");
        assert_eq!(messages[2]["role"], "assistant");
        assert!(body.get("temperature").is_none());
        assert!(body.get("max_tokens").is_none());
    }

    #[test]
    fn responses_body_is_stateless_streaming_full_history_no_limits() {
        let body = chat_body(WireFormat::Responses, &request());
        assert_eq!(body["model"], "glm-5.3");
        assert_eq!(body["store"], false);
        assert_eq!(body["stream"], true);
        assert!(body.get("temperature").is_none());
        assert!(body.get("max_output_tokens").is_none());
        assert!(body.get("max_tokens").is_none());
        let input = body["input"].as_array().unwrap();
        assert_eq!(input.len(), 4);
        assert_eq!(input[0]["role"], "system");
        assert_eq!(input[0]["content"][0]["type"], "input_text");
        assert_eq!(input[2]["role"], "assistant");
        assert_eq!(input[2]["content"][0]["type"], "output_text");
        assert_eq!(input[3]["content"][0]["text"], "Next");
    }

    #[test]
    fn opencode_headers_carry_own_ua_session_and_bearer_key() {
        let p = OpenAiCompatibleProvider::new(
            ProviderKind::OpenCodeGo,
            OPENCODE_GO_BASE_URL,
            Some(SecretString::from("oc_sk_test")),
        )
        .unwrap();
        assert_eq!(p.chat_url(), "https://opencode.ai/inference/go/openai/v1/chat/completions");
        let h = p.headers("quay-HAL-482").unwrap();
        assert_eq!(h[USER_AGENT], QUAY_USER_AGENT);
        assert_eq!(h["x-opencode-session"], "quay-HAL-482");
        assert_eq!(h[AUTHORIZATION], "Bearer oc_sk_test");
    }

    #[test]
    fn chatgpt_provider_uses_responses_without_session_header() {
        let p = ChatGptProvider::new(CHATGPT_BASE_URL, SecretString::from("tok")).unwrap();
        assert_eq!(p.wire(), WireFormat::Responses);
        assert_eq!(p.chat_url(), "https://api.openai.com/v1/responses");
        let h = p.headers("quay-HAL-1").unwrap();
        assert!(h.get("x-opencode-session").is_none());
        assert_eq!(h[USER_AGENT], QUAY_USER_AGENT);
    }

    #[test]
    fn sse_decoder_handles_split_chunks_and_multiline_data() {
        let mut d = SseDecoder::new();
        let first = d.push("event: response.output_text.delta\ndata: {\"type\":\"resp");
        assert!(first.is_empty());
        let second = d.push("onse.output_text.delta\",\"delta\":\"hi\"}\n\ndata: [DO");
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].event.as_deref(), Some("response.output_text.delta"));
        let third = d.push("NE]\n\n");
        assert_eq!(third.len(), 1);
        assert_eq!(third[0].data, "[DONE]");

        let mut multi = SseDecoder::new();
        let events = multi.push("data: line one\ndata: line two\n\n");
        assert_eq!(events[0].data, "line one\nline two");
    }

    #[test]
    fn stream_parser_decodes_chat_completions_deltas_and_errors() {
        let parser = StreamParser::new(WireFormat::ChatCompletions);
        let delta = SseEvent {
            event: None,
            data: r#"{"choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}"#.into(),
        };
        assert_eq!(parser.decode(&delta).unwrap(), Some(WireEvent::Delta("Hello".into())));
        let done = SseEvent { event: None, data: "[DONE]".into() };
        assert_eq!(parser.decode(&done).unwrap(), Some(WireEvent::Completed { text: None }));
        let err = SseEvent { event: None, data: r#"{"error":{"message":"bad thing"}}"#.into() };
        assert_eq!(parser.decode(&err).unwrap(), Some(WireEvent::Failed("bad thing".into())));
        // A chunk with only a role delta produces nothing.
        let role = SseEvent { event: None, data: r#"{"choices":[{"delta":{"role":"assistant"}}]}"#.into() };
        assert_eq!(parser.decode(&role).unwrap(), None);
    }

    #[test]
    fn stream_parser_decodes_responses_events_with_fallback_text() {
        let parser = StreamParser::new(WireFormat::Responses);
        let delta = SseEvent {
            event: Some("response.output_text.delta".into()),
            data: r#"{"type":"response.output_text.delta","delta":"Hi "}"#.into(),
        };
        assert_eq!(parser.decode(&delta).unwrap(), Some(WireEvent::Delta("Hi ".into())));
        let done = SseEvent {
            event: Some("response.completed".into()),
            data: r#"{"type":"response.completed","response":{"output":[{"content":[{"type":"output_text","text":"Full"}]}]}}"#.into(),
        };
        assert_eq!(parser.decode(&done).unwrap(), Some(WireEvent::Completed { text: Some("Full".into()) }));
        let failed = SseEvent {
            event: Some("response.failed".into()),
            data: r#"{"type":"response.failed","response":{"error":{"message":"no plan"}}}"#.into(),
        };
        assert_eq!(parser.decode(&failed).unwrap(), Some(WireEvent::Failed("no plan".into())));
        let ping = SseEvent { event: None, data: r#"{"type":"response.created"}"#.into() };
        assert_eq!(parser.decode(&ping).unwrap(), None);
    }

    #[test]
    fn zen_hides_zero_priced_models_and_sorts_by_name() {
        let raw = r#"{"data":[
            {"id":"gpt-6-luna","name":"GPT 6 Luna","pricing":{"prompt":"2.5","completion":"15"}},
            {"id":"big-pickle","name":"Big Pickle","pricing":{"prompt":"0","completion":"0"}},
            {"id":"claude-haiku-5-5","name":"Claude Haiku 5.5"},
            {"id":"free-cost","name":"Free Cost","cost":{"input":0,"output":0}}
        ]}"#;
        let zen = parse_models(raw, true).unwrap();
        assert_eq!(zen.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["claude-haiku-5-5", "gpt-6-luna"]);
        let all = parse_models(raw, false).unwrap();
        assert_eq!(all.len(), 4);
    }

    #[test]
    fn go_usage_parses_meters_and_clamps_percent() {
        let raw = r#"{"usage":{
            "rolling":{"status":"ok","percent":12,"resetsAt":"2026-12-18T18:40:00.000Z"},
            "weekly":{"status":"rate-limited","percent":140,"resetsAt":"2026-12-21T00:00:00.000Z"},
            "monthly":{"status":"ok","percent":18.4,"resetsAt":"2026-12-31T00:00:00.000Z"}
        }}"#;
        let usage = parse_go_usage(raw).unwrap();
        assert_eq!(usage.rolling.percent, 12);
        assert_eq!(usage.rolling.resets_at, "2026-12-18T18:40:00.000Z");
        assert_eq!(usage.weekly.percent, 100);
        assert_eq!(usage.weekly.status, "rate-limited");
        assert_eq!(usage.monthly.percent, 18);
    }

    #[test]
    fn error_statuses_become_plain_words() {
        assert!(matches!(AiError::from_status(401, "", None), AiError::Unauthorized));
        assert!(matches!(AiError::from_status(404, "", None), AiError::ModelNotFound));
        assert!(matches!(
            AiError::from_status(429, "", Some(30)),
            AiError::RateLimited { retry_after: Some(30) }
        ));
        assert_eq!(
            AiError::from_status(403, r#"{"error":{"message":"OpenCode Go subscription required."}}"#, None)
                .plain(),
            "Your OpenCode Go subscription is not active."
        );
        assert!(AiError::from_status(403, "usage limit reached", None).plain().contains("allowance"));
        assert_eq!(
            AiError::from_status(400, r#"{"error":{"message":"model not found"}}"#, None),
            AiError::ModelNotFound
        );
        assert_eq!(AiError::Unreachable("x".into()).plain(), "Can't reach the AI provider.");
        assert_eq!(
            AiError::RateLimited { retry_after: Some(15) }.plain(),
            "Rate limited. Try again in 15 seconds."
        );
    }

    #[test]
    fn retry_after_reads_whole_seconds() {
        let mut headers = HeaderMap::new();
        headers.insert(RETRY_AFTER, HeaderValue::from_static("5"));
        assert_eq!(parse_retry_after(&headers), Some(5));
        headers.insert(RETRY_AFTER, HeaderValue::from_static("Wed, 21 Oct 2015 07:28:00 GMT"));
        assert_eq!(parse_retry_after(&headers), None);
    }

    #[test]
    fn utf8_buffer_keeps_split_characters() {
        let mut buf = Utf8Buffer::default();
        let bytes = "café".as_bytes();
        assert_eq!(buf.push(&bytes[..4]), "caf");
        assert_eq!(buf.push(&bytes[4..]), "é");
        assert_eq!(buf.push(&[0xff, b'a']), "\u{fffd}a");
    }
}
