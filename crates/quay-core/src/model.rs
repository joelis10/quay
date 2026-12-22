//! Domain types shared by the sync layer, the store and the interface.
//!
//! Everything here crosses the Tauri boundary, so each type derives
//! `specta::Type` and uses camelCase on the wire. Timestamps are Unix epoch
//! milliseconds (`Millis`), which fit losslessly in a JavaScript number until
//! the year 287396.

use serde::{Deserialize, Serialize};
use specta::Type;

/// Unix epoch milliseconds.
pub type Millis = i64;

/// A Jira user as seen from an issue: an agent, a portal customer or an app.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UserRef {
    pub account_id: String,
    pub display_name: String,
    pub kind: AccountKind,
    /// Only present when the site exposes it to the token's user.
    pub email: Option<String>,
    pub avatar_url: Option<String>,
}

/// Jira's `accountType`. Portal-only customers are `Customer`, which is how
/// Quay tells a client reply from a team reply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AccountKind {
    Atlassian,
    Customer,
    App,
    Unknown,
}

impl AccountKind {
    /// Maps Jira's `accountType` string. Anything unexpected becomes `Unknown`.
    #[must_use]
    pub fn from_jira(s: &str) -> Self {
        match s {
            "atlassian" => Self::Atlassian,
            "customer" => Self::Customer,
            "app" => Self::App,
            _ => Self::Unknown,
        }
    }
}

/// A Jira project. The interface calls these Spaces, matching Atlassian's naming.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Space {
    pub id: String,
    pub key: String,
    pub name: String,
    pub avatar_url: Option<String>,
    /// Hex colour, either extracted from the avatar or set by the user.
    pub colour: Option<String>,
    /// Present for Service Management projects.
    pub service_desk_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum StatusCategory {
    /// Jira's "new" category.
    ToDo,
    InProgress,
    Done,
}

impl StatusCategory {
    /// Maps Jira's `statusCategory.key` (`new`, `indeterminate`, `done`).
    #[must_use]
    pub fn from_jira(key: &str) -> Self {
        match key {
            "done" => Self::Done,
            "indeterminate" => Self::InProgress,
            _ => Self::ToDo,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub id: String,
    pub name: String,
    pub category: StatusCategory,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Priority {
    pub id: String,
    pub name: String,
}

/// An issue's work type, as Jira returns it under `fields.issuetype`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct IssueType {
    pub name: String,
    /// Jira's `issuetype.hierarchyLevel`: 0 for normal types, 1 (or more) for
    /// parent types such as epics, -1 for subtasks.
    pub hierarchy_level: i32,
}

/// A named Jira value with an id: a component, fix version, priority,
/// resolution or allowed option.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NamedChoice {
    pub id: String,
    pub name: String,
}

/// How the sidebar reads and edits one generic custom field. Decided from the
/// field's Jira schema (`GET /rest/api/3/field`, `schema.type`, `schema.items`
/// and `schema.custom`) once, in `quay-jira::custom_fields`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum CustomFieldKind {
    Text,
    Paragraph,
    Number,
    Url,
    Date,
    DateTime,
    Select,
    MultiSelect,
    User,
    MultiUser,
    Labels,
    Cascading,
    Versions,
    Groups,
}

impl CustomFieldKind {
    /// The stable string stored in `issue_custom_fields.kind`.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Paragraph => "paragraph",
            Self::Number => "number",
            Self::Url => "url",
            Self::Date => "date",
            Self::DateTime => "dateTime",
            Self::Select => "select",
            Self::MultiSelect => "multiSelect",
            Self::User => "user",
            Self::MultiUser => "multiUser",
            Self::Labels => "labels",
            Self::Cascading => "cascading",
            Self::Versions => "versions",
            Self::Groups => "groups",
        }
    }

    /// Parses the stored string; `None` for an unknown value.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "text" => Self::Text,
            "paragraph" => Self::Paragraph,
            "number" => Self::Number,
            "url" => Self::Url,
            "date" => Self::Date,
            "dateTime" => Self::DateTime,
            "select" => Self::Select,
            "multiSelect" => Self::MultiSelect,
            "user" => Self::User,
            "multiUser" => Self::MultiUser,
            "labels" => Self::Labels,
            "cascading" => Self::Cascading,
            "versions" => Self::Versions,
            "groups" => Self::Groups,
            _ => return None,
        })
    }

    /// Paragraph, cascading select, versions and groups are read-only for now.
    #[must_use]
    pub fn is_read_only(self) -> bool {
        matches!(self, Self::Paragraph | Self::Cascading | Self::Versions | Self::Groups)
    }
}

