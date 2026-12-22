//! Internal data model for the mock. Instances are turned into Jira, Service
//! Management and Tempo JSON by the rendering helpers in `state.rs`.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

/// Account id of the mock's "me" user (Alex Morgan).
pub(crate) const ME_ID: &str = "me-0001";

#[derive(Debug, Clone)]
pub(crate) struct User {
    pub account_id: String,
    /// `atlassian`, `customer` or `app`.
    pub account_type: String,
    pub display_name: String,
    pub email: Option<String>,
    pub active: bool,
}

impl User {
    pub(crate) fn avatar_url(&self, base: &str) -> String {
        format!("{base}/avatar/user/{}?s=48", self.account_id)
    }

    /// User shape used inside issues and comments.
    pub(crate) fn json(&self, base: &str) -> Value {
        let mut map = Map::new();
        map.insert("accountId".into(), json!(self.account_id));
        map.insert("accountType".into(), json!(self.account_type));
        map.insert("displayName".into(), json!(self.display_name));
        if let Some(email) = &self.email {
            map.insert("emailAddress".into(), json!(email));
        }
        map.insert("active".into(), json!(self.active));
        map.insert("avatarUrls".into(), json!({ "48x48": self.avatar_url(base) }));
        Value::Object(map)
    }

    /// Shape returned by `GET /rest/api/3/myself`.
    pub(crate) fn myself_json(&self, base: &str) -> Value {
        json!({
            "accountId": self.account_id,
            "accountType": self.account_type,
            "emailAddress": self.email.clone().unwrap_or_default(),
            "displayName": self.display_name,
            "timeZone": "Europe/London",
            "active": self.active,
            "avatarUrls": {
                "48x48": self.avatar_url(base),
                "24x24": format!("{base}/avatar/user/{}?s=24", self.account_id)
            }
        })
    }

    /// Author shape used by the Service Management comment response.
    pub(crate) fn jsm_author_json(&self) -> Value {
        json!({
            "accountId": self.account_id,
            "displayName": self.display_name,
            "emailAddress": self.email.clone().unwrap_or_default(),
            "active": self.active
        })
    }
}

#[derive(Debug, Clone)]
pub(crate) struct StatusDef {
    pub id: String,
    pub name: String,
    /// Status category key: `new`, `indeterminate` or `done`.
    pub category: String,
}

pub(crate) fn status_category_json(key: &str) -> Value {
    let (id, name) = match key {
        "done" => ("3", "Done"),
        "indeterminate" => ("4", "In Progress"),
        _ => ("2", "To Do"),
    };
    let key = match key {
        "done" | "indeterminate" => key,
        _ => "new",
    };
    json!({ "id": id, "key": key, "name": name })
}

impl StatusDef {
    pub(crate) fn json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "statusCategory": status_category_json(&self.category)
        })
    }
}

#[derive(Debug, Clone)]
pub(crate) struct PriorityDef {
    pub id: String,
    pub name: String,
    /// Higher means more urgent; used for `ORDER BY priority`.
    pub rank: u8,
}

impl PriorityDef {
    pub(crate) fn json(&self) -> Value {
        json!({ "id": self.id, "name": self.name })
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ResolutionDef {
    pub id: String,
    pub name: String,
}

impl ResolutionDef {
    pub(crate) fn json(&self) -> Value {
        json!({ "id": self.id, "name": self.name })
    }
}

#[derive(Debug, Clone)]
pub(crate) struct IssueTypeDef {
    pub id: String,
    pub name: String,
    /// Jira's `hierarchyLevel`: 0 base, 1 epic/parent, -1 subtask.
    pub hierarchy_level: i32,
}

#[derive(Debug, Clone)]
pub(crate) struct RequestTypeDef {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone)]
pub(crate) struct Project {
    pub id: String,
    pub key: String,
    pub name: String,
    /// `service_desk` or `software`.
    pub project_type_key: String,
    /// JSM service desk id, present for service desk projects.
    pub service_desk_id: Option<String>,
}

impl Project {
    pub(crate) fn is_service_desk(&self) -> bool {
        self.project_type_key == "service_desk"
    }

    pub(crate) fn avatar_url(&self, base: &str) -> String {
        self.avatar_url_size(base, 48)
    }

