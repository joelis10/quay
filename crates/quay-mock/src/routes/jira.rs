//! Jira Cloud REST v3 and Jira Service Management routes.

use std::collections::{BTreeSet, HashMap};

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{Map, Value, json};

use super::{jira_error, json_response};
use crate::adf;
use crate::jql;
use crate::model::{ME_ID, Project};
use crate::state::MockState;
use crate::util::{base64_decode, base64_url_encode, fnv1a64};

const ISSUE_NOT_FOUND: &str = "Issue does not exist or you do not have permission to see it.";
/// JSDCLOUD-15609: the servicedeskapi request endpoints return 404 when the
/// issue has no request type.
const REQUEST_TYPE_MISSING: &str = "Either you don't have access to this request type, or it doesn't exist.";

fn query_usize(query: &HashMap<String, String>, key: &str, default: usize) -> usize {
    query.get(key).and_then(|value| value.trim().parse::<usize>().ok()).unwrap_or(default)
}

fn parse_fields_csv(raw: Option<&String>) -> Option<Vec<String>> {
    let raw = raw?;
    if raw.trim().is_empty() {
        return None;
    }
    Some(raw.split(',').map(|part| part.trim().to_string()).filter(|part| !part.is_empty()).collect())
}

fn fields_from_body(body: &Value) -> Option<Vec<String>> {
    match body.get("fields") {
        Some(Value::Array(items)) => {
            Some(items.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
        }
        Some(Value::String(raw)) if !raw.trim().is_empty() => {
            Some(raw.split(',').map(|part| part.trim().to_string()).collect())
        }
        _ => None,
    }
}

fn has_expand(expand: Option<&str>, needle: &str) -> bool {
    expand.is_some_and(|value| value.split(',').any(|part| part.trim().eq_ignore_ascii_case(needle)))
}

fn encode_page_token(offset: usize, jql: &str) -> String {
    let payload = format!("{offset}:{:016x}", fnv1a64(jql.as_bytes()));
    base64_url_encode(payload.as_bytes())
}

fn decode_page_token(token: &str, jql: &str) -> Option<usize> {
    let bytes = base64_decode(token)?;
    let text = String::from_utf8(bytes).ok()?;
    let (offset, hash) = text.split_once(':')?;
    let expected = format!("{:016x}", fnv1a64(jql.as_bytes()));
    if hash != expected {
        return None;
    }
    offset.parse::<usize>().ok()
}

struct SearchRequest {
    jql: String,
    next_page_token: Option<String>,
    max_results: usize,
    fields: Option<Vec<String>>,
    expand_changelog: bool,
}

fn run_search(state: &MockState, request: SearchRequest) -> Response {
    let now = state.with(|inner| inner.now);
    let query = match jql::parse_jql(&request.jql, now) {
        Ok(query) => query,
        Err(err) => {
            return jira_error(
                StatusCode::BAD_REQUEST,
                &format!("Mock does not support JQL: {}", err.clause),
            );
        }
    };
    if let Some(unknown) = state.with(|inner| jql::unknown_key_lookup(inner, &query.clauses)) {
        return jira_error(
            StatusCode::BAD_REQUEST,
            &format!("The value '{unknown}' does not exist for the field 'key'."),
        );
    }
    let offset = match request.next_page_token.as_deref() {
        Some(token) if !token.is_empty() => match decode_page_token(token, &request.jql) {
            Some(offset) => offset,
            None => return jira_error(StatusCode::BAD_REQUEST, "Invalid nextPageToken."),
        },
        _ => 0,
    };
    let max_results = request.max_results.clamp(1, 100);
    let value = state.with(|inner| {
        let matched = inner.matching_issues(&query);
        let total = matched.len();
        let start = offset.min(total);
        let end = (start + max_results).min(total);
        let issues: Vec<Value> = matched[start..end]
            .iter()
            .map(|issue| inner.issue_json(issue, request.fields.as_deref(), request.expand_changelog))
            .collect();
        let is_last = end >= total;
        let mut body = Map::new();
        body.insert("issues".into(), Value::Array(issues));
        if !is_last {
            body.insert("nextPageToken".into(), Value::String(encode_page_token(end, &request.jql)));
        }
        body.insert("isLast".into(), Value::Bool(is_last));
        Value::Object(body)
    });
    json_response(value)
}

// 8x8 solid PNG avatars, generated offline, for the mock's project logos.
const ORANGE_PNG: &[u8] = &[
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00,
    0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x08, 0x08, 0x02, 0x00, 0x00, 0x00, 0x4b, 0x6d, 0x29, 0xdc, 0x00,
    0x00, 0x00, 0x11, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x78, 0x12, 0xae, 0x87, 0x15, 0x31, 0x0c,
    0x2d, 0x09, 0x00, 0x71, 0x55, 0x5a, 0x41, 0xa1, 0xa7, 0xe4, 0x62, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
    0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
];
const GREEN_PNG: &[u8] = &[
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00,
    0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x08, 0x08, 0x02, 0x00, 0x00, 0x00, 0x4b, 0x6d, 0x29, 0xdc, 0x00,
    0x00, 0x00, 0x11, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x88, 0xef, 0xd2, 0xc2, 0x8a, 0x18, 0x86,
    0x96, 0x04, 0x00, 0xea, 0x8e, 0x44, 0xc1, 0x83, 0xd7, 0x8e, 0x71, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
    0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
];

fn image_response(content_type: &'static str, bytes: Vec<u8>) -> Response {
    ([(axum::http::header::CONTENT_TYPE, content_type)], bytes).into_response()
}

/// Mock project logos: HAL returns PNG when asked, BRT only SVG (to exercise
/// the SVG fallback), MFC is black and white (no usable colour) and INT 404s.
///
/// Atlassian's avatar image endpoints return `image/png` or `image/svg+xml`
/// and accept `size` and `format` query parameters, and a default project
/// avatar is also a valid image:
/// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-avatars/#api-rest-api-3-universal-avatar-view-type-type-avatar-id-get>
/// The `avatarId=10040` case mirrors the system project avatar id shown in
/// the avatars API examples, so a default/generic avatar can be exercised.
pub(super) async fn project_avatar(
    Path(key): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let key = key.to_ascii_uppercase();
    let png = query.get("format").is_some_and(|value| value.eq_ignore_ascii_case("png"));
    if query.get("avatarId").is_some_and(|value| value == "10040") {
        return image_response(
            "image/svg+xml",
            br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="#dfe3e8"/><path d="M8 30h32v10H8zM12 18h6v10h-6zM21 12h6v16h-6zM30 20h6v8h-6z" fill="#6b7480"/></svg>"##.to_vec(),
        );
    }
    match key.as_str() {
        "HAL" if png => image_response("image/png", ORANGE_PNG.to_vec()),
        "HAL" => image_response(
            "image/svg+xml",
            br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="#ffffff"/><path d="M4 4h40v40H4z" fill="#e4572e"/></svg>"##.to_vec(),
        ),
        "BRT" => image_response(
            "image/svg+xml",
            br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="#ffffff"/><circle cx="24" cy="24" r="18" style="fill:#2e7dbd"/></svg>"##.to_vec(),
        ),
        "OKA" | "BIG" if png => image_response("image/png", GREEN_PNG.to_vec()),
        "OKA" | "BIG" => image_response(
            "image/svg+xml",
            br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="#ffffff"/><rect x="8" y="8" width="32" height="32" fill="#5f8a2a"/></svg>"##.to_vec(),
        ),
        "MFC" => image_response(
            "image/svg+xml",
            br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="#ffffff"/><rect x="8" y="8" width="32" height="32" fill="#111111"/></svg>"##.to_vec(),
        ),
        _ => jira_error(StatusCode::NOT_FOUND, "Avatar not found"),
    }
}

pub(super) async fn myself(State(state): State<MockState>) -> Response {
    let value = state.with(|inner| match inner.user(ME_ID) {
        Some(user) => user.myself_json(&inner.base_url),
        None => Value::Null,
    });
    json_response(value)
}

pub(super) async fn server_info(State(state): State<MockState>) -> Response {
    let value = state.with(|inner| {
        json!({
            "baseUrl": inner.base_url,
            "deploymentType": "Cloud",
            "version": "1001.0.0-SNAPSHOT",
            "serverTitle": "Jira"
        })
    });
    json_response(value)
}

pub(super) async fn project_search(
    State(state): State<MockState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let start_at = query_usize(&query, "startAt", 0);
    let max_results = query_usize(&query, "maxResults", 50).clamp(1, 100);
    let value = state.with(|inner| {
        let total = inner.projects.len();
        let start = start_at.min(total);
        let end = (start + max_results).min(total);
        let values: Vec<Value> = inner.projects[start..end]
            .iter()
            .map(|project| project.json(&inner.base_url))
            .collect();
        json!({
            "self": format!("{}/rest/api/3/project/search?startAt={start_at}&maxResults={max_results}", inner.base_url),
            "startAt": start_at,
            "maxResults": max_results,
            "total": total,
            "isLast": end >= total,
            "values": values
        })
    });
    json_response(value)
}

pub(super) async fn servicedesk_list(
    State(state): State<MockState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let start = query_usize(&query, "start", 0);
    let limit = query_usize(&query, "limit", 50).clamp(1, 100);
    let value = state.with(|inner| {
        let desks: Vec<&Project> =
            inner.projects.iter().filter(|project| project.is_service_desk()).collect();
        let total = desks.len();
        let effective_start = start.min(total);
        let end = (effective_start + limit).min(total);
        let values: Vec<Value> =
            desks[effective_start..end].iter().map(|project| project.servicedesk_json()).collect();
        let size = values.len();
        json!({
            "size": size,
            "start": start,
            "limit": limit,
            "isLastPage": end >= total,
            "values": values
        })
    });
    json_response(value)
}

pub(super) async fn search_post(State(state): State<MockState>, Json(body): Json<Value>) -> Response {
    let jql = body.get("jql").and_then(Value::as_str).unwrap_or("").to_string();
    let next_page_token = body.get("nextPageToken").and_then(Value::as_str).map(ToString::to_string);
    let max_results = body
        .get("maxResults")
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok())
        .unwrap_or(50);
    let fields = fields_from_body(&body);
    let expand = body.get("expand").and_then(Value::as_str);
    run_search(
        &state,
        SearchRequest {
            jql,
            next_page_token,
            max_results,
            fields,
            expand_changelog: has_expand(expand, "changelog"),
        },
    )
}

