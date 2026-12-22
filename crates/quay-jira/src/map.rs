//! Converts Jira's wire format into Quay's domain types.

use quay_core::{
    AccountKind, Attachment, ChangeItem, ChangelogEntry, Comment, Issue, IssueType, NamedChoice, Priority,
    Space, Status, StatusCategory, UserRef,
};

use crate::raw::{
    RawAttachment, RawComment, RawHistory, RawIssue, RawIssueType, RawNamed, RawProject, RawProjectRef,
    RawRequestTypeField, RawStatus, RawUser, field,
};
use crate::{adf, time};

pub fn user(u: RawUser) -> UserRef {
    let kind = u.account_type.as_deref().map_or(AccountKind::Unknown, AccountKind::from_jira);
    UserRef {
        display_name: u.display_name.unwrap_or_else(|| "Unknown user".to_owned()),
        account_id: u.account_id,
        kind,
        email: u.email_address,
        avatar_url: u.avatar_urls.and_then(|a| a.x48),
    }
}

pub fn status_from_raw(raw: RawStatus) -> Status {
    Status {
        id: raw.id,
        name: raw.name,
        category: raw.status_category.map_or(StatusCategory::ToDo, |c| StatusCategory::from_jira(&c.key)),
    }
}

pub fn space(p: RawProject, service_desk_id: Option<String>) -> Space {
    Space {
        id: p.id,
        key: p.key,
        name: p.name,
        avatar_url: p.avatar_urls.and_then(|a| a.x48),
        colour: None,
        service_desk_id,
    }
}

/// The Service Management custom field ids a site uses, discovered once
/// through `GET /rest/api/3/field` by schema (`schema.custom`). `None` means
/// the site has no such field. Field ids differ per site, so none are
/// hard-coded.
/// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-fields/#api-rest-api-3-field-get>
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ServiceDeskFieldIds {
    pub(crate) request_type: Option<String>,
    pub(crate) organizations: Option<String>,
    /// Every discovered field with the Request participants schema, in site
    /// order. Duplicate same-schema fields exist on some sites; the first is
    /// the read fallback and the app reads values from whichever is populated.
    pub(crate) request_participants: Vec<String>,
    /// Every discovered Approvers field, in site order: `sd-approvers` fields
    /// first, then multi-user picker fields named Approvers.
    pub(crate) approvers: Vec<String>,
}

/// Returns `None` when Jira sent an issue without the fields Quay needs
/// (status, created). Search always requests them, so this only happens on
/// a malformed response, and skipping the issue beats failing the sync.
///
/// The Service Management custom fields are looked up per site through
/// `GET /rest/api/3/field` and passed as `ids`: request type
/// (`com.atlassian.servicedesk:vp-origin`), Organizations
/// (`com.atlassian.servicedesk:sd-customer-organizations`), Request
/// participants (`com.atlassian.servicedesk:sd-request-participants`) and
/// Approvers (`com.atlassian.servicedesk:sd-approvers`, or a multi-user
/// picker field named Approvers on sites without that schema).
pub fn issue(raw: RawIssue, ids: &ServiceDeskFieldIds) -> Option<Issue> {
    // Without per-ticket editmeta (list syncs), prefer the first discovered
    // sd-approvers field, then the first named picker, and likewise the first
    // Request participants field. Never merge values across duplicate ids.
    issue_with_people_fields(
        raw,
        ids,
        ids.approvers.first().map(String::as_str),
        ids.request_participants.first().map(String::as_str),
    )
}