/// A work item (issue). Fields the interface needs for lists and the ticket header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    /// Jira's numeric id, kept as a string like the REST API returns it.
    pub id: String,
    pub key: String,
    pub space_key: String,
    pub summary: String,
    pub status: Status,
    pub priority: Option<Priority>,
    pub assignee: Option<UserRef>,
    pub reporter: Option<UserRef>,
    /// Service Management request type name, when the issue is a request.
    pub request_type: Option<String>,
    /// The issue type and its hierarchy level, when Jira included `issuetype`.
    pub issue_type: Option<IssueType>,
    pub labels: Vec<String>,
    pub resolution: Option<String>,
    /// Components from `fields.components`, matched by id.
    pub components: Vec<NamedChoice>,
    /// Fix versions from `fields.fixVersions`, matched by id.
    pub fix_versions: Vec<NamedChoice>,
    /// Jira's `duedate`: `YYYY-MM-DD`.
    pub due_date: Option<String>,
    /// Request participants from the Service Management custom field.
    pub request_participants: Vec<UserRef>,
    /// True when a fetched response included a value (including null or an
    /// empty list) for the Request participants field. False when the field
    /// was absent or not discovered, so the store keeps any cached people.
    #[serde(skip)]
    pub request_participants_known: bool,
    /// Approvers from the Service Management custom field.
    pub approvers: Vec<UserRef>,
    /// True when a fetched response included a value (including null or [])
    /// for the Approvers field, so absent fields never wipe cached people.
    #[serde(skip)]
    pub approvers_known: bool,
    /// Service Management organization names (when the site exposes them).
    pub organizations: Vec<String>,
    /// Description as Atlassian Document Format JSON text.
    pub description_adf: Option<String>,
    pub created: Millis,
    pub updated: Millis,
}

/// A file attached to an issue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    /// Jira's attachment id (numeric, as a string).
    pub id: String,
    pub filename: String,
    pub mime_type: String,
    /// Bytes.
    pub size: i64,
    pub created: Millis,
}

/// A comment. `public` is false for internal notes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: String,
    pub issue_id: String,
    pub author: UserRef,
    /// Atlassian Document Format JSON text.
    pub body_adf: String,
    /// Plain text extracted from the body, for search and AI.
    pub body_text: String,
    pub public: bool,
    pub created: Millis,
    pub updated: Millis,
}

/// One field change inside a changelog entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ChangeItem {
    pub field: String,
    pub from: Option<String>,
    pub to: Option<String>,
}

/// A changelog entry: who changed what on an issue, and when.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ChangelogEntry {
    pub id: String,
    pub issue_id: String,
    pub author: Option<UserRef>,
    pub created: Millis,
    pub items: Vec<ChangeItem>,
}

/// A Tempo worklog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Worklog {
    pub tempo_id: String,
    /// Jira issue id. Tempo only knows issues by numeric id.
    pub issue_id: String,
    pub author_account_id: String,
    /// Start of the work, local wall-clock time as epoch milliseconds.
    pub started: Millis,
    pub duration_seconds: u32,
    pub description: String,
    pub updated: Millis,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_kind_maps_jira_values() {
        assert_eq!(AccountKind::from_jira("customer"), AccountKind::Customer);
        assert_eq!(AccountKind::from_jira("atlassian"), AccountKind::Atlassian);
        assert_eq!(AccountKind::from_jira("app"), AccountKind::App);
        assert_eq!(AccountKind::from_jira("somethingNew"), AccountKind::Unknown);
    }

    #[test]
    fn status_category_maps_jira_keys() {
        assert_eq!(StatusCategory::from_jira("new"), StatusCategory::ToDo);
        assert_eq!(StatusCategory::from_jira("indeterminate"), StatusCategory::InProgress);
        assert_eq!(StatusCategory::from_jira("done"), StatusCategory::Done);
        assert_eq!(StatusCategory::from_jira("undefined"), StatusCategory::ToDo);
    }

    #[test]
    fn issue_serialises_camel_case() {
        let s = Status { id: "1".into(), name: "Open".into(), category: StatusCategory::ToDo };
        let v = serde_json::to_value(&s).unwrap_or_default();
        assert_eq!(v["category"], "toDo");
    }
}