pub(super) async fn search_get(
    State(state): State<MockState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let jql = query.get("jql").cloned().unwrap_or_default();
    let next_page_token = query.get("nextPageToken").filter(|value| !value.is_empty()).cloned();
    let max_results = query_usize(&query, "maxResults", 50);
    let fields = parse_fields_csv(query.get("fields"));
    let expand = query.get("expand").map(String::as_str);
    run_search(
        &state,
        SearchRequest {
            jql,
            next_page_token,
            max_results,
            fields,
            expand_changelog: has_expand(expand, "changelog"),
        },
    )
}

pub(super) async fn approximate_count(State(state): State<MockState>, Json(body): Json<Value>) -> Response {
    let jql_text = body.get("jql").and_then(Value::as_str).unwrap_or("").to_string();
    let now = state.with(|inner| inner.now);
    let query = match jql::parse_jql(&jql_text, now) {
        Ok(query) => query,
        Err(err) => {
            return jira_error(
                StatusCode::BAD_REQUEST,
                &format!("Mock does not support JQL: {}", err.clause),
            );
        }
    };
    if let Some(unknown) = state.with(|inner| jql::unknown_key_lookup(inner, &query.clauses)) {
        return jira_error(
            StatusCode::BAD_REQUEST,
            &format!("The value '{unknown}' does not exist for the field 'key'."),
        );
    }
    let count = state.with(|inner| inner.matching_issues(&query).len());
    json_response(json!({ "count": count }))
}

