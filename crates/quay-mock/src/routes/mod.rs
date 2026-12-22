//! HTTP routing, shared authentication, request recording and failure injection.

mod ai;
mod calendar;
mod github;
mod google;
mod jira;
mod tempo;

use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::DefaultBodyLimit;
use axum::extract::{Request, State};
use axum::http::header::{AUTHORIZATION, RETRY_AFTER};
use axum::http::{HeaderValue, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use serde_json::json;

use crate::state::{Failure, MockState, RecordedRequest};
use crate::util::base64_encode;
use crate::{
    GITHUB_TOKEN, GOOGLE_ACCESS_TOKEN_1, GOOGLE_ACCESS_TOKEN_2, JIRA_EMAIL, JIRA_TOKEN, TEMPO_TOKEN,
};

// The upload endpoint accepts a 10 MB attachment plus its multipart envelope.
// See https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-attachments/
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

/// Builds the complete mock application.
pub(crate) fn router(state: MockState) -> Router {
    Router::new()
        .route("/rest/api/3/myself", get(jira::myself))
        .route("/rest/api/3/serverInfo", get(jira::server_info))
        .route("/rest/api/3/field", get(jira::fields))
        .route("/rest/api/3/project/search", get(jira::project_search))
        .route("/rest/api/3/project/{key}/statuses", get(jira::get_project_statuses))
        .route("/rest/api/3/status", get(jira::get_statuses))
        .route("/rest/api/3/priority", get(jira::list_priorities))
        .route("/rest/api/3/resolution", get(jira::list_resolutions))
        .route("/rest/servicedeskapi/servicedesk", get(jira::servicedesk_list))
        .route("/rest/api/3/search/jql", get(jira::search_get).post(jira::search_post))
        .route("/rest/api/3/search/approximate-count", post(jira::approximate_count))
        .route("/rest/api/3/issue/{key}", get(jira::get_issue).put(jira::update_issue))
        .route("/rest/api/3/issue/{key}/comment", get(jira::get_comments).post(jira::create_issue_comment))
        .route("/rest/api/3/issue/{key}/changelog", get(jira::get_changelog))
        .route("/rest/api/3/issue/{key}/transitions", get(jira::get_transitions).post(jira::post_transition))
        .route("/rest/api/3/issue/{key}/assignee", put(jira::put_assignee))
        .route("/rest/api/3/issue/{key}/editmeta", get(jira::get_editmeta))
        .route("/rest/api/3/jql/autocompletedata/suggestions", get(jira::label_suggestions))
        .route("/rest/api/3/issue/{key}/attachments", post(jira::upload_attachment))
        .route("/rest/api/3/attachment/content/{id}", get(jira::attachment_content))
        .route("/rest/api/3/attachment/{id}", delete(jira::delete_attachment))
        .route("/file/{media_id}/{tail}", get(jira::fake_media))
        .route("/rest/api/3/user/assignable/search", get(jira::assignable_search))
        .route("/rest/api/3/user/assignable/multiProjectSearch", get(jira::assignable_multi_search))
        .route("/rest/api/3/user/search", get(jira::user_search))
        .route("/avatar/project/{key}", get(jira::project_avatar))
        .route("/rest/servicedeskapi/request/{key}/comment", post(jira::create_request_comment))
        .route("/rest/servicedeskapi/request/{key}/participant", get(jira::get_request_participants))
        .route("/tempo/4/worklogs/user/{account_id}", get(tempo::list_worklogs))
        .route("/tempo/4/worklogs/issue/{issue_id}", get(tempo::list_issue_worklogs))
        .route("/tempo/4/worklogs", post(tempo::create_worklog))
        .route("/tempo/4/worklogs/{id}", put(tempo::update_worklog).delete(tempo::delete_worklog))
        .route("/api/accounts/oauth/token", post(ai::oauth_token))
        .route("/inference/openai/v1/chat/completions", post(ai::chat_zen))
        .route("/inference/go/openai/v1/chat/completions", post(ai::chat_go))
        .route("/inference/go/v1/models", get(ai::models_go))
        .route("/inference/v1/models", get(ai::models_zen))
        .route("/inference/go/v1/usage", get(ai::usage_go))
        .route("/ai-openai/v1/responses", post(ai::responses_chatgpt))
        .route("/ai/v1/chat/completions", post(ai::chat_other))
        .route("/ai/v1/models", get(ai::models_other))
        .route("/github/user", get(github::user))
        .route("/github/search/commits", get(github::search_commits))
        .route("/github/search/issues", get(github::search_issues))
        .route("/calendar/{secret}/basic.ics", get(calendar::feed))
        .route("/oauth2/token", post(google::token))
        .route("/tasks/v1/users/{user}/lists", get(google::lists))
        .route("/tasks/v1/lists/{list_id}/tasks", get(google::tasks))
        .route("/tasks/v1/lists/{list_id}/tasks/{task_id}", axum::routing::patch(google::patch_task))
        .fallback(not_found)
        // The guard caps bodies at MAX_BODY_BYTES; lift axum's 2 MiB default
        // for extractors like `Bytes` to match, so a 10 MB upload reaches its handler.
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .with_state(state)
}

fn jira_error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "errorMessages": [message], "errors": {} }))).into_response()
}

fn tempo_error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "errors": [{ "message": message }] }))).into_response()
}

fn json_response(value: serde_json::Value) -> Response {
    (StatusCode::OK, Json(value)).into_response()
}

fn unauthorized_jira() -> Response {
    jira_error(StatusCode::UNAUTHORIZED, "Client must be authenticated to access this resource.")
}

fn unauthorized_tempo() -> Response {
    tempo_error(StatusCode::UNAUTHORIZED, "Unauthorized")
}