/// Maps an issue while reading people from the exact field ids chosen for
/// this ticket (its editmeta keys). A missing field id reads as absent, not
/// empty, so callers can preserve cached people.
pub fn issue_with_people_fields(
    raw: RawIssue,
    ids: &ServiceDeskFieldIds,
    approvers_field: Option<&str>,
    request_participants_field: Option<&str>,
) -> Option<Issue> {
    let f = &raw.fields;
    let status = status_from_raw(field(f, "status")?);
    let created = field::<String>(f, "created").as_deref().and_then(time::parse)?;
    let updated = field::<String>(f, "updated").as_deref().and_then(time::parse).unwrap_or(created);
    let space_key = match field::<RawProjectRef>(f, "project") {
        Some(p) => p.key,
        None => raw.key.split('-').next().unwrap_or_default().to_owned(),
    };
    let description_adf = f.get("description").filter(|d| d.is_object()).map(ToString::to_string);
    let request_type = ids
        .request_type
        .as_deref()
        .and_then(|id| field::<RawRequestTypeField>(f, id))
        .and_then(|r| r.request_type)
        .map(|r| r.name);
    let components = field::<Vec<RawNamed>>(f, "components")
        .map(|items| {
            items
                .into_iter()
                .map(|component| NamedChoice { id: component.id.unwrap_or_default(), name: component.name })
                .collect()
        })
        .unwrap_or_default();
    let fix_versions = field::<Vec<RawNamed>>(f, "fixVersions")
        .map(|items| {
            items
                .into_iter()
                .map(|version| NamedChoice { id: version.id.unwrap_or_default(), name: version.name })
                .collect()
        })
        .unwrap_or_default();
    let due_date =
        field::<String>(f, "duedate").map(|value| value.trim().to_owned()).filter(|value| !value.is_empty());
    let organizations =
        ids.organizations.as_deref().and_then(|id| f.get(id)).map(organization_names).unwrap_or_default();
    // Request participants and Approvers are arrays of user objects with
    // `accountId` and `displayName` (Jira's user shape). Presence is kept
    // separately from an empty list so an omitted field never clears cache.
    let (request_participants_known, request_participants) = user_list(f, request_participants_field);
    let (approvers_known, approvers) = user_list(f, approvers_field);
    let issue_type = field::<RawIssueType>(f, "issuetype")
        .map(|t| IssueType { name: t.name, hierarchy_level: t.hierarchy_level.unwrap_or(0) });
    Some(Issue {
        id: raw.id,
        key: raw.key,
        space_key,
        summary: field(f, "summary").unwrap_or_default(),
        status,
        priority: field::<RawNamed>(f, "priority")
            .map(|p| Priority { id: p.id.unwrap_or_default(), name: p.name }),
        assignee: field::<RawUser>(f, "assignee").map(user),
        reporter: field::<RawUser>(f, "reporter").map(user),
        request_type,
        issue_type,
        labels: field::<Vec<String>>(f, "labels").unwrap_or_default(),
        resolution: field::<RawNamed>(f, "resolution").map(|r| r.name),
        components,
        fix_versions,
        due_date,
        request_participants,
        request_participants_known,
        approvers,
        approvers_known,
        organizations,
        description_adf,
        created,
        updated,
    })
}

/// Reads one Service Management user-list custom field (`array` of `user`),
/// skipping malformed entries so one odd value can't fail the whole issue.
///
/// Returns whether that field was present in the response (even as null or
/// `[]`) plus its people. An absent field id keeps cached values.
fn user_list(
    fields: &serde_json::Map<String, serde_json::Value>,
    field_id: Option<&str>,
) -> (bool, Vec<UserRef>) {
    let Some(field_id) = field_id else {
        return (false, Vec::new());
    };
    let Some(value) = fields.get(field_id) else {
        return (false, Vec::new());
    };
    let people: Vec<UserRef> = match value {
        serde_json::Value::Array(values) => values
            .iter()
            .filter_map(|item| serde_json::from_value::<RawUser>(item.clone()).ok())
            .map(user)
            .collect(),
        _ => Vec::new(),
    };
    (true, people)
}

/// Reads the Service Management Organizations custom field. Sites return
/// either a list of strings or a list of organization objects (`name`), so
/// both are accepted and everything else is skipped.
fn organization_names(value: &serde_json::Value) -> Vec<String> {
    let name = |item: &serde_json::Value| -> Option<String> {
        match item {
            serde_json::Value::String(name) if !name.trim().is_empty() => Some(name.trim().to_owned()),
            serde_json::Value::Object(map) => map
                .get("name")
                .or_else(|| map.get("value"))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_owned),
            _ => None,
        }
    };
    match value {
        serde_json::Value::Array(items) => items.iter().filter_map(name).collect(),
        serde_json::Value::Null => Vec::new(),
        other => name(other).into_iter().collect(),
    }
}

pub fn attachment(raw: RawAttachment) -> Option<Attachment> {
    let created = raw.created.as_deref().and_then(time::parse)?;
    Some(Attachment {
        id: raw.id,
        filename: raw.filename,
        mime_type: raw.mime_type.unwrap_or_default(),
        size: raw.size.unwrap_or(0).max(0),
        created,
    })
}