pub(super) async fn get_issue(
    State(state): State<MockState>,
    Path(key): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let key = state.with(|inner| inner.canonical_key(&key));
    let fields = parse_fields_csv(query.get("fields"));
    let expand_changelog = has_expand(query.get("expand").map(String::as_str), "changelog");
    let value = state.with(|inner| {
        let issue = inner.issue(&key)?;
        Some(inner.issue_json(issue, fields.as_deref(), expand_changelog))
    });
    match value {
        Some(value) => json_response(value),
        None => jira_error(StatusCode::NOT_FOUND, ISSUE_NOT_FOUND),
    }
}

pub(super) async fn get_comments(
    State(state): State<MockState>,
    Path(key): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let key = state.with(|inner| inner.canonical_key(&key));
    let start_at = query_usize(&query, "startAt", 0);
    let max_results = query_usize(&query, "maxResults", 50).clamp(1, 100);
    let descending = query.get("orderBy").is_some_and(|value| value.starts_with('-'));
    let value = state.with(|inner| {
        let issue = inner.issue(&key)?;
        let total = inner.comments.get(&issue.key).map_or(0, Vec::len);
        let effective_start = start_at.min(total);
        let end = (effective_start + max_results).min(total);
        let mut list: Vec<&crate::model::Comment> =
            inner.comments.get(&issue.key).map(|comments| comments.iter().collect()).unwrap_or_default();
        if descending {
            list.reverse();
        }
        let comments: Vec<Value> =
            list[effective_start..end].iter().map(|comment| inner.comment_json(issue, comment)).collect();
        Some(json!({
            "startAt": start_at,
            "maxResults": max_results,
            "total": total,
            "comments": comments
        }))
    });
    match value {
        Some(value) => json_response(value),
        None => jira_error(StatusCode::NOT_FOUND, ISSUE_NOT_FOUND),
    }
}

pub(super) async fn get_changelog(
    State(state): State<MockState>,
    Path(key): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let key = state.with(|inner| inner.canonical_key(&key));
    let start_at = query_usize(&query, "startAt", 0);
    let max_results = query_usize(&query, "maxResults", 50).clamp(1, 100);
    let value = state.with(|inner| {
        let issue = inner.issue(&key)?;
        let histories = inner.histories(&issue.key);
        let total = histories.len();
        let effective_start = start_at.min(total);
        let end = (effective_start + max_results).min(total);
        let values: Vec<Value> = histories[effective_start..end].to_vec();
        Some(json!({
            "self": format!("{}/rest/api/3/issue/{}/changelog", inner.base_url, issue.id),
            "startAt": start_at,
            "maxResults": max_results,
            "total": total,
            "isLast": end >= total,
            "values": values
        }))
    });
    match value {
        Some(value) => json_response(value),
        None => jira_error(StatusCode::NOT_FOUND, ISSUE_NOT_FOUND),
    }
}

pub(super) async fn get_transitions(
    State(state): State<MockState>,
    Path(key): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let key = state.with(|inner| inner.canonical_key(&key));
    let with_fields = query.get("expand").is_some_and(|value| has_expand(Some(value), "transitions.fields"));
    let value = state.with(|inner| {
        let issue = inner.issue(&key)?;
        let blocked =
            inner.blocked_transitions.get(&issue.key).cloned().unwrap_or_else(BTreeSet::new);
        let transitions: Vec<Value> = inner
            .statuses
            .iter()
            .filter(|status| status.id != issue.status_id)
            .filter(|status| !blocked.contains(&status.name.to_ascii_lowercase()))
            .map(|status| {
                let mut transition = json!({
                    "id": status.id,
                    "name": status.name,
                    "hasScreen": false,
                    "to": status.json()
                });
                if with_fields {
                    let fields = match status.name.as_str() {
                        "Resolved" => json!({
                            "resolution": {
                                "required": true,
                                "name": "Resolution",
                                "key": "resolution",
                                "hasDefaultValue": false,
                                "schema": { "type": "resolution", "system": "resolution" },
                                "operations": ["set"],
                                "allowedValues": inner.resolutions.iter().map(crate::model::ResolutionDef::json).collect::<Vec<_>>()
                            }
                        }),
                        "Closed" => json!({
                            "resolution": {
                                "required": true,
                                "name": "Resolution",
                                "key": "resolution",
                                "hasDefaultValue": true,
                                "schema": { "type": "resolution", "system": "resolution" },
                                "operations": ["set"],
                                "allowedValues": inner.resolutions.iter().map(crate::model::ResolutionDef::json).collect::<Vec<_>>()
                            }
                        }),
                        _ => json!({}),
                    };
                    transition["fields"] = fields;
                }
                transition
            })
            .collect();
        Some(json!({ "transitions": transitions }))
    });
    match value {
        Some(value) => json_response(value),
        None => jira_error(StatusCode::NOT_FOUND, ISSUE_NOT_FOUND),
    }
}

