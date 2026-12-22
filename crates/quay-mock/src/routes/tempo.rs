//! Tempo v4 worklog routes, served under `/tempo/4`.

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::{Map, Value, json};

use super::{json_response, tempo_error};
use crate::model::Worklog;
use crate::state::{Inner, MockState, NewWorklog};
use crate::time::{is_valid_time, parse_date};

fn query_usize(query: &HashMap<String, String>, key: &str, default: usize) -> usize {
    query.get(key).and_then(|value| value.trim().parse::<usize>().ok()).unwrap_or(default)
}

pub(super) async fn list_worklogs(
    State(state): State<MockState>,
    Path(account_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Some(from) = query.get("from") else {
        return tempo_error(StatusCode::BAD_REQUEST, "from is required");
    };
    let Some(to) = query.get("to") else {
        return tempo_error(StatusCode::BAD_REQUEST, "to is required");
    };
    if parse_date(from).is_none() || parse_date(to).is_none() {
        return tempo_error(StatusCode::BAD_REQUEST, "from and to must use the YYYY-MM-DD format");
    }
    if from > to {
        return tempo_error(StatusCode::BAD_REQUEST, "from must not be after to");
    }
    let offset = query_usize(&query, "offset", 0);
    let limit = query_usize(&query, "limit", 50).clamp(1, 1000);
    let value = state.with(|inner| {
        let from = from.as_str();
        let to = to.as_str();
        let matching: Vec<&Worklog> = inner
            .worklogs_sorted()
            .into_iter()
            .filter(|worklog| {
                worklog.author_account_id == account_id
                    && worklog.start_date.as_str() >= from
                    && worklog.start_date.as_str() <= to
            })
            .collect();
        let total = matching.len();
        let effective_start = offset.min(total);
        let end = (effective_start + limit).min(total);
        let results: Vec<Value> =
            matching[effective_start..end].iter().map(|worklog| inner.worklog_json(worklog)).collect();
        let count = results.len();
        let mut metadata = Map::new();
        metadata.insert("count".into(), json!(count));
        metadata.insert("offset".into(), json!(offset));
        metadata.insert("limit".into(), json!(limit));
        if end < total {
            metadata.insert(
                "next".into(),
                json!(format!(
                    "{}/tempo/4/worklogs/user/{account_id}?from={from}&to={to}&offset={end}&limit={limit}",
                    inner.base_url
                )),
            );
        }
        json!({
            "self": format!("{}/tempo/4/worklogs/user/{account_id}", inner.base_url),
            "metadata": Value::Object(metadata),
            "results": results
        })
    });
    json_response(value)
}

pub(super) async fn list_issue_worklogs(
    State(state): State<MockState>,
    Path(issue_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Ok(numeric_id) = issue_id.parse::<u64>() else {
        return tempo_error(StatusCode::NOT_FOUND, &format!("Issue {issue_id} does not exist"));
    };
    let offset = query_usize(&query, "offset", 0);
    let limit = query_usize(&query, "limit", 50).clamp(1, 1000);
    let outcome: Result<Value, (StatusCode, String)> = state.with(|inner| {
        if !inner.issue_ids.contains_key(&numeric_id) {
            return Err((StatusCode::NOT_FOUND, format!("Issue {issue_id} does not exist")));
        }
        let matching: Vec<&Worklog> =
            inner.worklogs_sorted().into_iter().filter(|worklog| worklog.issue_id == numeric_id).collect();
        let total = matching.len();
        let effective_start = offset.min(total);
        let end = (effective_start + limit).min(total);
        let results: Vec<Value> =
            matching[effective_start..end].iter().map(|worklog| inner.worklog_json(worklog)).collect();
        let count = results.len();
        let mut metadata = Map::new();
        metadata.insert("count".into(), json!(count));
        metadata.insert("offset".into(), json!(offset));
        metadata.insert("limit".into(), json!(limit));
        if end < total {
            metadata.insert(
                "next".into(),
                json!(format!(
                    "{}/tempo/4/worklogs/issue/{issue_id}?offset={end}&limit={limit}",
                    inner.base_url
                )),
            );
        }
        Ok(json!({
            "self": format!("{}/tempo/4/worklogs/issue/{issue_id}", inner.base_url),
            "metadata": Value::Object(metadata),
            "results": results
        }))
    });
    match outcome {
        Ok(value) => json_response(value),
        Err((status, message)) => tempo_error(status, &message),
    }
}

fn parse_worklog_body(inner: &Inner, body: &Value) -> Result<NewWorklog, String> {
    let issue_id = match body.get("issueId") {
        Some(Value::Number(number)) => {
            number.as_u64().ok_or_else(|| "issueId must be a positive integer".to_string())?
        }
        Some(Value::String(text)) => {
            text.parse::<u64>().map_err(|_| "issueId must be a positive integer".to_string())?
        }
        _ => return Err("issueId is required".to_string()),
    };
    let time_spent_seconds = match body.get("timeSpentSeconds") {
        Some(Value::Number(number)) => {
            number.as_u64().ok_or_else(|| "timeSpentSeconds must be greater than 0".to_string())?
        }
        Some(Value::String(text)) => {
            text.parse::<u64>().map_err(|_| "timeSpentSeconds must be greater than 0".to_string())?
        }
        _ => return Err("timeSpentSeconds must be greater than 0".to_string()),
    };
    if time_spent_seconds == 0 {
        return Err("timeSpentSeconds must be greater than 0".to_string());
    }
    let start_date = body
        .get("startDate")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| parse_date(value).is_some())
        .ok_or_else(|| "startDate must use the YYYY-MM-DD format".to_string())?;
    let start_time = match body.get("startTime").and_then(Value::as_str) {
        Some(value) if is_valid_time(value) => value.trim().to_string(),
        Some(_) => return Err("startTime must use the HH:MM:SS format".to_string()),
        None => "09:00:00".to_string(),
    };
    let description = body.get("description").and_then(Value::as_str).unwrap_or("").to_string();
    let author_account_id = body
        .get("authorAccountId")
        .and_then(Value::as_str)
        .ok_or_else(|| "authorAccountId is required".to_string())?
        .to_string();
    if inner.user(&author_account_id).is_none() {
        return Err(format!("Author {author_account_id} does not exist"));
    }
    Ok(NewWorklog {
        issue_id,
        time_spent_seconds,
        start_date: start_date.to_string(),
        start_time,
        description,
        author_account_id,
    })
}

pub(super) async fn create_worklog(State(state): State<MockState>, Json(body): Json<Value>) -> Response {
    let outcome: Result<Value, (StatusCode, String)> = state.with(|inner| {
        let new_worklog =
            parse_worklog_body(inner, &body).map_err(|message| (StatusCode::BAD_REQUEST, message))?;
        let worklog =
            inner.create_worklog(new_worklog).map_err(|message| (StatusCode::BAD_REQUEST, message))?;
        Ok(inner.worklog_json(&worklog))
    });
    match outcome {
        Ok(value) => json_response(value),
        Err((status, message)) => tempo_error(status, &message),
    }
}

pub(super) async fn update_worklog(
    State(state): State<MockState>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let parsed_id = id.parse::<u64>().ok();
    let outcome: Result<Value, (StatusCode, String)> = state.with(|inner| {
        let Some(worklog_id) = parsed_id else {
            return Err((StatusCode::NOT_FOUND, format!("Worklog {id} does not exist")));
        };
        let Some(existing) = inner.worklogs.get(&worklog_id).cloned() else {
            return Err((StatusCode::NOT_FOUND, format!("Worklog {worklog_id} does not exist")));
        };
        let new_worklog =
            parse_worklog_body(inner, &body).map_err(|message| (StatusCode::BAD_REQUEST, message))?;
        if !inner.issue_ids.contains_key(&new_worklog.issue_id) {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("Issue with id {} does not exist", new_worklog.issue_id),
            ));
        }
        let now = inner.now;
        let updated = Worklog {
            id: existing.id,
            issue_id: new_worklog.issue_id,
            author_account_id: new_worklog.author_account_id,
            start_date: new_worklog.start_date,
            start_time: new_worklog.start_time,
            time_spent_seconds: new_worklog.time_spent_seconds,
            description: new_worklog.description,
            created_at: existing.created_at,
            updated_at: now,
        };
        inner.worklogs.insert(worklog_id, updated.clone());
        Ok(inner.worklog_json(&updated))
    });
    match outcome {
        Ok(value) => json_response(value),
        Err((status, message)) => tempo_error(status, &message),
    }
}

pub(super) async fn delete_worklog(State(state): State<MockState>, Path(id): Path<String>) -> Response {
    let removed = id
        .parse::<u64>()
        .ok()
        .is_some_and(|worklog_id| state.with(|inner| inner.worklogs.remove(&worklog_id).is_some()));
    if removed {
        StatusCode::NO_CONTENT.into_response()
    } else {
        tempo_error(StatusCode::NOT_FOUND, &format!("Worklog {id} does not exist"))
    }
}