/// Maps the `attachment` field of an issue. Missing or malformed entries are
/// skipped so one odd attachment can't fail the whole ticket.
pub fn attachments(fields: &serde_json::Map<String, serde_json::Value>) -> Vec<Attachment> {
    field::<Vec<RawAttachment>>(fields, "attachment")
        .map(|raws| raws.into_iter().filter_map(attachment).collect())
        .unwrap_or_default()
}

pub fn comment(issue_id: &str, raw: RawComment) -> Option<Comment> {
    let author = raw.author.map(user)?;
    let created = raw.created.as_deref().and_then(time::parse)?;
    let updated = raw.updated.as_deref().and_then(time::parse).unwrap_or(created);
    let body = raw.body.unwrap_or(serde_json::Value::Null);
    Some(Comment {
        id: raw.id,
        issue_id: issue_id.to_owned(),
        body_text: adf::to_text(&body),
        body_adf: body.to_string(),
        author,
        // Software projects have no internal notes, so a missing flag means public.
        public: raw.jsd_public.unwrap_or(true),
        created,
        updated,
    })
}

pub fn history(issue_id: &str, raw: RawHistory) -> Option<ChangelogEntry> {
    let created = raw.created.as_deref().and_then(time::parse)?;
    Some(ChangelogEntry {
        id: raw.id,
        issue_id: issue_id.to_owned(),
        author: raw.author.map(user),
        created,
        items: raw
            .items
            .into_iter()
            .map(|i| ChangeItem { field: i.field, from: i.from_string, to: i.to_string })
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn raw_issue(v: serde_json::Value) -> RawIssue {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn maps_a_full_service_desk_issue() {
        let i = issue(
            raw_issue(json!({
            "id": "10001", "key": "HAL-482",
            "fields": {
                "summary": "Pallet scanner sync failing",
                "status": {"id": "3", "name": "Waiting for support", "statusCategory": {"key": "new"}},
                "priority": {"id": "2", "name": "High"},
                "assignee": {"accountId": "me-0001", "accountType": "atlassian", "displayName": "Alex Morgan"},
                "reporter": {"accountId": "c-1", "accountType": "customer", "displayName": "Mark Ellis", "emailAddress": "mark@halden.example"},
                "labels": ["scanner"],
                "resolution": null,
                "description": {"type": "doc", "version": 1, "content": []},
                "created": "2026-12-01T09:00:00.000+0000",
                "updated": "2026-12-17T16:41:07.118+0000",
                "project": {"id": "1", "key": "HAL", "name": "Halden Logistics"},
                "customfield_10101": {"requestType": {"id": "5", "name": "Something's broken"}}
            }
            })),
            &ServiceDeskFieldIds { request_type: Some("customfield_10101".into()), ..Default::default() },
        )
        .unwrap();
        assert_eq!(i.key, "HAL-482");
        assert_eq!(i.space_key, "HAL");
        assert_eq!(i.status.category, StatusCategory::ToDo);
        assert_eq!(i.priority.as_ref().map(|p| p.name.as_str()), Some("High"));
        assert_eq!(i.reporter.as_ref().map(|r| r.kind), Some(AccountKind::Customer));
        assert_eq!(i.request_type.as_deref(), Some("Something's broken"));
        assert!(i.description_adf.is_some());
        assert!(i.updated > i.created);
    }

    #[test]
    fn people_field_presence_and_duplicate_schema_fields() {
        let ids = ServiceDeskFieldIds {
            request_participants: vec!["customfield_10061".into(), "customfield_10062".into()],
            approvers: vec!["customfield_10050".into(), "customfield_10063".into()],
            ..Default::default()
        };
        let base = |extra: serde_json::Value| {
            let mut fields = json!({
                "status": {"id": "3", "name": "Waiting for support", "statusCategory": {"key": "new"}},
                "created": "2026-12-01T09:00:00.000+0000"
            });
            if let Some(map) = fields.as_object_mut()
                && let Some(extra) = extra.as_object()
            {
                for (key, value) in extra {
                    map.insert(key.clone(), value.clone());
                }
            }
            issue(raw_issue(json!({"id": "1", "key": "HAL-1", "fields": fields})), &ids).unwrap()
        };
        let raw = |extra: serde_json::Value| {
            let mut fields = json!({
                "status": {"id": "3", "name": "Waiting for support", "statusCategory": {"key": "new"}},
                "created": "2026-12-01T09:00:00.000+0000"
            });
            if let Some(map) = fields.as_object_mut()
                && let Some(extra) = extra.as_object()
            {
                for (key, value) in extra {
                    map.insert(key.clone(), value.clone());
                }
            }
            raw_issue(json!({"id": "1", "key": "HAL-1", "fields": fields}))
        };

        // Omitted fields are unknown so cached people are kept.
        let absent = base(json!({}));
        assert!(!absent.request_participants_known);
        assert!(!absent.approvers_known);
        assert!(absent.request_participants.is_empty());

        // Present null or empty arrays are known and clear people.
        let empty = base(json!({
            "customfield_10061": null,
            "customfield_10050": []
        }));
        assert!(empty.request_participants_known);
        assert!(empty.approvers_known);
        assert!(empty.request_participants.is_empty());
        assert!(empty.approvers.is_empty());

        // List-sync mapping reads only the preferred first discovered field.
        // An empty preferred field is known-empty, never merged with a later
        // duplicate's people.
        let preferred_empty = base(json!({
            "customfield_10061": [],
            "customfield_10062": [{"accountId": "priya-0002", "displayName": "Priya Nair"}],
            "customfield_10050": [],
            "customfield_10063": [{"accountId": "john-0003", "displayName": "John Ahern"}]
        }));
        assert!(preferred_empty.request_participants_known);
        assert!(preferred_empty.request_participants.is_empty());
        assert!(preferred_empty.approvers_known);
        assert!(preferred_empty.approvers.is_empty());

        // A per-ticket exact key reads that field only, even when an earlier
        // discovered duplicate is populated or empty.
        let exact = issue_with_people_fields(
            raw(json!({
                "customfield_10061": [{"accountId": "john-0003", "displayName": "John Ahern"}],
                "customfield_10062": [{"accountId": "priya-0002", "displayName": "Priya Nair"}],
                "customfield_10050": [{"accountId": "john-0003", "displayName": "John Ahern"}],
                "customfield_10063": [{"accountId": "priya-0002", "displayName": "Priya Nair"}]
            })),
            &ids,
            Some("customfield_10063"),
            Some("customfield_10062"),
        )
        .unwrap();
        assert_eq!(
            exact.request_participants.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["priya-0002"]
        );
        assert_eq!(exact.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(), ["priya-0002"]);
    }
    #[test]
    fn maps_issue_type_name_and_hierarchy_level() {
        let issue_with = |issuetype: Option<serde_json::Value>| {
            let mut fields = json!({
                "status": {"id": "3", "name": "In progress", "statusCategory": {"key": "indeterminate"}},
                "created": "2026-12-01T09:00:00.000+0000"
            });
            if let Some(issuetype) = issuetype {
                fields["issuetype"] = issuetype;
            }
            issue(
                raw_issue(json!({"id": "1", "key": "INT-6", "fields": fields})),
                &ServiceDeskFieldIds::default(),
            )
            .unwrap()
        };

        let epic = issue_with(Some(json!({"id": "10003", "name": "Epic", "hierarchyLevel": 1})));
        assert_eq!(epic.issue_type, Some(IssueType { name: "Epic".to_owned(), hierarchy_level: 1 }));

        // A renamed parent type is judged by its level, not its name.
        let theme = issue_with(Some(json!({"id": "10004", "name": "Theme", "hierarchyLevel": 2})));
        assert_eq!(theme.issue_type, Some(IssueType { name: "Theme".to_owned(), hierarchy_level: 2 }));

        let subtask = issue_with(Some(json!({"id": "10005", "name": "Sub-task", "hierarchyLevel": -1})));
        assert_eq!(subtask.issue_type, Some(IssueType { name: "Sub-task".to_owned(), hierarchy_level: -1 }));

        // Missing hierarchyLevel is a base issue type; missing issuetype is None.
        let base = issue_with(Some(json!({"id": "10002", "name": "Task"})));
        assert_eq!(base.issue_type, Some(IssueType { name: "Task".to_owned(), hierarchy_level: 0 }));
        assert_eq!(issue_with(None).issue_type, None);
        let malformed = issue_with(Some(json!({"name": "Task", "hierarchyLevel": "one"})));
        assert_eq!(malformed.issue_type, None);
    }

    #[test]
    fn maps_attachments_and_skips_malformed_ones() {
        let raw = raw_issue(json!({
            "id": "1", "key": "HAL-1",
            "fields": {
                "attachment": [
                    {
                        "id": "9001",
                        "filename": "depot-map.png",
                        "mimeType": "image/png",
                        "size": 86016,
                        "created": "2026-12-01T09:05:00.000+0000"
                    },
                    {
                        "id": "9002",
                        "filename": "notes.pdf",
                        "size": 1234,
                        "created": "2026-12-01T09:06:00.000+0000"
                    },
                    { "id": "9003", "filename": "broken.bin", "created": "not a date" }
                ]
            }
        }));
        let mapped = super::attachments(&raw.fields);
        assert_eq!(mapped.len(), 2);
        assert_eq!(mapped[0].id, "9001");
        assert_eq!(mapped[0].filename, "depot-map.png");
        assert_eq!(mapped[0].mime_type, "image/png");
        assert_eq!(mapped[0].size, 86016);
        assert_eq!(mapped[0].created, time::parse("2026-12-01T09:05:00.000+0000").unwrap());
        assert_eq!(mapped[1].mime_type, "");
        assert_eq!(mapped[1].size, 1234);
        let empty = raw_issue(json!({"id": "2", "key": "HAL-2", "fields": {}}));
        assert!(super::attachments(&empty.fields).is_empty());
    }

    #[test]
    fn tolerates_missing_optional_fields() {
        let i = issue(
            raw_issue(json!({
                "id": "1", "key": "INT-1",
                "fields": {
                    "status": {"id": "1", "name": "To Do"},
                    "created": "2026-12-01T09:00:00.000+0000",
                    "description": null
                }
            })),
            &ServiceDeskFieldIds::default(),
        )
        .unwrap();
        assert_eq!(i.space_key, "INT");
        assert_eq!(i.summary, "");
        assert!(i.labels.is_empty());
        assert!(i.description_adf.is_none());
        assert_eq!(i.updated, i.created);
    }

    #[test]
    fn skips_issues_without_status() {
        assert!(
            issue(raw_issue(json!({"id": "1", "key": "X-1", "fields": {}})), &ServiceDeskFieldIds::default())
                .is_none()
        );
    }

    #[test]
    fn unexpected_field_shapes_are_ignored_not_fatal() {
        // Seen on a real site: 10010 is an Epic colour string, not a request type,
        // and other fields can come back in shapes we don't expect.
        let i = issue(
            raw_issue(json!({
                "id": "2", "key": "INT-2",
                "fields": {
                    "summary": "Release checklist",
                    "status": {"id": "1", "name": "To Do", "statusCategory": {"key": "new"}},
                    "created": "2026-12-01T09:00:00.000+0000",
                    "customfield_10010": "ghx-label-10",
                    "priority": "High",
                    "labels": "not-a-list",
                    "assignee": {"unexpected": true},
                    "description": "plain text, not ADF"
                }
            })),
            &ServiceDeskFieldIds { request_type: Some("customfield_10010".into()), ..Default::default() },
        )
        .unwrap();
        assert_eq!(i.summary, "Release checklist");
        assert!(i.request_type.is_none());
        assert!(i.priority.is_none());
        assert!(i.labels.is_empty());
        assert!(i.assignee.is_none());
        assert!(i.description_adf.is_none());
    }

    #[test]
    fn comment_visibility() {
        let c: RawComment = serde_json::from_value(json!({
            "id": "9", "author": {"accountId": "a"}, "created": "2026-12-01T09:00:00.000+0000",
            "body": {"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"hello"}]}]},
            "jsdPublic": false
        }))
        .unwrap();
        let c = comment("1", c).unwrap();
        assert!(!c.public);
        assert_eq!(c.body_text, "hello");
        assert_eq!(c.author.display_name, "Unknown user");

        let soft: RawComment = serde_json::from_value(json!({
            "id": "10", "author": {"accountId": "a"}, "created": "2026-12-01T09:00:00.000+0000"
        }))
        .unwrap();
        assert!(comment("1", soft).unwrap().public);
    }
}