pub(super) async fn post_transition(
    State(state): State<MockState>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let key = state.with(|inner| inner.canonical_key(&key));
    let transition_id = match body.pointer("/transition/id") {
        Some(Value::String(id)) => id.clone(),
        Some(Value::Number(id)) => id.to_string(),
        _ => String::new(),
    };
    let fields = body.get("fields").and_then(Value::as_object);
    let outcome: Result<(), (StatusCode, String)> = state.with(|inner| {
        let Some(issue) = inner.issue(&key).cloned() else {
            return Err((StatusCode::NOT_FOUND, ISSUE_NOT_FOUND.to_string()));
        };
        let current_status = issue.status_id.clone();
        let Some(target) = inner.status_def(&transition_id).cloned() else {
            return Err((StatusCode::BAD_REQUEST, "Transition id is not valid for this issue.".to_string()));
        };
        let blocked = inner
            .blocked_transitions
            .get(&key)
            .is_some_and(|set| set.contains(&target.name.to_ascii_lowercase()));
        if transition_id.is_empty() || transition_id == current_status || blocked {
            return Err((StatusCode::BAD_REQUEST, "Transition id is not valid for this issue.".to_string()));
        }
        let explicit_resolution = match fields.and_then(|f| f.get("resolution")) {
            None => None,
            Some(value) if value.is_null() => None,
            Some(value) => match inner.resolution_by_id_or_name(value) {
                Some(resolved) => Some((resolved.id, resolved.name)),
                None => return Err((StatusCode::BAD_REQUEST, "Resolution does not exist.".to_string())),
            },
        };
        let mut resolution = explicit_resolution;
        if target.name == "Resolved" {
            if resolution.is_none() && issue.resolution.is_some() {
                resolution = issue.resolution.clone();
            }
            if resolution.is_none() {
                return Err((StatusCode::BAD_REQUEST, "Field 'resolution' is required.".to_string()));
            }
        } else if target.name == "Closed" && resolution.is_none() && issue.resolution.is_none() {
            resolution = Some(("1".into(), "Done".into()));
        }
        if let Some(resolution) = resolution
            && let Some(stored) = inner.issues.get_mut(&key)
        {
            stored.resolution = Some(resolution);
        }
        let now = inner.now;
        if inner.apply_status(&key, &transition_id, now, true) {
            Ok(())
        } else {
            Err((StatusCode::BAD_REQUEST, "Transition id is not valid for this issue.".to_string()))
        }
    });
    match outcome {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err((status, message)) => jira_error(status, &message),
    }
}

pub(super) async fn update_issue(
    State(state): State<MockState>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let key = state.with(|inner| inner.canonical_key(&key));
    let outcome = state.with(|inner| {
        if inner.issue(&key).is_none() {
            return Err((StatusCode::NOT_FOUND, UpdateBody::Message(ISSUE_NOT_FOUND.to_string())));
        }
        match inner.update_issue_fields(&key, &body) {
            Ok(()) => Ok(()),
            Err(crate::state::UpdateError::Message(message)) => {
                Err((StatusCode::BAD_REQUEST, UpdateBody::Message(message)))
            }
            Err(crate::state::UpdateError::Fields(errors)) => {
                Err((StatusCode::BAD_REQUEST, UpdateBody::Fields(errors)))
            }
        }
    });
    match outcome {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err((_, UpdateBody::Fields(errors))) => {
            (StatusCode::BAD_REQUEST, Json(json!({ "errorMessages": [], "errors": errors }))).into_response()
        }
        Err((status, UpdateBody::Message(message))) => jira_error(status, &message),
    }
}

enum UpdateBody {
    Message(String),
    Fields(std::collections::BTreeMap<String, String>),
}

pub(super) async fn put_assignee(
    State(state): State<MockState>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let key = state.with(|inner| inner.canonical_key(&key));
    let account_id = match body.get("accountId") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) => Some(id.as_str()),
        Some(_) => return jira_error(StatusCode::BAD_REQUEST, "accountId must be a string or null."),
    };
    let outcome: Result<(), (StatusCode, String)> = state.with(|inner| {
        if inner.issue(&key).is_none() {
            return Err((StatusCode::NOT_FOUND, ISSUE_NOT_FOUND.to_string()));
        }
        inner.assign_issue(&key, account_id).map_err(|message| (StatusCode::BAD_REQUEST, message))
    });
    match outcome {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err((status, message)) => jira_error(status, &message),
    }
}

pub(super) async fn get_editmeta(State(state): State<MockState>, Path(key): Path<String>) -> Response {
    let key = state.with(|inner| inner.canonical_key(&key));
    let value = state.with(|inner| {
        let issue = inner.issue(&key)?;
        Some(json!({ "fields": Value::Object(inner.editmeta_fields(issue)) }))
    });
    match value {
        Some(value) => json_response(value),
        None => jira_error(StatusCode::NOT_FOUND, ISSUE_NOT_FOUND),
    }
}

pub(super) async fn assignable_search(
    State(state): State<MockState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let needle = query.get("query").map(|value| value.to_lowercase()).unwrap_or_default();
    let value = state.with(|inner| {
        let users: Vec<Value> = inner
            .users
            .values()
            .filter(|user| {
                let matches = needle.is_empty()
                    || user.display_name.to_lowercase().contains(&needle)
                    || user.email.as_deref().is_some_and(|email| email.to_lowercase().contains(&needle));
                user.account_type == "atlassian" && user.active && matches
            })
            .map(|user| user.json(&inner.base_url))
            .collect();
        Value::Array(users)
    });
    json_response(value)
}

