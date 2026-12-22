//! OpenAI-compatible Chat Completions and Responses routes with SSE
//! streaming, the OAuth token endpoint, and OpenCode-style models and usage.

use std::collections::HashMap;
use std::time::Duration;

use axum::Json;
use axum::body::Body;
use axum::extract::{Form, State};
use axum::http::header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use futures::stream;
use serde_json::{Value, json};

use crate::state::{Inner, MockState};
use crate::{AI_KEY, CHATGPT_ACCESS_TOKEN};

fn ai_error(status: StatusCode, kind: &str, message: &str) -> Response {
    (status, Json(json!({ "type": "error", "error": { "type": kind, "message": message } }))).into_response()
}

fn bearer(headers: &axum::http::HeaderMap) -> Option<&str> {
    headers.get(AUTHORIZATION)?.to_str().ok()?.strip_prefix("Bearer ")
}

fn require_opencode_key(_state: &MockState, headers: &axum::http::HeaderMap) -> Result<(), Response> {
    match bearer(headers) {
        Some(AI_KEY) => Ok(()),
        Some("oc_sk_no_subscription") => {
            Err(ai_error(StatusCode::FORBIDDEN, "EntitlementError", "OpenCode Go subscription required."))
        }
        Some("oc_sk_out_of_allowance") => Err(ai_error(
            StatusCode::FORBIDDEN,
            "RateLimitError",
            "Monthly usage limit reached for this key.",
        )),
        Some("oc_sk_unknown_model") => {
            Err(ai_error(StatusCode::NOT_FOUND, "ModelNotFound", "The model does not exist."))
        }
        Some(_) => Err(ai_error(StatusCode::UNAUTHORIZED, "AuthenticationError", "Invalid API key.")),
        None => Err(ai_error(StatusCode::UNAUTHORIZED, "AuthenticationError", "Missing API key.")),
    }
}

fn next_reply(state: &MockState) -> String {
    state.with(|inner| inner.ai_replies.pop_front()).unwrap_or_else(|| "OK".to_owned())
}

fn prompt_text(body: &Value) -> String {
    // Used only to let the mock pick a canned reply; tests set replies explicitly.
    if let Some(messages) = body.get("messages").and_then(Value::as_array)
        && let Some(last) = messages.last()
    {
        return last.get("content").and_then(Value::as_str).unwrap_or("").to_owned();
    }
    if let Some(input) = body.get("input").and_then(Value::as_array)
        && let Some(last) = input.last()
    {
        return last.pointer("/content/0/text").and_then(Value::as_str).unwrap_or("").to_owned();
    }
    String::new()
}

/// Splits a reply into a few SSE-sized pieces so the client sees progressive text.
fn chunks(text: &str) -> Vec<String> {
    if text.chars().count() <= 8 {
        return vec![text.to_owned()];
    }
    let chars: Vec<char> = text.chars().collect();
    let size = (chars.len() / 3).max(4);
    chars.chunks(size).map(|chunk| chunk.iter().collect()).collect()
}

