//! Mock Google OAuth token endpoint and Tasks v1 API under `/oauth2` and `/tasks/v1`.

use std::collections::HashMap;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

use super::json_response;
use crate::state::MockState;
use crate::{GOOGLE_ACCESS_TOKEN_1, GOOGLE_ACCESS_TOKEN_2, GOOGLE_REFRESH_TOKEN};

fn google_error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": { "code": status.as_u16(), "message": message } }))).into_response()
}

fn oauth_error(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({ "error": code }))).into_response()
}

pub(super) async fn token(State(state): State<MockState>, body: Bytes) -> Response {
    let form: HashMap<String, String> =
        url::form_urlencoded::parse(&body).map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
    let now = state.with(|inner| inner.now);
    match form.get("grant_type").map(String::as_str) {
        Some("authorization_code") => {
            if form.get("code").map(String::as_str) != Some("mock-google-code") {
                return oauth_error(StatusCode::BAD_REQUEST, "invalid_grant");
            }
            if form.get("code_verifier").map(String::is_empty).unwrap_or(true) {
                return oauth_error(StatusCode::BAD_REQUEST, "invalid_request");
            }
            if !form.get("redirect_uri").is_some_and(|r| r.starts_with("http://127.0.0.1:")) {
                return oauth_error(StatusCode::BAD_REQUEST, "invalid_request");
            }
            let _ = now;
            json_response(json!({
                "access_token": GOOGLE_ACCESS_TOKEN_1,
                "expires_in": 3600,
                "refresh_token": GOOGLE_REFRESH_TOKEN,
                "scope": "https://www.googleapis.com/auth/tasks",
                "token_type": "Bearer"
            }))
        }
        Some("refresh_token") => {
            if form.get("refresh_token").map(String::as_str) == Some("revoked") {
                return oauth_error(StatusCode::BAD_REQUEST, "invalid_grant");
            }
            if form.get("refresh_token").map(String::as_str) != Some(GOOGLE_REFRESH_TOKEN) {
                return oauth_error(StatusCode::BAD_REQUEST, "invalid_grant");
            }
            json_response(json!({
                "access_token": GOOGLE_ACCESS_TOKEN_2,
                "expires_in": 3600,
                "token_type": "Bearer"
            }))
        }
        _ => oauth_error(StatusCode::BAD_REQUEST, "unsupported_grant_type"),
    }
}

#[derive(Clone, Copy)]
struct ListSeed {
    id: &'static str,
    title: &'static str,
}

const LISTS: &[ListSeed] =
    &[ListSeed { id: "list-1", title: "My tasks" }, ListSeed { id: "list-2", title: "Work" }];

pub(super) async fn lists(
    State(_state): State<MockState>,
    Path(user): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if user != "@me" {
        return google_error(StatusCode::NOT_FOUND, "User not found");
    }
    let offset = query
        .get("pageToken")
        .and_then(|t| t.strip_prefix("lists-"))
        .and_then(|n| n.parse::<usize>().ok())
        .unwrap_or(0);
    let page_size = 1usize;
    let end = (offset + page_size).min(LISTS.len());
    let items: Vec<Value> = LISTS[offset.min(LISTS.len())..end]
        .iter()
        .map(|l| json!({ "kind": "tasks#taskList", "id": l.id, "title": l.title }))
        .collect();
    let mut body = json!({ "kind": "tasks#taskLists", "items": items });
    if end < LISTS.len() {
        body["nextPageToken"] = json!(format!("lists-{end}"));
    }
    json_response(body)
}

struct TaskSeed {
    id: &'static str,
    title: &'static str,
    notes: Option<&'static str>,
    due: Option<&'static str>,
    completed: bool,
    updated: &'static str,
}

