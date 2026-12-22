//! Tempo's wire format. Fields are read one at a time so one malformed
//! worklog is skipped instead of failing the whole page.

use quay_core::{Millis, Worklog};
use serde::Deserialize;
use serde_json::Value;
use time::format_description::FormatItem;
use time::macros::format_description;
use time::{Date, OffsetDateTime, PrimitiveDateTime, Time};

const DATE_FORMAT: &[FormatItem<'static>] = format_description!("[year]-[month]-[day]");
const TIME_FORMAT: &[FormatItem<'static>] = format_description!("[hour]:[minute]:[second]");
const TIME_SHORT_FORMAT: &[FormatItem<'static>] = format_description!("[hour]:[minute]");

/// Input for creating a worklog. Dates are `YYYY-MM-DD`, times `HH:MM:SS`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewWorklog {
    pub issue_id: u64,
    pub author_account_id: String,
    pub start_date: String,
    pub start_time: String,
    pub time_spent_seconds: u32,
    pub description: String,
}

#[derive(Debug, Default, Deserialize)]
pub struct WorklogsPage {
    #[serde(default)]
    pub metadata: PageMetadata,
    /// Each result is read loosely rather than as a typed struct, so one bad
    /// worklog can be skipped without losing the page around it.
    #[serde(default)]
    pub results: Vec<Value>,
}

#[derive(Debug, Default, Deserialize)]
pub struct PageMetadata {
    #[serde(default)]
    pub next: Option<String>,
}

/// Maps one worklog result. Returns `None` when a required field is missing
/// or malformed.
pub fn worklog(value: &Value) -> Option<Worklog> {
    let tempo_id = value.get("tempoWorklogId").and_then(id_string)?;
    let issue_id = value.get("issue").and_then(|issue| issue.get("id")).and_then(id_string)?;
    let author_account_id =
        value.get("author").and_then(|author| author.get("accountId")).and_then(Value::as_str)?;
    if author_account_id.is_empty() {
        return None;
    }
    let start_date = value.get("startDate").and_then(Value::as_str)?;
    let start_time = match value.get("startTime") {
        None | Some(Value::Null) => "00:00:00",
        Some(Value::String(text)) if text.trim().is_empty() => "00:00:00",
        Some(Value::String(text)) => text.as_str(),
        Some(_) => return None,
    };
    let started = local_start_millis(start_date, start_time)?;
    let duration_seconds = value.get("timeSpentSeconds").and_then(u32_value)?;
    let description = match value.get("description") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(_) => return None,
    };
    let updated = value.get("updatedAt").and_then(Value::as_str).and_then(parse_datetime)?;
    Some(Worklog {
        tempo_id,
        issue_id,
        author_account_id: author_account_id.to_owned(),
        started,
        duration_seconds,
        description,
        updated,
    })
}

/// Reads an id sent as either a JSON number or a string.
fn id_string(value: &Value) -> Option<String> {
    match value {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Number(number) if number.is_u64() || number.is_i64() => Some(number.to_string()),
        _ => None,
    }
}

fn u32_value(value: &Value) -> Option<u32> {
    match value {
        Value::Number(number) => number.as_u64().and_then(|n| u32::try_from(n).ok()),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
}

/// Reads `startDate` and `startTime` as a local wall clock time encoded as
/// epoch milliseconds, so no time zone conversion happens here.
fn local_start_millis(date: &str, time_text: &str) -> Option<Millis> {
    let date = Date::parse(date.trim(), DATE_FORMAT).ok()?;
    let time = Time::parse(time_text.trim(), TIME_FORMAT)
        .or_else(|_| Time::parse(time_text.trim(), TIME_SHORT_FORMAT))
        .ok()?;
    PrimitiveDateTime::new(date, time).assume_utc().unix_timestamp().checked_mul(1000)
}

fn parse_datetime(text: &str) -> Option<Millis> {
    let dt = OffsetDateTime::parse(text.trim(), &time::format_description::well_known::Rfc3339).ok()?;
    i64::try_from(dt.unix_timestamp_nanos() / 1_000_000).ok()
}

/// Tempo's error body: `{"errors":[{"message":"..."}]}`. Some endpoints send
/// Jira's `errorMessages` shape too.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorBody {
    #[serde(default)]
    pub errors: Vec<ErrorItem>,
    #[serde(default)]
    pub error_messages: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct ErrorItem {
    #[serde(default)]
    pub message: Option<String>,
}

impl ErrorBody {
    pub fn message(&self) -> Option<String> {
        let mut parts: Vec<String> = self.errors.iter().filter_map(|e| e.message.clone()).collect();
        parts.extend(self.error_messages.iter().cloned());
        if parts.is_empty() { None } else { Some(parts.join("; ")) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_a_worklog_and_missing_time_defaults_to_midnight() {
        let value = json!({
            "tempoWorklogId": 7,
            "issue": { "id": 10001 },
            "author": { "accountId": "me-0001" },
            "startDate": "2026-12-17",
            "timeSpentSeconds": 1800,
            "description": "Checked the log",
            "updatedAt": "2026-12-17T09:30:00Z"
        });
        let mapped = worklog(&value).unwrap();
        assert_eq!(mapped.tempo_id, "7");
        assert_eq!(mapped.issue_id, "10001");
        assert_eq!(mapped.author_account_id, "me-0001");
        assert_eq!(mapped.started, local_start_millis("2026-12-17", "00:00:00").unwrap());
        assert_eq!(mapped.duration_seconds, 1800);
        assert_eq!(mapped.description, "Checked the log");
        assert!(mapped.updated > 0);
    }

    #[test]
    fn missing_description_is_empty_and_bad_entries_are_none() {
        let base = json!({
            "tempoWorklogId": "8",
            "issue": { "id": "10002" },
            "author": { "accountId": "me-0001" },
            "startDate": "2026-12-17",
            "startTime": "08:30:00",
            "timeSpentSeconds": 900,
            "updatedAt": "2026-12-17T08:30:00Z"
        });
        let mapped = worklog(&base).unwrap();
        assert_eq!(mapped.description, "");
        assert_eq!(
            mapped.started,
            PrimitiveDateTime::new(
                Date::parse("2026-12-17", DATE_FORMAT).unwrap(),
                Time::parse("08:30:00", TIME_FORMAT).unwrap()
            )
            .assume_utc()
            .unix_timestamp()
                * 1000
        );

        let mut missing_issue = base.clone();
        missing_issue.as_object_mut().unwrap().remove("issue");
        assert!(worklog(&missing_issue).is_none());

        let mut bad_time = base.clone();
        bad_time["startTime"] = json!("not a time");
        assert!(worklog(&bad_time).is_none());

        let mut bad_date = base;
        bad_date["startDate"] = json!("2026-13-40");
        assert!(worklog(&bad_date).is_none());
    }
}