fn sse_response(events: Vec<String>) -> Response {
    let body_stream = stream::unfold((events.into_iter(), 0usize), |(mut iter, index)| async move {
        let next = iter.next()?;
        if index > 0 {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        Some((Ok::<_, std::convert::Infallible>(axum::body::Bytes::from(next)), (iter, index + 1)))
    });
    let mut response = Response::new(Body::from_stream(body_stream));
    response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
    response.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response
}

fn chat_sse(reply: &str) -> Response {
    let mut events = Vec::new();
    for piece in chunks(reply) {
        let chunk = json!({
            "id": "chatcmpl-mock",
            "object": "chat.completion.chunk",
            "model": "mock",
            "choices": [{
                "index": 0,
                "delta": { "content": piece },
                "finish_reason": null
            }]
        });
        events.push(format!("data: {chunk}\n\n"));
    }
    events.push(format!(
        "data: {}\n\n",
        json!({
            "id": "chatcmpl-mock",
            "object": "chat.completion.chunk",
            "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }]
        })
    ));
    events.push("data: [DONE]\n\n".to_owned());
    sse_response(events)
}

fn responses_sse(reply: &str) -> Response {
    let mut events = Vec::new();
    events.push(format!(
        "event: response.created\ndata: {}\n\n",
        json!({ "type": "response.created", "response": { "id": "resp_mock", "status": "in_progress" } })
    ));
    for piece in chunks(reply) {
        events.push(format!(
            "event: response.output_text.delta\ndata: {}\n\n",
            json!({ "type": "response.output_text.delta", "item_id": "msg_mock", "delta": piece })
        ));
    }
    events.push(format!(
        "event: response.completed\ndata: {}\n\n",
        json!({
            "type": "response.completed",
            "response": {
                "id": "resp_mock",
                "status": "completed",
                "output": [{
                    "type": "message",
                    "role": "assistant",
                    "content": [{ "type": "output_text", "text": reply }]
                }]
            }
        })
    ));
    sse_response(events)
}

fn read_chat_body(state: &MockState, body: &Value) -> Result<String, Response> {
    let prompt = prompt_text(body);
    let _ = prompt;
    Ok(next_reply(state))
}

pub(super) async fn chat_zen(
    State(state): State<MockState>,
    headers: axum::http::HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(response) = require_opencode_key(&state, &headers) {
        return response;
    }
    match read_chat_body(&state, &body) {
        Ok(reply) => chat_sse(&reply),
        Err(response) => response,
    }
}

pub(super) async fn chat_go(
    State(state): State<MockState>,
    headers: axum::http::HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(response) = require_opencode_key(&state, &headers) {
        return response;
    }
    match read_chat_body(&state, &body) {
        Ok(reply) => chat_sse(&reply),
        Err(response) => response,
    }
}

pub(super) async fn chat_other(State(state): State<MockState>, Json(body): Json<Value>) -> Response {
    match read_chat_body(&state, &body) {
        Ok(reply) => chat_sse(&reply),
        Err(response) => response,
    }
}

pub(super) async fn responses_chatgpt(
    State(state): State<MockState>,
    headers: axum::http::HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let allowed = state.with(|inner| {
        !inner.chatgpt_revoked && bearer(&headers) == Some(inner.chatgpt_access_token.as_str())
    });
    if !allowed {
        return ai_error(StatusCode::UNAUTHORIZED, "AuthenticationError", "Invalid access token.");
    }
    // The plan requires a stateless streaming Responses request with history.
    if body.get("store").and_then(Value::as_bool) != Some(false)
        || body.get("stream").and_then(Value::as_bool) != Some(true)
        || body.get("temperature").is_some()
        || body.get("max_output_tokens").is_some()
    {
        return ai_error(
            StatusCode::BAD_REQUEST,
            "InvalidRequestError",
            "ChatGPT plan requests must be stateless, streaming and have no limits.",
        );
    }
    match read_chat_body(&state, &body) {
        Ok(reply) => responses_sse(&reply),
        Err(response) => response,
    }
}

pub(super) async fn models_go(State(state): State<MockState>, headers: axum::http::HeaderMap) -> Response {
    if let Err(response) = require_opencode_key(&state, &headers) {
        return response;
    }
    Json(json!({
        "object": "list",
        "data": [
            { "id": "glm-5.3", "name": "GLM 5.3", "owned_by": "opencode" },
            { "id": "kimi-k3", "name": "Kimi K3", "owned_by": "opencode" },
            { "id": "qwen3.8-flash", "name": "Qwen3.8 Flash", "owned_by": "opencode" },
            { "id": "minimax-m3", "name": "MiniMax M3", "owned_by": "opencode" }
        ]
    }))
    .into_response()
}

pub(super) async fn models_zen(State(state): State<MockState>, headers: axum::http::HeaderMap) -> Response {
    if let Err(response) = require_opencode_key(&state, &headers) {
        return response;
    }
    Json(json!({
        "object": "list",
        "data": [
            { "id": "claude-haiku-5-5", "name": "Claude Haiku 5.5", "pricing": { "prompt": "0.10", "completion": "0.50" } },
            { "id": "gpt-6-luna", "name": "GPT 6 Luna", "pricing": { "prompt": "0.10", "completion": "0.50" } },
            { "id": "gemini-3.8-flash", "name": "Gemini 3.8 Flash", "pricing": { "prompt": "1.50", "completion": "7.50" } },
            { "id": "big-pickle", "name": "Big Pickle", "pricing": { "prompt": "0", "completion": "0" } }
        ]
    }))
    .into_response()
}

pub(super) async fn models_other(State(_state): State<MockState>) -> Response {
    Json(json!({
        "object": "list",
        "data": [
            { "id": "qwen3:14b", "name": "Qwen3 14B" },
            { "id": "llama3.2", "name": "Llama 3.2" }
        ]
    }))
    .into_response()
}

pub(super) async fn usage_go(State(state): State<MockState>, headers: axum::http::HeaderMap) -> Response {
    if let Err(response) = require_opencode_key(&state, &headers) {
        return response;
    }
    Json(json!({
        "usage": {
            "rolling": { "status": "ok", "percent": 12, "resetsAt": "2026-12-18T18:40:00.000Z" },
            "weekly": { "status": "ok", "percent": 31, "resetsAt": "2026-12-21T00:00:00.000Z" },
            "monthly": { "status": "ok", "percent": 18, "resetsAt": "2026-12-31T00:00:00.000Z" }
        }
    }))
    .into_response()
}

fn id_token(inner: &Inner) -> String {
    let header = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(br#"{"alg":"none","typ":"JWT"}"#);
    let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
        serde_json::to_string(&json!({
            "sub": "chatgpt-user-1",
            "email": "sam@example.com",
            "iss": inner.base_url,
        }))
        .unwrap_or_default()
        .as_bytes(),
    );
    format!("{header}.{payload}.mock")
}

pub(super) async fn oauth_token(
    State(state): State<MockState>,
    Form(form): Form<HashMap<String, String>>,
) -> Response {
    let grant = form.get("grant_type").map(String::as_str).unwrap_or("");
    match grant {
        "authorization_code" => {
            let code = form.get("code").map(String::as_str).unwrap_or("");
            let verifier = form.get("code_verifier").map(String::as_str).unwrap_or("");
            let redirect = form.get("redirect_uri").map(String::as_str).unwrap_or("");
            let client_id = form.get("client_id").map(String::as_str).unwrap_or("");
            if code.is_empty()
                || code == "bad-code"
                || verifier.len() < 20
                || !redirect.starts_with("http://127.0.0.1:")
                || client_id.is_empty()
                || client_id == "dynamic_agent_client"
            {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant", "error_description": "The authorization code is invalid." })),
                )
                    .into_response();
            }
            let (id_token, scope, access, refresh) = state.with(|inner| {
                inner.chatgpt_generation = 1;
                inner.chatgpt_access_token = CHATGPT_ACCESS_TOKEN.to_owned();
                inner.chatgpt_refresh_token = crate::CHATGPT_REFRESH_TOKEN.to_owned();
                (
                    id_token(inner),
                    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
                        .to_owned(),
                    inner.chatgpt_access_token.clone(),
                    inner.chatgpt_refresh_token.clone(),
                )
            });
            Json(json!({
                "access_token": access,
                "refresh_token": refresh,
                "id_token": id_token,
                "token_type": "Bearer",
                "expires_in": 3600,
                "scope": scope
            }))
            .into_response()
        }
        "refresh_token" => {
            let supplied = form.get("refresh_token").map(String::as_str).unwrap_or("");
            let client_id = form.get("client_id").map(String::as_str).unwrap_or("");
            if client_id.is_empty() || supplied.is_empty() {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant", "error_description": "Missing refresh token." })),
                )
                    .into_response();
            }
            let result = state.with(|inner| {
                if inner.chatgpt_revoked || supplied != inner.chatgpt_refresh_token {
                    return None;
                }
                inner.chatgpt_generation += 1;
                let generation = inner.chatgpt_generation;
                inner.chatgpt_access_token = format!("mock-chatgpt-access-{generation}");
                inner.chatgpt_refresh_token = format!("mock-chatgpt-refresh-{generation}");
                Some((
                    id_token(inner),
                    inner.chatgpt_access_token.clone(),
                    inner.chatgpt_refresh_token.clone(),
                ))
            });
            match result {
                Some((id_token, access, refresh)) => Json(json!({
                    "access_token": access,
                    "refresh_token": refresh,
                    "id_token": id_token,
                    "token_type": "Bearer",
                    "expires_in": 3600,
                    "scope": "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
                }))
                .into_response(),
                None => (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant", "error_description": "Refresh token revoked." })),
                )
                    .into_response(),
            }
        }
        _ => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "unsupported_grant_type", "error_description": "Unsupported grant." })),
        )
            .into_response(),
    }
}