const LIST1_TASKS: &[TaskSeed] = &[
    TaskSeed {
        id: "t1",
        title: "Send weekly report",
        notes: Some("Include depot scanner figures and the revised delivery window for the Leeds rollout."),
        due: Some("2026-12-18T00:00:00.000Z"),
        completed: false,
        updated: "2026-12-17T09:00:00.000Z",
    },
    TaskSeed {
        id: "t2",
        title: "Book train tickets",
        notes: None,
        due: Some("2026-12-21T00:00:00.000Z"),
        completed: false,
        updated: "2026-12-16T09:00:00.000Z",
    },
    TaskSeed {
        id: "t3",
        title: "Renew domain",
        notes: Some("Expires this week"),
        due: Some("2026-12-15T00:00:00.000Z"),
        completed: false,
        updated: "2026-12-15T08:00:00.000Z",
    },
    TaskSeed {
        id: "t4",
        title: "Review onboarding checklist",
        notes: Some(
            "One very long note that should truncate in the dashboard panel with a tooltip showing the full text. One very long note that should truncate in the dashboard panel with a tooltip showing the full text. One very long note that should truncate in the dashboard panel with a tooltip showing the full text. One very long note that should truncate in the dashboard panel with a tooltip showing the full text. One very long note that should truncate in the dashboard panel with a tooltip showing the full text. One very long note that should truncate in the dashboard panel with a tooltip showing the full text.",
        ),
        due: None,
        completed: false,
        updated: "2026-12-14T08:00:00.000Z",
    },
    TaskSeed {
        id: "t5",
        title: "Archive old files",
        notes: None,
        due: Some("2026-12-19T00:00:00.000Z"),
        completed: true,
        updated: "2026-12-13T08:00:00.000Z",
    },
];

const LIST2_TASKS: &[TaskSeed] = &[TaskSeed {
    id: "w1",
    title: "Prepare handover notes",
    notes: Some("For the Friday handover"),
    due: Some("2026-12-18T00:00:00.000Z"),
    completed: false,
    updated: "2026-12-17T12:00:00.000Z",
}];

fn seeds(list_id: &str) -> &'static [TaskSeed] {
    match list_id {
        "list-1" => LIST1_TASKS,
        "list-2" => LIST2_TASKS,
        _ => &[],
    }
}

fn task_json(seed: &TaskSeed, status_override: Option<&String>) -> Value {
    let completed = match status_override {
        Some(status) => status == "completed",
        None => seed.completed,
    };
    let status = if completed { "completed" } else { "needsAction" };
    let mut value = json!({
        "kind": "tasks#task",
        "id": seed.id,
        "title": seed.title,
        "status": status,
        "updated": seed.updated,
        "webViewLink": format!("https://tasks.google.com/task/{}", seed.id)
    });
    if let Some(notes) = seed.notes {
        value["notes"] = json!(notes);
    }
    if let Some(due) = seed.due {
        value["due"] = json!(due);
    }
    value
}

pub(super) async fn tasks(
    State(state): State<MockState>,
    Path(list_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if !LISTS.iter().any(|l| l.id == list_id) {
        return google_error(StatusCode::NOT_FOUND, "List not found");
    }
    let show_completed = query.get("showCompleted").map(String::as_str) == Some("true");
    let offset = query
        .get("pageToken")
        .and_then(|t| t.strip_prefix(&format!("tasks-{list_id}-")))
        .and_then(|n| n.parse::<usize>().ok())
        .unwrap_or(0);
    let overrides = state.with(|inner| inner.google_task_status.clone());
    let visible: Vec<&TaskSeed> = seeds(&list_id)
        .iter()
        .filter(|seed| {
            let completed = overrides
                .get(&format!("{list_id}/{}", seed.id))
                .map(|s| s == "completed")
                .unwrap_or(seed.completed);
            show_completed || !completed
        })
        .collect();
    let page_size = 2usize;
    let start = offset.min(visible.len());
    let end = (start + page_size).min(visible.len());
    let items: Vec<Value> = visible[start..end]
        .iter()
        .map(|seed| task_json(seed, overrides.get(&format!("{list_id}/{}", seed.id))))
        .collect();
    let mut body = json!({ "kind": "tasks#tasks", "items": items });
    if end < visible.len() {
        body["nextPageToken"] = json!(format!("tasks-{list_id}-{end}"));
    }
    json_response(body)
}

pub(super) async fn patch_task(
    State(state): State<MockState>,
    Path((list_id, task_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let Some(status) = body.get("status").and_then(Value::as_str) else {
        return google_error(StatusCode::BAD_REQUEST, "status is required");
    };
    if status != "completed" && status != "needsAction" {
        return google_error(StatusCode::BAD_REQUEST, "invalid status");
    }
    let Some(seed) = seeds(&list_id).iter().find(|t| t.id == task_id) else {
        return google_error(StatusCode::NOT_FOUND, "Task not found");
    };
    state.with(|inner| {
        inner.google_task_status.insert(format!("{list_id}/{task_id}"), status.to_owned());
    });
    json_response(task_json(seed, Some(&status.to_owned())))
}