/// `GET /rest/api/3/user/search?query=...`: "Returns a list of active users
/// that match the search string and property." The query matches display
/// names and email addresses case-insensitively on partial strings, as
/// Atlassian's user search documents.
/// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-user-search/#api-rest-api-3-user-search-get>
pub(super) async fn user_search(
    State(state): State<MockState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let needle = query.get("query").map(|value| value.to_lowercase()).unwrap_or_default();
    let limit = query_usize(&query, "maxResults", 20).clamp(1, 50);
    let value = state.with(|inner| {
        let users: Vec<Value> = inner
            .users
            .values()
            .filter(|user| {
                user.active
                    && (needle.is_empty()
                        || user.display_name.to_lowercase().contains(&needle)
                        || user.email.as_deref().is_some_and(|email| email.to_lowercase().contains(&needle)))
            })
            .take(limit)
            .map(|user| user.json(&inner.base_url))
            .collect();
        Value::Array(users)
    });
    json_response(value)
}

pub(super) async fn assignable_multi_search(
    State(state): State<MockState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let needle = query.get("query").map(|value| value.to_lowercase()).unwrap_or_default();
    let limit = query_usize(&query, "maxResults", 20).clamp(1, 50);
    let value = state.with(|inner| {
        let users: Vec<Value> = inner
            .users
            .values()
            .filter(|user| {
                user.account_type == "atlassian"
                    && user.active
                    && (needle.is_empty()
                        || user.display_name.to_lowercase().contains(&needle)
                        || user.email.as_deref().is_some_and(|email| email.to_lowercase().contains(&needle)))
            })
            .take(limit)
            .map(|user| user.json(&inner.base_url))
            .collect();
        Value::Array(users)
    });
    json_response(value)
}

pub(super) async fn get_statuses(State(state): State<MockState>) -> Response {
    let value =
        state.with(|inner| Value::Array(inner.statuses.iter().map(crate::model::StatusDef::json).collect()));
    json_response(value)
}

pub(super) async fn get_project_statuses(
    State(state): State<MockState>,
    Path(project_key): Path<String>,
) -> Response {
    let value = state.with(|inner| {
        let project = inner.project(&project_key)?;
        let statuses: Vec<Value> = inner.statuses.iter().map(crate::model::StatusDef::json).collect();
        Some(json!([{
            "id": "1",
            "name": if project.is_service_desk() { "Service Request" } else { "Task" },
            "subtask": false,
            "statuses": statuses
        }]))
    });
    match value {
        Some(value) => json_response(value),
        None => jira_error(StatusCode::NOT_FOUND, "Project does not exist."),
    }
}

pub(super) async fn list_priorities(State(state): State<MockState>) -> Response {
    let value = state
        .with(|inner| Value::Array(inner.priorities.iter().map(crate::model::PriorityDef::json).collect()));
    json_response(value)
}

pub(super) async fn list_resolutions(State(state): State<MockState>) -> Response {
    let value = state.with(|inner| {
        Value::Array(inner.resolutions.iter().map(crate::model::ResolutionDef::json).collect())
    });
    json_response(value)
}