    fn avatar_url_size(&self, base: &str, size: u32) -> String {
        format!("{base}/avatar/project/{}?s={size}", self.key)
    }

    /// The four sizes Jira's project `avatarUrls` carries. Official example:
    /// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-projects/#api-rest-api-3-project-search-get>
    pub(crate) fn avatar_urls_json(&self, base: &str) -> Value {
        json!({
            "16x16": self.avatar_url_size(base, 16),
            "24x24": self.avatar_url_size(base, 24),
            "32x32": self.avatar_url_size(base, 32),
            "48x48": self.avatar_url(base)
        })
    }

    /// Shape used by `GET /rest/api/3/project/search`.
    pub(crate) fn json(&self, base: &str) -> Value {
        json!({
            "id": self.id,
            "key": self.key,
            "name": self.name,
            "projectTypeKey": self.project_type_key,
            "simplified": false,
            "avatarUrls": self.avatar_urls_json(base)
        })
    }

    /// Shape used by `GET /rest/servicedeskapi/servicedesk`.
    pub(crate) fn servicedesk_json(&self) -> Value {
        json!({
            "id": self.service_desk_id.clone().unwrap_or_default(),
            "projectId": self.id,
            "projectName": self.name,
            "projectKey": self.key
        })
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Issue {
    pub numeric_id: u64,
    /// Numeric id as a string, the way Jira returns it.
    pub id: String,
    pub key: String,
    pub project_key: String,
    pub summary: String,
    pub status_id: String,
    pub priority_id: Option<String>,
    pub assignee_id: Option<String>,
    pub reporter_id: String,
    pub labels: Vec<String>,
    /// Resolution id and name, when resolved or closed.
    pub resolution: Option<(String, String)>,
    /// Component id and name pairs.
    pub components: Vec<(String, String)>,
    /// Fix version id and name pairs.
    pub fix_versions: Vec<(String, String)>,
    /// `YYYY-MM-DD`, when set.
    pub due_date: Option<String>,
    /// Service Management organization id and name pairs.
    pub organizations: Vec<(String, String)>,
    /// Service Management request participant account ids.
    pub participant_ids: Vec<String>,
    pub created: i64,
    pub updated: i64,
    pub description: Option<Value>,
    pub request_type_id: Option<String>,
    /// Issue type id, looked up in `Inner::issue_types`.
    pub issue_type_id: String,
    /// Parent issue key, for children in a hierarchy.
    pub parent_key: Option<String>,
    /// Custom user fields by field id, holding account ids in order.
    pub custom_user_fields: BTreeMap<String, Vec<String>>,
    /// Generic custom field values by field id, in Jira's wire shapes.
    pub custom_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone)]
pub(crate) struct Comment {
    pub id: String,
    pub author_id: String,
    pub body: Value,
    /// Plain text of the body, used by JQL `text ~`.
    pub plain: String,
    pub public: bool,
    pub created: i64,
    pub updated: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct ChangeItem {
    pub field: String,
    pub from: Option<String>,
    pub from_string: Option<String>,
    pub to: Option<String>,
    pub to_string: Option<String>,
}

impl ChangeItem {
    pub(crate) fn json(&self) -> Value {
        json!({
            "field": self.field,
            "fieldtype": "jira",
            "from": self.from,
            "fromString": self.from_string,
            "to": self.to,
            "toString": self.to_string
        })
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ChangelogEntry {
    pub id: String,
    pub author_id: String,
    pub created: i64,
    pub items: Vec<ChangeItem>,
}

#[derive(Debug, Clone)]
pub(crate) struct Attachment {
    pub id: String,
    pub issue_key: String,
    pub filename: String,
    pub mime_type: String,
    pub size: u64,
    pub created: i64,
    pub bytes: Vec<u8>,
    /// Fake Jira Media Services UUID used in the attachment redirect.
    pub media_id: String,
}

#[derive(Debug, Clone)]
pub(crate) struct Worklog {
    pub id: u64,
    pub issue_id: u64,
    pub author_account_id: String,
    /// `YYYY-MM-DD`.
    pub start_date: String,
    /// `HH:MM:SS`.
    pub start_time: String,
    pub time_spent_seconds: u64,
    pub description: String,
    pub created_at: i64,
    pub updated_at: i64,
}
