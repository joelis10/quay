//! Jira's wire format. Only the fields Quay uses are declared; everything
//! else is ignored. Optional everywhere Jira is known to omit things.

use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawUser {
    pub account_id: String,
    #[serde(default)]
    pub account_type: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub email_address: Option<String>,
    #[serde(default)]
    pub avatar_urls: Option<AvatarUrls>,
    #[serde(default)]
    pub time_zone: Option<String>,
    /// False for deactivated accounts.
    #[serde(default)]
    pub active: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct RawProjectStatuses {
    /// The issue type these statuses belong to.
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub statuses: Vec<RawStatus>,
}

#[derive(Debug, Deserialize)]
pub struct AvatarUrls {
    #[serde(rename = "48x48")]
    pub x48: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawProject {
    pub id: String,
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub avatar_urls: Option<AvatarUrls>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPage {
    #[serde(default)]
    pub values: Vec<RawProject>,
    #[serde(default)]
    pub is_last: Option<bool>,
    #[serde(default)]
    pub total: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawServiceDesk {
    pub id: String,
    pub project_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceDeskPage {
    #[serde(default)]
    pub values: Vec<RawServiceDesk>,
    #[serde(default)]
    pub is_last_page: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    #[serde(default)]
    pub issues: Vec<RawIssue>,
    #[serde(default)]
    pub next_page_token: Option<String>,
    #[serde(default)]
    pub is_last: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct RawIssue {
    pub id: String,
    pub key: String,
    /// Kept loose on purpose. Custom field ids differ between sites (the same
    /// id can be a request type on one and an Epic colour on another), so a
    /// typed struct would fail whole pages over one unexpected field. Each
    /// field is read on its own and anything malformed is skipped.
    #[serde(default)]
    pub fields: serde_json::Map<String, Value>,
}

/// Reads one field, treating a missing, null or unexpectedly shaped value as absent.
pub fn field<T: serde::de::DeserializeOwned>(
    fields: &serde_json::Map<String, Value>,
    key: &str,
) -> Option<T> {
    match fields.get(key) {
        None | Some(Value::Null) => None,
        Some(v) => T::deserialize(v).ok(),
    }
}

#[derive(Debug, Deserialize)]
pub struct RawProjectRef {
    pub key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawStatus {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub status_category: Option<RawStatusCategory>,
}

#[derive(Debug, Deserialize)]
pub struct RawStatusCategory {
    pub key: String,
}

#[derive(Debug, Deserialize)]
pub struct RawNamed {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawRequestTypeField {
    #[serde(default)]
    pub request_type: Option<RawNamed>,
}

/// `fields.issuetype`: the name and hierarchy level (0 base, 1 parent/epic,
/// -1 subtask). Older or partial payloads omit `hierarchyLevel`, which Jira
/// defaults to 0 (base).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawIssueType {
    pub name: String,
    #[serde(default)]
    pub hierarchy_level: Option<i32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawAttachment {
    pub id: String,
    pub filename: String,
    #[serde(default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub size: Option<i64>,
    #[serde(default)]
    pub created: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentPage {
    #[serde(default)]
    pub comments: Vec<RawComment>,
    #[serde(default)]
    pub total: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawComment {
    pub id: String,
    pub author: Option<RawUser>,
    #[serde(default)]
    pub body: Option<Value>,
    #[serde(default)]
    pub created: Option<String>,
    #[serde(default)]
    pub updated: Option<String>,
    /// Service Management only. Absent on software projects, where every
    /// comment is visible to anyone who can see the issue.
    #[serde(default)]
    pub jsd_public: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangelogPage {
    #[serde(default)]
    pub values: Vec<RawHistory>,
    #[serde(default)]
    pub is_last: Option<bool>,
    #[serde(default)]
    pub total: Option<u32>,
}

#[derive(Debug, Deserialize)]
pub struct RawHistory {
    pub id: String,
    #[serde(default)]
    pub author: Option<RawUser>,
    #[serde(default)]
    pub created: Option<String>,
    #[serde(default)]
    pub items: Vec<RawHistoryItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawHistoryItem {
    pub field: String,
    #[serde(default)]
    pub from_string: Option<String>,
    #[serde(default)]
    pub to_string: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CountResponse {
    pub count: u64,
}

/// Jira's error body: `{"errorMessages": [...], "errors": {field: msg}}`.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorBody {
    #[serde(default)]
    pub error_messages: Vec<String>,
    #[serde(default)]
    pub errors: serde_json::Map<String, Value>,
}

impl ErrorBody {
    pub fn into_messages(self) -> Vec<String> {
        let mut out = self.error_messages;
        for (field, msg) in self.errors {
            match msg {
                Value::String(s) => out.push(format!("{field}: {s}")),
                other => out.push(format!("{field}: {other}")),
            }
        }
        out
    }
}