/// `POST /rest/api/3/issue/{key}/attachments`: multipart field `file` with
/// `X-Atlassian-Token: no-check`. Documented at
/// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-attachments/>
/// and <https://support.atlassian.com/jira/kb/how-to-add-an-attachment-to-a-jira-cloud-issue-using-rest-api/>.
pub(super) async fn upload_attachment(
    State(state): State<MockState>,
    Path(key): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let token = headers.get("x-atlassian-token").and_then(|value| value.to_str().ok()).unwrap_or("");
    if token != "no-check" {
        return jira_error(StatusCode::FORBIDDEN, "X-Atlassian-Token: no-check header is required.");
    }
    let content_type =
        headers.get(axum::http::header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or("");
    let Some(boundary) = multipart_boundary(content_type) else {
        return jira_error(StatusCode::BAD_REQUEST, "Request must be multipart/form-data.");
    };
    let (filename, mime, bytes) = match parse_multipart_file(&body, &boundary) {
        Ok(parsed) => parsed,
        Err(message) => return jira_error(StatusCode::BAD_REQUEST, &message),
    };
    let value = state.with(|inner| {
        let key = inner.canonical_key(&key);
        let attachment = inner.store_attachment(&key, filename, mime, bytes)?;
        Some(json!([inner.attachment_json(&attachment)]))
    });
    match value {
        Some(value) => (StatusCode::OK, Json(value)).into_response(),
        None => jira_error(StatusCode::NOT_FOUND, ISSUE_NOT_FOUND),
    }
}

/// `GET /rest/api/3/attachment/content/{id}`: returns the documented 303
/// redirect to the media file URL, whose path is `/file/<uuid>/binary`.
/// With `redirect=false` it returns the bytes with 200, as documented.
pub(super) async fn attachment_content(
    State(state): State<MockState>,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let found = state.with(|inner| {
        let attachment = inner.attachments.get(&id)?;
        Some((
            format!("{}/file/{}/binary", inner.base_url, attachment.media_id),
            attachment.mime_type.clone(),
            attachment.bytes.clone(),
        ))
    });
    let Some((location, mime, bytes)) = found else {
        return jira_error(StatusCode::NOT_FOUND, "Attachment not found.");
    };
    if query.get("redirect").map(String::as_str) == Some("false") {
        return ([(axum::http::header::CONTENT_TYPE, mime)], bytes).into_response();
    }
    axum::response::Response::builder()
        .status(StatusCode::SEE_OTHER)
        .header(axum::http::header::LOCATION, location)
        .body(axum::body::Body::empty())
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// `DELETE /rest/api/3/attachment/{id}`: 204 with no body, 404 if unknown.
/// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-attachments/#api-rest-api-3-attachment-id-delete>
pub(super) async fn delete_attachment(State(state): State<MockState>, Path(id): Path<String>) -> Response {
    let removed = state.with(|inner| inner.attachments.remove(&id).is_some());
    if removed {
        StatusCode::NO_CONTENT.into_response()
    } else {
        jira_error(StatusCode::NOT_FOUND, "Attachment not found.")
    }
}

/// Serves uploaded bytes at the fake signed media URL; the client only reads
/// the redirect's Location, never follows it.
pub(super) async fn fake_media(
    State(state): State<MockState>,
    Path((media_id, _tail)): Path<(String, String)>,
) -> Response {
    let found = state.with(|inner| {
        inner
            .find_attachment_by_media(&media_id)
            .map(|attachment| (attachment.mime_type.clone(), attachment.bytes.clone()))
    });
    match found {
        Some((mime, bytes)) => ([(axum::http::header::CONTENT_TYPE, mime)], bytes).into_response(),
        None => jira_error(StatusCode::NOT_FOUND, "Media not found."),
    }
}

fn multipart_boundary(content_type: &str) -> Option<String> {
    content_type.split(';').find_map(|part| {
        let part = part.trim();
        let value = part.strip_prefix("boundary=")?;
        let value = value.trim_matches('"');
        (!value.is_empty()).then(|| value.to_owned())
    })
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|window| window == needle)
}

fn quoted_param(header: &str, key: &str) -> Option<String> {
    let needle = format!("{key}=\"");
    let start = header.find(&needle)? + needle.len();
    let rest = &header[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_owned())
}

/// Strict multipart/form-data (RFC 7578 / RFC 2046): the body opens with the
/// boundary, every part ends with CRLF and the boundary, and the body is
/// closed with `--`. Header lines must be well formed and each part must be
/// `form-data`. Returns the first `file` part.
fn parse_multipart_file(body: &[u8], boundary: &str) -> Result<(String, String, Vec<u8>), String> {
    let opening = format!("--{boundary}\r\n").into_bytes();
    let delimiter = format!("\r\n--{boundary}").into_bytes();
    let Some(mut rest) = body.strip_prefix(opening.as_slice()) else {
        return Err("Multipart body must start with the boundary.".into());
    };
    let mut file = None;
    loop {
        let Some(end) = find_bytes(rest, &delimiter) else {
            return Err("Multipart body is not terminated.".into());
        };
        let part = &rest[..end];
        let after = &rest[end + delimiter.len()..];
        let Some(separator) = find_bytes(part, b"\r\n\r\n") else {
            return Err("Multipart part has no header block.".into());
        };
        let headers = std::str::from_utf8(&part[..separator])
            .map_err(|_| "Multipart part headers must be UTF-8.".to_owned())?;
        let mut name = None;
        let mut filename = None;
        let mut form_data = false;
        let mut mime = "application/octet-stream".to_owned();
        for line in headers.split("\r\n") {
            let Some((header, value)) = line.split_once(':') else {
                return Err("Malformed multipart part header.".into());
            };
            match header.trim().to_ascii_lowercase().as_str() {
                "content-disposition" => {
                    form_data = value.trim().to_ascii_lowercase().starts_with("form-data");
                    name = quoted_param(value, "name");
                    filename = quoted_param(value, "filename");
                }
                "content-type" => mime = value.trim().to_owned(),
                _ => {}
            }
        }
        if !form_data {
            return Err("Multipart part must be form-data.".into());
        }
        if file.is_none() && name.as_deref() == Some("file") {
            let Some(filename) = filename.filter(|name| !name.is_empty()) else {
                return Err("Uploaded file needs a filename.".into());
            };
            file = Some((filename, mime, part[separator + 4..].to_vec()));
        }
        if after.starts_with(b"--") {
            break;
        }
        let Some(next) = after.strip_prefix(b"\r\n".as_slice()) else {
            return Err("Malformed multipart boundary.".into());
        };
        rest = next;
    }
    file.ok_or_else(|| "Upload must include a multipart file field.".into())
}

pub(super) async fn create_issue_comment(
    State(state): State<MockState>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let key = state.with(|inner| inner.canonical_key(&key));
    let Some(comment_body) = body.get("body").filter(|value| value.is_object()).cloned() else {
        return jira_error(StatusCode::BAD_REQUEST, "Comment body must be an ADF document.");
    };
    let plain = adf::plain_text(&comment_body);
    // Service Management marks internal notes with this comment property.
    let internal = body
        .get("properties")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|p| p.get("key").and_then(Value::as_str) == Some("sd.public.comment"))
        .and_then(|p| p.pointer("/value/internal"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let outcome = state.with(|inner| -> Option<Value> {
        let issue = inner.issue(&key)?.clone();
        let now = inner.now;
        // Jira honours `sd.public.comment` only in Service Management
        // projects; elsewhere every comment is visible to everyone.
        let service_desk = inner.project(&issue.project_key).is_some_and(Project::is_service_desk);
        let public = !(internal && service_desk);
        let comment = inner.add_comment_at(&issue.key, ME_ID, comment_body, plain, public, now)?;
        Some(inner.comment_json(&issue, &comment))
    });
    match outcome {
        Some(value) => (StatusCode::CREATED, Json(value)).into_response(),
        None => jira_error(StatusCode::NOT_FOUND, ISSUE_NOT_FOUND),
    }
}

pub(super) async fn create_request_comment(
    State(state): State<MockState>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let key = state.with(|inner| inner.canonical_key(&key));
    let public = body.get("public").and_then(Value::as_bool).unwrap_or(false);
    // Like the real endpoint, this only takes plain text.
    let (adf_body, plain) = match body.get("body") {
        Some(Value::String(text)) => (adf::doc_from_text(text), text.clone()),
        _ => return jira_error(StatusCode::BAD_REQUEST, "Comment body must be text."),
    };
    let outcome = state.with(|inner| -> Result<Value, &'static str> {
        let Some(issue) = inner.issue(&key).cloned() else {
            return Err(ISSUE_NOT_FOUND);
        };
        let is_service_desk = inner.project(&issue.project_key).is_some_and(Project::is_service_desk);
        if !is_service_desk {
            return Err(ISSUE_NOT_FOUND);
        }
        // Like the real endpoint (JSDCLOUD-15609), an older service-desk issue
        // with no request type is not a customer request for this API.
        if issue.request_type_id.is_none() {
            return Err(REQUEST_TYPE_MISSING);
        }
        let now = inner.now;
        let comment =
            inner.add_comment_at(&issue.key, ME_ID, adf_body, plain, public, now).ok_or(ISSUE_NOT_FOUND)?;
        Ok(inner.jsm_comment_json(&comment))
    });
    match outcome {
        Ok(value) => (StatusCode::CREATED, Json(value)).into_response(),
        Err(message) => jira_error(StatusCode::NOT_FOUND, message),
    }
}

/// `GET /rest/api/3/field`: every field, system and custom. A test can enable
/// a second Approvers-schema field to exercise duplicate-schema discovery.
/// The picker site variant has no `sd-approvers` field: its relevant entries
/// match the field list from a site where Approvers is a multi-user picker,
/// alongside JSM's `sd-approvals` approval record and an "Approver groups"
/// group picker.
pub(super) async fn fields(State(state): State<MockState>) -> Response {
    let picker = state.with(|inner| inner.picker_approvers);
    let mut custom_fields = if picker {
        json!([
            { "id": crate::state::EPIC_COLOUR_FIELD, "key": crate::state::EPIC_COLOUR_FIELD, "name": "Epic Colour", "custom": true,
              "schema": { "type": "string", "custom": "com.pyxis.greenhopper.jira:gh-epic-color", "customId": 10010 } },
            { "id": crate::state::REQUEST_TYPE_FIELD, "key": crate::state::REQUEST_TYPE_FIELD, "name": "Request Type", "custom": true,
              "schema": { "type": "sd-customerrequesttype", "custom": "com.atlassian.servicedesk:vp-origin", "customId": 10101 } },
            { "id": crate::state::PICKER_REQUEST_PARTICIPANTS_FIELD, "key": crate::state::PICKER_REQUEST_PARTICIPANTS_FIELD, "name": "Request participants", "untranslatedName": "Request participants", "custom": true, "orderable": true, "navigable": true, "searchable": true,
              "clauseNames": ["Request participants", "cf[10500]"],
              "schema": { "type": "array", "items": "user", "custom": "com.atlassian.servicedesk:sd-request-participants", "customId": 10500 } },
            { "id": crate::state::APPROVALS_FIELD, "key": crate::state::APPROVALS_FIELD, "name": "Approvals", "untranslatedName": "Approvals", "custom": true, "orderable": true, "navigable": true, "searchable": true,
              "clauseNames": ["cf[10900]", "Approvals", "Approvals[Approvals]"],
              "schema": { "type": "sd-approvals", "custom": "com.atlassian.servicedesk.approvals-plugin:sd-approvals", "customId": 10900 } },
            { "id": crate::state::PICKER_APPROVERS_FIELD, "key": crate::state::PICKER_APPROVERS_FIELD, "name": "Approvers", "untranslatedName": "Approvers", "custom": true, "orderable": true, "navigable": true, "searchable": true,
              "clauseNames": ["Approvers[User Picker (multiple users)]", "cf[11300]", "Approvers"],
              "schema": { "type": "array", "items": "user", "custom": "com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker", "customId": 11300 } },
            { "id": crate::state::APPROVER_GROUPS_FIELD, "key": crate::state::APPROVER_GROUPS_FIELD, "name": "Approver groups", "untranslatedName": "Approver groups", "custom": true, "orderable": true, "navigable": true, "searchable": true,
              "clauseNames": ["Approver groups[Group Picker (multiple groups)]", "Approver groups", "cf[11808]"],
              "schema": { "type": "array", "items": "group", "custom": "com.atlassian.jira.plugin.system.customfieldtypes:multigrouppicker", "customId": 11808 } },
            { "id": crate::state::ORGANIZATIONS_FIELD, "key": crate::state::ORGANIZATIONS_FIELD, "name": "Organizations", "custom": true,
              "schema": { "type": "array", "items": "string", "custom": "com.atlassian.servicedesk:sd-customer-organizations", "customId": 10060 } }
        ])
    } else {
        let mut custom = json!([
            { "id": crate::state::EPIC_COLOUR_FIELD, "key": crate::state::EPIC_COLOUR_FIELD, "name": "Epic Colour", "custom": true,
              "schema": { "type": "string", "custom": "com.pyxis.greenhopper.jira:gh-epic-color", "customId": 10010 } },
            { "id": crate::state::REQUEST_TYPE_FIELD, "key": crate::state::REQUEST_TYPE_FIELD, "name": "Request Type", "custom": true,
              "schema": { "type": "sd-customerrequesttype", "custom": "com.atlassian.servicedesk:vp-origin", "customId": 10101 } },
            { "id": crate::state::APPROVERS_FIELD, "key": crate::state::APPROVERS_FIELD, "name": "Approvers", "custom": true,
              "schema": { "type": "array", "items": "user", "custom": "com.atlassian.servicedesk:sd-approvers", "customId": 10050 } },
            { "id": crate::state::REVIEWER_FIELD, "key": crate::state::REVIEWER_FIELD, "name": "Reviewer", "custom": true,
              "schema": { "type": "user", "custom": "com.atlassian.jira.plugin.system.customfieldtypes:userpicker", "customId": 10051 } },
            { "id": crate::state::ORGANIZATIONS_FIELD, "key": crate::state::ORGANIZATIONS_FIELD, "name": "Organizations", "custom": true,
              "schema": { "type": "array", "items": "string", "custom": "com.atlassian.servicedesk:sd-customer-organizations", "customId": 10060 } },
            { "id": crate::state::REQUEST_PARTICIPANTS_FIELD, "key": crate::state::REQUEST_PARTICIPANTS_FIELD, "name": "Request participants", "custom": true,
              "schema": { "type": "array", "items": "user", "custom": "com.atlassian.servicedesk:sd-request-participants", "customId": 10061 } }
        ]);
        if state.with(|inner| inner.second_approvers_field)
            && let Some(list) = custom.as_array_mut()
        {
            list.push(json!(
                { "id": crate::state::SECOND_APPROVERS_FIELD, "key": crate::state::SECOND_APPROVERS_FIELD, "name": "Approvers", "custom": true,
                  "schema": { "type": "array", "items": "user", "custom": "com.atlassian.servicedesk:sd-approvers", "customId": 10062 } }
            ));
        }
        custom
    };
    let hidden = state.with(|inner| inner.hidden_fields.clone());
    if let Some(list) = custom_fields.as_array_mut() {
        list.extend(crate::state::generic_field_definitions());
        list.retain(|def| def.get("id").and_then(Value::as_str).is_none_or(|id| !hidden.contains(id)));
    }
    let mut all = vec![
        json!({ "id": "summary", "key": "summary", "name": "Summary", "custom": false, "schema": { "type": "string", "system": "summary" } }),
        json!({ "id": "status", "key": "status", "name": "Status", "custom": false, "schema": { "type": "status", "system": "status" } }),
    ];
    if let Some(list) = custom_fields.as_array() {
        all.extend(list.iter().cloned());
    }
    super::json_response(Value::Array(all))
}

/// `GET /rest/servicedeskapi/request/{issueIdOrKey}/participant`: a
/// `PagedDTOUserDTO` of the request's participants.
/// <https://developer.atlassian.com/cloud/jira/service-desk/rest/api-group-request/#api-rest-servicedeskapi-request-issueidorkey-participant-get>
pub(super) async fn get_request_participants(
    State(state): State<MockState>,
    Path(key): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let key = state.with(|inner| inner.canonical_key(&key));
    let start = query_usize(&query, "start", 0);
    let limit = query_usize(&query, "limit", 50).clamp(1, 100);
    let outcome = state.with(|inner| -> Result<Value, &'static str> {
        let issue = inner.issue(&key).ok_or(ISSUE_NOT_FOUND)?;
        let project = inner.project(&issue.project_key).ok_or(ISSUE_NOT_FOUND)?;
        if !project.is_service_desk() {
            return Err(ISSUE_NOT_FOUND);
        }
        // JSDCLOUD-15609: this request endpoint also 404s for an older
        // service-desk issue with no request type.
        if issue.request_type_id.is_none() {
            return Err(REQUEST_TYPE_MISSING);
        }
        let total = issue.participant_ids.len();
        let effective_start = start.min(total);
        let end = (effective_start + limit).min(total);
        let values: Vec<Value> = issue.participant_ids[effective_start..end]
            .iter()
            .filter_map(|id| {
                let user = inner.user(id)?;
                let mut object = Map::new();
                object.insert("accountId".into(), json!(user.account_id));
                object.insert("displayName".into(), json!(user.display_name));
                if let Some(email) = &user.email {
                    object.insert("emailAddress".into(), json!(email));
                }
                object.insert("active".into(), json!(user.active));
                Some(Value::Object(object))
            })
            .collect();
        Ok(json!({
            "_expands": [],
            "size": values.len(),
            "start": effective_start,
            "limit": limit,
            "isLastPage": end >= total,
            "values": values
        }))
    });
    match outcome {
        Ok(value) => json_response(value),
        Err(message) => jira_error(StatusCode::NOT_FOUND, message),
    }
}