fn google_unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(
            json!({ "error": { "code": 401, "message": "Request had invalid authentication credentials." } }),
        ),
    )
        .into_response()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Family {
    Jira,
    Tempo,
    Github,
    Calendar,
    Google,
    Other,
}

fn family_for(path: &str) -> Family {
    if path.starts_with("/tempo/") {
        Family::Tempo
    } else if path.starts_with("/rest/") || path.starts_with("/avatar/") {
        Family::Jira
    } else if path.starts_with("/github/") {
        Family::Github
    } else if path.starts_with("/calendar/") {
        Family::Calendar
    } else if path.starts_with("/tasks/") || path.starts_with("/oauth2/") {
        Family::Google
    } else {
        Family::Other
    }
}

fn failure_response(family: Family, failure: Failure) -> Response {
    match failure {
        Failure::RateLimited { retry_after_secs } => {
            let body = match family {
                Family::Github => json!({ "message": "API rate limit exceeded" }),
                Family::Google => json!({ "error": { "code": 429, "message": "Rate limit exceeded" } }),
                _ => json!({ "errorMessages": ["Rate limit exceeded."] }),
            };
            let mut response = (StatusCode::TOO_MANY_REQUESTS, Json(body)).into_response();
            if let Ok(value) = HeaderValue::from_str(&retry_after_secs.to_string()) {
                response.headers_mut().insert(RETRY_AFTER, value);
            }
            if family == Family::Github {
                response.headers_mut().insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
                if let Ok(value) = HeaderValue::from_str(&retry_after_secs.to_string()) {
                    response.headers_mut().insert("x-ratelimit-reset", value);
                }
            }
            response
        }
        Failure::Unauthorized => match family {
            Family::Tempo => unauthorized_tempo(),
            Family::Jira | Family::Other | Family::Calendar => unauthorized_jira(),
            Family::Github => {
                (StatusCode::UNAUTHORIZED, Json(json!({ "message": "Bad credentials" }))).into_response()
            }
            Family::Google => google_unauthorized(),
        },
        Failure::BadRequest => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "errorMessages": ["Field cannot be edited."], "errors": {} })),
        )
            .into_response(),
        Failure::ServerError => match family {
            Family::Github => {
                (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "message": "Internal server error" })))
                    .into_response()
            }
            Family::Google => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": { "code": 500, "message": "Internal server error" } })),
            )
                .into_response(),
            _ => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "errorMessages": ["Internal server error"] })),
            )
                .into_response(),
        },
    }
}

/// Records every request, injects queued failures and enforces auth.
async fn guard(State(state): State<MockState>, req: Request, next: Next) -> Response {
    let (parts, body) = req.into_parts();
    let bytes = match axum::body::to_bytes(body, MAX_BODY_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => return jira_error(StatusCode::PAYLOAD_TOO_LARGE, "Request body is too large."),
    };
    let method = parts.method.as_str().to_owned();
    let path = parts.uri.path().to_owned();
    let headers: std::collections::BTreeMap<String, String> = parts
        .headers
        .iter()
        .filter_map(|(name, value)| {
            value.to_str().ok().map(|text| (name.as_str().to_ascii_lowercase(), text.to_owned()))
        })
        .collect();
    let recorded = RecordedRequest {
        method: method.clone(),
        path: path.clone(),
        query: parts.uri.query().unwrap_or("").to_string(),
        body: String::from_utf8_lossy(&bytes).into_owned(),
        headers,
    };
    let failure = state.with(|inner| {
        inner.requests.push(recorded);
        let index = inner.failures.iter().position(|slot| slot.matches(&method, &path));
        index.and_then(|index| inner.failures.remove(index)).map(|slot| slot.failure)
    });
    let family = family_for(parts.uri.path());
    if let Some(failure) = failure {
        return failure_response(family, failure);
    }

    let authorization = parts.headers.get(AUTHORIZATION).and_then(|value| value.to_str().ok());
    match family {
        Family::Jira => {
            let expected =
                format!("Basic {}", base64_encode(format!("{JIRA_EMAIL}:{JIRA_TOKEN}").as_bytes()));
            if authorization != Some(expected.as_str()) {
                return unauthorized_jira();
            }
        }
        Family::Tempo => {
            let expected = format!("Bearer {TEMPO_TOKEN}");
            if authorization != Some(expected.as_str()) {
                return unauthorized_tempo();
            }
        }
        Family::Github => {
            let expected = format!("Bearer {GITHUB_TOKEN}");
            if authorization != Some(expected.as_str()) {
                return (StatusCode::UNAUTHORIZED, Json(json!({ "message": "Bad credentials" })))
                    .into_response();
            }
        }
        Family::Calendar => {}
        Family::Google => {
            if parts.uri.path().starts_with("/tasks/") {
                let ok = authorization == Some(format!("Bearer {GOOGLE_ACCESS_TOKEN_1}").as_str())
                    || authorization == Some(format!("Bearer {GOOGLE_ACCESS_TOKEN_2}").as_str());
                if !ok {
                    return google_unauthorized();
                }
            }
        }
        Family::Other => {}
    }

    let request = Request::from_parts(parts, Body::from(bytes));
    next.run(request).await
}

async fn not_found(uri: Uri) -> Response {
    match family_for(uri.path()) {
        Family::Tempo => tempo_error(StatusCode::NOT_FOUND, "Not found"),
        Family::Github => (StatusCode::NOT_FOUND, Json(json!({ "message": "Not Found" }))).into_response(),
        Family::Google => {
            (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": 404, "message": "Not found" } })))
                .into_response()
        }
        _ => jira_error(StatusCode::NOT_FOUND, "Not found"),
    }
}