/// `GET /rest/api/3/jql/autocompletedata/suggestions?fieldName=labels&fieldValue=...`:
/// label values containing `fieldValue`, with matching text in `displayName`
/// wrapped in `<b>` as the API documents.
/// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-jql/#api-rest-api-3-jql-autocompletedata-suggestions-get>
pub(super) async fn label_suggestions(
    State(state): State<MockState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let field_name = query.get("fieldName").map(String::as_str).unwrap_or("");
    if !field_name.eq_ignore_ascii_case("labels") {
        return jira_error(StatusCode::BAD_REQUEST, "Mock only supports fieldName=labels.");
    }
    let needle = query.get("fieldValue").map(|value| value.trim().to_owned()).unwrap_or_default();
    let max_results = query_usize(&query, "maxResults", 50).clamp(1, 100);
    let value = state.with(|inner| {
        let mut labels: Vec<String> =
            inner.issues.values().flat_map(|issue| issue.labels.iter().cloned()).collect();
        labels.sort_by_key(|label| label.to_lowercase());
        labels.dedup();
        let results: Vec<Value> = labels
            .into_iter()
            .filter(|label| needle.is_empty() || label.to_lowercase().contains(&needle.to_lowercase()))
            .take(max_results)
            .map(|label| {
                let display = highlight_match(&label, &needle);
                json!({ "displayName": display, "value": label })
            })
            .collect();
        json!({ "results": results })
    });
    json_response(value)
}

fn highlight_match(label: &str, needle: &str) -> String {
    if needle.is_empty() {
        return label.to_owned();
    }
    let lower = label.to_lowercase();
    let needle_lower = needle.to_lowercase();
    let Some(start) = lower.find(&needle_lower) else {
        return label.to_owned();
    };
    let end = start + needle_lower.len();
    if lower[..start].chars().count() != lower[..start].len()
        || !label.is_char_boundary(start)
        || !label.is_char_boundary(end)
    {
        return label.to_owned();
    }
    format!("{}<b>{}</b>{}", &label[..start], &label[start..end], &label[end..])
}
