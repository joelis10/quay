//! The ticket page: one issue with its comments and history, plus the
//! actions it offers. Reads come from the local cache first and are refreshed
//! from Jira on open. Writes go to Jira, then the ticket is refreshed.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};

use quay_core::actions::NamedChoice;
use quay_core::{
    Attachment, ChangelogEntry, Comment, CustomFieldKind, Issue, Millis, Priority, Status, UserRef,
};
use quay_jira::{
    EditableField, FieldDef, JiraClient, JiraError, classify_custom_field, is_hidden_custom_type,
};
use quay_store::{CustomFieldRow, Order, Store};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use specta::Type;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;
use url::Url;

use crate::error::{CommandError, CommandResult};
use crate::panels::{self, SpaceSummary};
use crate::state::{AppState, Connection, TauriSink, count_query, jira_error};
use crate::sync::{CacheChanged, SyncSink, SyncStatus, now_ms};

/// The running app handle, used by commands that open links without an
/// `AppHandle` parameter.
static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

/// Remembers the app handle for browser opening. Called once during setup.
pub(crate) fn remember_app(app: AppHandle) {
    let _ = APP_HANDLE.set(app);
}

/// Everything the ticket page shows.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Ticket {
    pub issue: Issue,
    /// The issue's Space with its colour, when the Space is known.
    pub space: Option<SpaceSummary>,
    /// Oldest first.
    pub comments: Vec<Comment>,
    /// Oldest first.
    pub changelog: Vec<ChangelogEntry>,
    /// The issue's attachments.
    pub attachments: Vec<Attachment>,
    /// A ticket in a Service Management project (Space): replies are public or
    /// internal notes, whether or not it has a request type. Other issues only
    /// take plain comments.
    pub is_request: bool,
    /// When the issue, all its comments and its history were last fetched
    /// in full. `None` means only list data is cached so far.
    pub fetched_at: Option<Millis>,
    /// The ticket on the Jira site, for "Open in Jira".
    pub url: String,
    /// Cached generic custom field values for More fields, from `issue_custom_fields`.
    pub custom_fields: Vec<CustomFieldValue>,
}

/// One cached custom field value on a ticket. `value_json` is Jira's JSON
/// value as text; `kind` says how to read and edit it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CustomFieldValue {
    pub field_id: String,
    pub name: String,
    pub kind: CustomFieldKind,
    pub value_json: String,
    /// True when the stored value exceeded the cache cap; `kind` still holds
    /// the field's classified kind.
    pub too_large: bool,
    pub fetched_at: Millis,
}

/// A supported custom field definition the sidebar can show in More fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CustomFieldDef {
    pub id: String,
    pub name: String,
    pub kind: CustomFieldKind,
}

/// One field on the issue's edit screen, as `GET /issue/{key}/editmeta`
/// reports it. Only fields that `editmeta` includes and whose operations
/// allow the change are editable in the interface.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TicketField {
    pub key: String,
    pub name: String,
    pub schema_type: String,
    pub schema_items: Option<String>,
    /// The field's custom schema id (`schema.custom`), for example
    /// `com.atlassian.servicedesk:sd-request-participants`.
    pub schema_custom: Option<String>,
    pub operations: Vec<String>,
    pub allowed_values: Vec<NamedChoice>,
}

/// The fields the ticket sidebar may make editable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TicketFields {
    pub fields: Vec<TicketField>,
    /// Whether the site has a discovered Approvers field, even when this
    /// ticket's edit screen doesn't offer it.
    pub has_approvers_field: bool,
    /// The editmeta key of this ticket's Approvers field, when its edit
    /// screen offers one of the site's discovered Approvers fields.
    pub approvers_field_key: Option<String>,
    /// Supported custom fields from the site field list (cached per session
    /// in the client), excluding built-ins and fields shown above.
    pub custom_fields: Vec<CustomFieldDef>,
}

/// One write to a generic custom field. Non-people fields send `value_json`
/// (Jira's JSON value as text, `"null"` to clear); multi-user fields send
/// `add` and/or `remove` account ids.
#[derive(Debug, Clone, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CustomFieldChange {
    pub value_json: Option<String>,
    #[serde(default)]
    pub add: Vec<String>,
    #[serde(default)]
    pub remove: Vec<String>,
    /// Undo sends the value this write set so the backend can refuse when
    /// Jira changed in the meantime.
    pub expected_json: Option<String>,
}

/// One inline image uploaded with a rich comment. `placeholder_key` matches
/// the `local-image:<key>` media id in the ADF placeholders.
#[derive(Debug, Clone, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImageUpload {
    pub placeholder_key: String,
    pub name: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

/// An uploaded image resolved to a Jira attachment and Media Services id.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UploadedImage {
    pub placeholder_key: String,
    pub attachment_id: String,
    pub media_id: String,
    pub width: u32,
    pub height: u32,
}

/// Result of sending a comment with images. Uploaded images are returned even
/// when posting fails, so a retry can reuse the resolved media ids without
/// uploading the same bytes again.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImageCommentResult {
    pub ticket: Option<Ticket>,
    pub uploaded: Vec<UploadedImage>,
    pub error: Option<CommandError>,
}

/// A workflow transition available from the ticket's current status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    pub id: String,
    /// The transition's own name, e.g. "Resolve this issue".
    pub name: String,
    /// The status it leads to.
    pub to: Status,
    /// The transition shows a screen with fields. Quay can't fill those in
    /// yet, so the interface should offer "Open in Jira" for it instead.
    pub has_screen: bool,
}

fn normalise_key(key: &str) -> String {
    key.trim().to_ascii_uppercase()
}

/// Strict Jira `YYYY-MM-DD`: four digits, two digits and two digits, separated
/// by hyphens, forming a real calendar date.
fn is_due_date(date: &str) -> bool {
    let bytes = date.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes.iter().enumerate().all(|(index, byte)| matches!(index, 4 | 7) || byte.is_ascii_digit())
    {
        return false;
    }
    let format = time::macros::format_description!("[year]-[month]-[day]");
    time::Date::parse(date, &format).is_ok()
}

fn ticket_url(site: &str, key: &str) -> String {
    format!("{}/browse/{}", site.trim_end_matches('/'), key)
}

/// Accepts only absolute http and https links, returning the normalised URL.
fn check_external_url(raw: &str) -> CommandResult<String> {
    let trimmed = raw.trim();
    let parsed =
        Url::parse(trimmed).map_err(|_| CommandError::Invalid("That link isn't a valid URL".into()))?;
    match parsed.scheme() {
        "http" | "https" if parsed.host_str().is_some() => Ok(parsed.to_string()),
        _ => Err(CommandError::Invalid("Only http and https links can be opened".into())),
    }
}

fn open_browser(url: String) -> CommandResult<()> {
    let app =
        APP_HANDLE.get().ok_or_else(|| CommandError::Invalid("The app is not ready to open links".into()))?;
    app.opener().open_url(url, None::<&str>).map_err(|e| CommandError::Invalid(e.to_string()))
}

fn ticket_error(e: JiraError) -> CommandError {
    match e {
        JiraError::NotFound => {
            CommandError::Invalid("Issue does not exist or you do not have permission to see it.".into())
        }
        other => jira_error(other),
    }
}

/// A sink that forwards to the interface via the remembered app handle when
/// one is available, and quietly does nothing in headless tests.
struct AppSink(Option<TauriSink<tauri::Wry>>);

impl SyncSink for AppSink {
    fn status(&self, _: &SyncStatus) {}

    fn changed(&self, change: CacheChanged) {
        if let Some(sink) = &self.0 {
            sink.changed(change);
        }
    }
}

fn app_sink(state: &AppState) -> AppSink {
    AppSink(APP_HANDLE.get().map(|app| TauriSink::new(app.clone(), state.status.clone())))
}

fn build_ticket(
    store: &Store,
    connection: &Connection,
    count_query: &str,
    key: &str,
) -> quay_store::Result<Option<Ticket>> {
    let Some(issue) = store.get_issue(key)? else {
        return Ok(None);
    };
    let space = panels::space_summaries(store, count_query)?
        .into_iter()
        .find(|summary| summary.space.key.eq_ignore_ascii_case(&issue.space_key));
    let comments = store.list_comments(&issue.id, Order::OldestFirst)?;
    let changelog = store.list_changelog(&issue.id, Order::OldestFirst)?;
    let attachments = store.list_attachments(&issue.id)?;
    let fetched_at = store.ticket_fetched_at(&issue.id)?;
    let url = ticket_url(&connection.site, &issue.key);
    let custom_fields = store
        .list_custom_fields(&issue.id)?
        .into_iter()
        .filter_map(|row| {
            let kind = CustomFieldKind::parse(&row.kind)?;
            Some(CustomFieldValue {
                field_id: row.field_id,
                name: row.name,
                kind,
                value_json: row.value_json,
                too_large: row.too_large,
                fetched_at: row.fetched_at,
            })
        })
        .collect();
    // A Service Management project can contain older issues with no request
    // type. They still take public replies and internal notes, so the Space's
    // service-desk membership decides, not the request type field.
    let is_request = issue.request_type.is_some()
        || space.as_ref().is_some_and(|summary| summary.space.service_desk_id.is_some());
    Ok(Some(Ticket {
        issue,
        space,
        comments,
        changelog,
        attachments,
        is_request,
        fetched_at,
        url,
        custom_fields,
    }))
}

/// Per-ticket async mutexes: one sidebar write (PUT plus refresh) runs at a
/// time per ticket so an older whole-ticket refresh can't overwrite a later
/// field. Shared across the per-command `TicketClient` instances by AppState.
#[derive(Debug, Clone, Default)]
pub(crate) struct TicketWriteLocks {
    locks: Arc<StdMutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
}

impl TicketWriteLocks {
    async fn lock(&self, key: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let mutex = {
            let mut map = self.locks.lock().unwrap_or_else(|e| e.into_inner());
            map.entry(key.to_owned()).or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))).clone()
        };
        mutex.lock_owned().await
    }

    fn release(&self, key: &str) {
        let mut map = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        if map.get(key).is_some_and(|mutex| Arc::strong_count(mutex) == 1) {
            map.remove(key);
        }
    }
}

/// Keeps a per-ticket write lock held and releases its map entry on drop,
/// including on early returns from fallback paths.
pub(crate) struct TicketWriteGuard<'a> {
    locks: &'a TicketWriteLocks,
    key: String,
    guard: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Drop for TicketWriteGuard<'_> {
    fn drop(&mut self) {
        self.guard.take();
        self.locks.release(&self.key);
    }
}

/// The ticket's editmeta key for the site's discovered Approvers field. The
/// same helper feeds `TicketFields.approvers_field_key` and quick actions.
pub(crate) fn approvers_field_key_for(
    meta: &quay_jira::EditMeta,
    approvers_ids: &[String],
) -> Option<String> {
    approvers_ids.iter().find_map(|id| {
        meta.fields.iter().find(|field| field.key.eq_ignore_ascii_case(id)).map(|field| field.key.clone())
    })
}

/// Largest JSON value cached for one custom field. Larger values show as
/// "Too large to show" instead of bloating the local database.
const MAX_CUSTOM_FIELD_BYTES: usize = 16 * 1024;

/// Built-in fields that keep their purpose-built sidebar controls (or are not
/// sidebar fields at all). Generic custom fields never list these.
const BUILTIN_FIELD_KEYS: &[&str] = &[
    "summary",
    "status",
    "priority",
    "assignee",
    "reporter",
    "labels",
    "resolution",
    "components",
    "fixVersions",
    "duedate",
    "created",
    "updated",
    "description",
    "project",
    "issuetype",
    "parent",
    "attachment",
    "comment",
    "subtasks",
    "issuelinks",
    "versions",
    "worklog",
    "timespent",
    "timeestimate",
    "aggregatetimeestimate",
    "timeoriginalestimate",
    "aggregatetimespent",
    "environment",
    "securitylevel",
    "votes",
    "watches",
    "statuscategorychangedate",
    "lastViewed",
    "creator",
    "progress",
    "aggregateprogress",
    "issuerestriction",
    "timetracking",
    "thumbnail",
    "workratio",
    "resolutiondate",
    "statusCategory",
];

const BUILTIN_CUSTOM_SCHEMAS: &[&str] = &[
    "com.atlassian.servicedesk:vp-origin",
    "com.atlassian.servicedesk:sd-request-participants",
    "com.atlassian.servicedesk:sd-customer-organizations",
    "com.atlassian.servicedesk:sd-approvers",
];

fn is_builtin_sidebar_field(key: &str, schema_custom: Option<&str>) -> bool {
    BUILTIN_FIELD_KEYS.iter().any(|builtin| builtin.eq_ignore_ascii_case(key))
        || schema_custom.is_some_and(|schema| BUILTIN_CUSTOM_SCHEMAS.contains(&schema))
}

fn is_approvers_key(approvers_ids: &[String], key: &str) -> bool {
    approvers_ids.iter().any(|id| id.eq_ignore_ascii_case(key))
}

/// Classifies a site field definition for More fields, excluding built-ins,
/// Approvers (shown with its own picker) and hidden/unknown types.
fn custom_kind_for_def(def: &FieldDef, approvers_ids: &[String]) -> Option<CustomFieldKind> {
    if !def.custom
        || is_approvers_key(approvers_ids, &def.id)
        || is_builtin_sidebar_field(&def.id, def.schema_custom.as_deref())
    {
        return None;
    }
    if def.schema_custom.as_deref().is_some_and(is_hidden_custom_type) {
        return None;
    }
    classify_custom_field(
        &def.schema_type,
        def.schema_items.as_deref(),
        def.schema_custom.as_deref(),
        def.multi,
    )
}

fn custom_kind_for_editable(field: &EditableField) -> Option<CustomFieldKind> {
    if is_builtin_sidebar_field(&field.key, field.schema_custom.as_deref()) {
        return None;
    }
    if field.schema_custom.as_deref().is_some_and(is_hidden_custom_type) {
        return None;
    }
    let multi = field.schema_multi
        || (field.schema_type == "array"
            && field.schema_items.as_deref() == Some("user")
            && field
                .schema_custom
                .as_deref()
                .is_some_and(|custom| custom.ends_with(":people") || custom.ends_with(":multiuserpicker")));
    classify_custom_field(
        &field.schema_type,
        field.schema_items.as_deref(),
        field.schema_custom.as_deref(),
        multi,
    )
}

/// Jira REST v3 custom field date-times are documented as ISO 8601
/// `yyyy-MM-dd'T'HH:mm:ss.SSSZ` (for example `2027-03-04T10:15:00.000+0000`):
/// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-fields/>
/// (and the issue update docs). Jira returns the offset without a colon.
const JIRA_DATETIME_FORMAT: &[time::format_description::FormatItem<'static>] = time::macros::format_description!(
    "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3][offset_hour sign:mandatory][offset_minute]"
);

/// Parses a date-time with an offset. Accepts colon or no-colon offsets and
/// `Z`, so older UI/cache values still normalise, but rejects naive values.
fn parse_datetime_with_offset(input: &str) -> Option<time::OffsetDateTime> {
    let trimmed = input.trim();
    if trimmed.len() < 20 || !trimmed.contains('T') {
        return None;
    }
    let normalized = if trimmed.ends_with('Z') || trimmed.ends_with('z') {
        let mut out = trimmed[..trimmed.len() - 1].to_owned();
        out.push('Z');
        out
    } else {
        let split = trimmed.len().saturating_sub(5);
        let (body, offset) = trimmed.split_at(split);
        let bytes = offset.as_bytes();
        if bytes.len() == 5
            && (bytes[0] == b'+' || bytes[0] == b'-')
            && bytes[3] != b':'
            && bytes[1..].iter().all(u8::is_ascii_digit)
        {
            format!("{body}{}:{}", &offset[..3], &offset[3..5])
        } else {
            trimmed.to_owned()
        }
    };
    time::OffsetDateTime::parse(&normalized, &time::format_description::well_known::Rfc3339).ok()
}

/// Normalises any accepted ISO date-time to Jira's documented
/// `yyyy-MM-dd'T'HH:mm:ss.SSS±HHMM` form before it goes in a PUT body.
fn normalise_iso_datetime(input: &str) -> Option<String> {
    let parsed = parse_datetime_with_offset(input)?;
    parsed.format(JIRA_DATETIME_FORMAT).ok()
}

fn option_id_from_value(value: &Value) -> Option<&str> {
    value.get("id").and_then(Value::as_str).filter(|id| !id.is_empty())
}

fn option_value_from_value(value: &Value) -> Option<&str> {
    value.get("value").or_else(|| value.get("name")).and_then(Value::as_str)
}

fn current_option_ids(current: Option<&Value>) -> Vec<String> {
    match current {
        Some(Value::Array(items)) => {
            items.iter().filter_map(option_id_from_value).map(str::to_owned).collect()
        }
        Some(value) => option_id_from_value(value).map(str::to_owned).into_iter().collect(),
        None => Vec::new(),
    }
}

fn current_option_values(current: Option<&Value>) -> Vec<String> {
    match current {
        Some(Value::Array(items)) => {
            items.iter().filter_map(option_value_from_value).map(str::to_owned).collect()
        }
        Some(value) => option_value_from_value(value).map(str::to_owned).into_iter().collect(),
        None => Vec::new(),
    }
}

/// Validates and normalises a generic custom field write against Jira's REST
/// v3 shapes:
/// - text/url/date/date-time: strings (or null to clear)
/// - number: a JSON number (or null)
/// - select: `{"id": "..."}` or `{"value": "..."}` (or null)
/// - multi select: an array of `{"id": "..."}` (or null)
/// - labels: an array of strings (or null)
///
/// Option fields must match editmeta `allowedValues` or the field's current
/// value. Undo (`allow_archived`) may restore options that were archived out
/// of `allowedValues` since the original write.
fn validate_custom_field_value(
    kind: CustomFieldKind,
    field: &EditableField,
    value: Value,
    current: Option<&Value>,
    allow_archived: bool,
) -> CommandResult<Value> {
    let label = field.name.as_str();
    let not_allowed =
        || CommandError::Invalid(format!("That value isn't available for {label} on this ticket."));
    match kind {
        CustomFieldKind::Text => match value {
            Value::Null => Ok(Value::Null),
            Value::String(text) => Ok(Value::String(text)),
            _ => Err(CommandError::Invalid(format!("{label} must be text."))),
        },
        CustomFieldKind::Number => match value {
            Value::Null => Ok(Value::Null),
            Value::Number(number) => Ok(Value::Number(number)),
            _ => Err(CommandError::Invalid(format!("{label} must be a number."))),
        },
        CustomFieldKind::Url => match value {
            Value::Null => Ok(Value::Null),
            Value::String(text) => {
                let trimmed = text.trim();
                let parsed = Url::parse(trimmed).ok();
                if trimmed.chars().any(char::is_whitespace)
                    || !parsed.is_some_and(|url| {
                        matches!(url.scheme(), "http" | "https") && url.host_str().is_some()
                    })
                {
                    return Err(CommandError::Invalid(format!("Use a full http or https link for {label}.")));
                }
                Ok(Value::String(trimmed.to_owned()))
            }
            _ => Err(CommandError::Invalid(format!("{label} must be a URL."))),
        },
        CustomFieldKind::Date => match value {
            Value::Null => Ok(Value::Null),
            Value::String(text) => {
                let trimmed = text.trim();
                if !is_due_date(trimmed) {
                    return Err(CommandError::Invalid(format!("Use a valid date for {label}.")));
                }
                Ok(Value::String(trimmed.to_owned()))
            }
            _ => Err(CommandError::Invalid(format!("Use a valid date for {label}."))),
        },
        CustomFieldKind::DateTime => match value {
            Value::Null => Ok(Value::Null),
            Value::String(text) => {
                let Some(normalised) = normalise_iso_datetime(&text) else {
                    return Err(CommandError::Invalid(format!(
                        "Use a date and time with an offset for {label}."
                    )));
                };
                Ok(Value::String(normalised))
            }
            _ => Err(CommandError::Invalid(format!("Use a date and time with an offset for {label}."))),
        },
        CustomFieldKind::Select => match value {
            Value::Null => Ok(Value::Null),
            Value::Object(object) => {
                if !object.keys().all(|key| key == "id" || key == "value" || key == "name" || key == "self") {
                    return Err(not_allowed());
                }
                let id = object.get("id").and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty());
                let text = object
                    .get("value")
                    .or_else(|| object.get("name"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty());
                if id.is_none() && text.is_none() {
                    return Err(not_allowed());
                }
                let allowed = &field.allowed_values;
                let current_ids = current_option_ids(current);
                let current_values = current_option_values(current);
                if let Some(id) = id {
                    let in_allowed = allowed.iter().any(|choice| choice.id == id);
                    let in_current = current_ids.iter().any(|existing| existing == id);
                    if !allow_archived && !allowed.is_empty() && !in_allowed && !in_current {
                        return Err(not_allowed());
                    }
                    if let Some(text) = text
                        && let Some(choice) = allowed.iter().find(|choice| choice.id == id)
                        && choice.name != text
                    {
                        return Err(not_allowed());
                    }
                    return Ok(json!({ "id": id }));
                }
                let text = text.unwrap_or_default();
                let choice = allowed.iter().find(|choice| choice.name.eq_ignore_ascii_case(text));
                if let Some(choice) = choice {
                    if !choice.id.is_empty() {
                        return Ok(json!({ "id": choice.id }));
                    }
                    return Ok(json!({ "value": choice.name }));
                }
                if current_values.iter().any(|existing| existing.eq_ignore_ascii_case(text)) {
                    if let Some(current_id) =
                        current.and_then(|value| option_id_from_value(value)).filter(|id| !id.is_empty())
                    {
                        return Ok(json!({ "id": current_id }));
                    }
                    return Ok(json!({ "value": text }));
                }
                if allow_archived || (allowed.is_empty() && current.is_none()) {
                    return Ok(json!({ "value": text }));
                }
                Err(not_allowed())
            }
            _ => Err(not_allowed()),
        },
        CustomFieldKind::MultiSelect => match value {
            Value::Null => Ok(Value::Null),
            Value::Array(items) => {
                if items.is_empty() {
                    return Ok(Value::Null);
                }
                let allowed = &field.allowed_values;
                let current_ids = current_option_ids(current);
                let mut ids: Vec<String> = Vec::new();
                for item in items {
                    let Some(object) = item.as_object() else {
                        return Err(not_allowed());
                    };
                    let id = object.get("id").and_then(Value::as_str).map(str::trim);
                    let text = object
                        .get("value")
                        .or_else(|| object.get("name"))
                        .and_then(Value::as_str)
                        .map(str::trim);
                    let resolved = if let Some(id) = id.filter(|id| !id.is_empty()) {
                        let in_allowed = allowed.iter().any(|choice| choice.id == id);
                        let in_current = current_ids.iter().any(|existing| existing == id);
                        if !allow_archived && !allowed.is_empty() && !in_allowed && !in_current {
                            return Err(not_allowed());
                        }
                        Some(id.to_owned())
                    } else if let Some(text) = text.filter(|text| !text.is_empty()) {
                        allowed
                            .iter()
                            .find(|choice| choice.name.eq_ignore_ascii_case(text) && !choice.id.is_empty())
                            .map(|choice| choice.id.clone())
                            .or_else(|| {
                                if allow_archived || allowed.is_empty() {
                                    Some(text.to_owned())
                                } else {
                                    None
                                }
                            })
                    } else {
                        None
                    };
                    let Some(id) = resolved else {
                        return Err(not_allowed());
                    };
                    if !ids.contains(&id) {
                        ids.push(id);
                    }
                }
                Ok(Value::Array(ids.into_iter().map(|id| json!({ "id": id })).collect()))
            }
            _ => Err(CommandError::Invalid(format!("{label} must be a list."))),
        },
        CustomFieldKind::Labels => match value {
            Value::Null => Ok(Value::Null),
            Value::Array(items) => {
                let mut labels: Vec<String> = Vec::new();
                for item in items {
                    let Some(label_text) = item.as_str() else {
                        return Err(CommandError::Invalid(format!("{label} must be a list of labels.")));
                    };
                    let label_text = label_text.trim();
                    if label_text.is_empty() || label_text.chars().any(char::is_whitespace) {
                        return Err(CommandError::Invalid("Labels can't be empty or contain spaces.".into()));
                    }
                    if !labels.iter().any(|existing| existing.eq_ignore_ascii_case(label_text)) {
                        labels.push(label_text.to_owned());
                    }
                }
                if labels.is_empty() {
                    Ok(Value::Null)
                } else {
                    Ok(Value::Array(labels.into_iter().map(Value::String).collect()))
                }
            }
            _ => Err(CommandError::Invalid(format!("{label} must be a list of labels."))),
        },
        CustomFieldKind::User => match value {
            Value::Null => Ok(Value::Null),
            Value::Object(object) => {
                let Some(account_id) = object
                    .get("accountId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                else {
                    return Err(CommandError::Invalid("Pick a person first.".into()));
                };
                if object.keys().any(|key| key != "accountId") {
                    return Err(CommandError::Invalid("A user field needs only an accountId.".into()));
                }
                if !field.allowed_values.is_empty()
                    && !field.allowed_values.iter().any(|choice| choice.id == account_id)
                {
                    return Err(CommandError::Invalid(format!(
                        "That user isn't available for {label} on this ticket."
                    )));
                }
                Ok(json!({ "accountId": account_id }))
            }
            _ => Err(CommandError::Invalid("Pick a person first.".into())),
        },
        CustomFieldKind::MultiUser => Err(CommandError::Invalid("Add or remove people instead.".into())),
        CustomFieldKind::Paragraph
        | CustomFieldKind::Cascading
        | CustomFieldKind::Versions
        | CustomFieldKind::Groups => {
            Err(CommandError::Invalid(format!("{label} is read only on this ticket.")))
        }
    }
}

fn label_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default()
}

fn custom_field_cache_row(
    field_id: &str,
    name: &str,
    kind: CustomFieldKind,
    value: &Value,
    now: Millis,
) -> CustomFieldRow {
    let serialized = value.to_string();
    let too_large = serialized.len() > MAX_CUSTOM_FIELD_BYTES;
    CustomFieldRow {
        field_id: field_id.to_owned(),
        name: name.to_owned(),
        kind: kind.as_str().to_owned(),
        value_json: if too_large { "null".to_owned() } else { serialized },
        too_large,
        fetched_at: now,
    }
}

fn empty_custom_value(kind: CustomFieldKind, value: &Value) -> bool {
    value.is_null()
        || (value.as_array().is_some_and(Vec::is_empty)
            && matches!(kind, CustomFieldKind::MultiSelect | CustomFieldKind::Labels))
}

fn option_identity(value: &Value, field: &EditableField) -> Option<String> {
    if let Some(id) = option_id_from_value(value) {
        return Some(id.to_owned());
    }
    if let Some(text) = option_value_from_value(value).map(str::trim).filter(|t| !t.is_empty()) {
        if let Some(choice) =
            field.allowed_values.iter().find(|choice| choice.name.eq_ignore_ascii_case(text))
        {
            if !choice.id.is_empty() {
                return Some(choice.id.clone());
            }
            return Some(choice.name.clone());
        }
        return Some(text.to_owned());
    }
    None
}

/// Compares a fresh Jira field value with what a write set (Undo's expected
/// value) using normalised forms: option ids, account ids, sorted labels,
/// numbers numerically and date-times as instants.
fn custom_values_equal(
    kind: CustomFieldKind,
    field: &EditableField,
    fresh: &Value,
    expected: &Value,
) -> bool {
    if empty_custom_value(kind, fresh) && empty_custom_value(kind, expected) {
        return true;
    }
    match kind {
        CustomFieldKind::Select => option_identity(fresh, field) == option_identity(expected, field),
        CustomFieldKind::MultiSelect => {
            let mut left: Vec<String> =
                fresh.as_array().into_iter().flatten().filter_map(|v| option_identity(v, field)).collect();
            let mut right: Vec<String> =
                expected.as_array().into_iter().flatten().filter_map(|v| option_identity(v, field)).collect();
            left.sort();
            left.dedup();
            right.sort();
            right.dedup();
            left == right
        }
        CustomFieldKind::Labels => {
            let mut left: Vec<String> =
                fresh.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
            let mut right: Vec<String> = expected
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            left.sort();
            right.sort();
            left == right
        }
        CustomFieldKind::User => {
            fresh.get("accountId").and_then(Value::as_str)
                == expected.get("accountId").and_then(Value::as_str)
        }
        CustomFieldKind::Number => match (fresh.as_f64(), expected.as_f64()) {
            (Some(a), Some(b)) => a == b,
            (None, None) => fresh.is_null() && expected.is_null(),
            _ => false,
        },
        CustomFieldKind::DateTime => match (
            fresh.as_str().and_then(parse_datetime_with_offset),
            expected.as_str().and_then(parse_datetime_with_offset),
        ) {
            (Some(a), Some(b)) => a.unix_timestamp_nanos() == b.unix_timestamp_nanos(),
            _ => fresh.as_str().map(str::trim) == expected.as_str().map(str::trim),
        },
        CustomFieldKind::Date => fresh.as_str().map(str::trim) == expected.as_str().map(str::trim),
        _ => fresh == expected,
    }
}

/// The Service Management people fields the sidebar can edit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PeopleFieldKind {
    Participants,
    Approvers,
}

impl PeopleFieldKind {
    fn schema(self) -> &'static str {
        match self {
            Self::Participants => "com.atlassian.servicedesk:sd-request-participants",
            Self::Approvers => "com.atlassian.servicedesk:sd-approvers",
        }
    }

    fn field_id(self) -> &'static str {
        match self {
            Self::Participants => "Request participants",
            Self::Approvers => "Approvers",
        }
    }
}

fn merge_people(issue: &mut Issue, kind: PeopleFieldKind, add: &[String], remove: &[String]) {
    let people = match kind {
        PeopleFieldKind::Participants => &mut issue.request_participants,
        PeopleFieldKind::Approvers => &mut issue.approvers,
    };
    people.retain(|person| !remove.contains(&person.account_id));
    for id in add {
        if !people.iter().any(|person| person.account_id == *id) {
            people.push(UserRef {
                account_id: id.clone(),
                display_name: id.clone(),
                kind: quay_core::AccountKind::Unknown,
                email: None,
                avatar_url: None,
            });
        }
    }
}

fn people_value(account_ids: &[String], multi: bool) -> Value {
    if multi {
        Value::Array(account_ids.iter().map(|id| json!({ "accountId": id })).collect())
    } else {
        account_ids.first().map_or(Value::Null, |id| json!({ "accountId": id }))
    }
}

fn account_ids_from_value(value: &Value, multi: bool) -> Option<Vec<String>> {
    match value {
        Value::Null => Some(Vec::new()),
        Value::Array(items) => {
            let mut ids = Vec::with_capacity(items.len());
            for item in items {
                let id = item.get("accountId").and_then(Value::as_str)?;
                if !ids.iter().any(|existing: &String| existing == id) {
                    ids.push(id.to_owned());
                }
            }
            Some(ids)
        }
        Value::Object(map) if !multi => {
            map.get("accountId").and_then(Value::as_str).map(|id| vec![id.to_owned()])
        }
        _ => None,
    }
}

/// The pieces a Jira-backed ticket command needs.
pub(crate) struct TicketClient {
    pub(crate) store: Store,
    pub(crate) client: JiraClient,
    pub(crate) connection: Connection,
    pub(crate) count_query: String,
    pub(crate) write_locks: TicketWriteLocks,
}

/// Most images one reply can carry, and their total size.
const MAX_IMAGES_PER_COMMENT: usize = 10;
const MAX_IMAGE_BYTES_PER_COMMENT: usize = 40 * 1024 * 1024;

fn validate_image_uploads(images: &[ImageUpload]) -> CommandResult<Vec<(u32, u32)>> {
    if images.len() > MAX_IMAGES_PER_COMMENT {
        return Err(CommandError::Invalid("Up to 10 images per reply".into()));
    }
    let total: usize = images.iter().map(|image| image.bytes.len()).sum();
    if total > MAX_IMAGE_BYTES_PER_COMMENT {
        return Err(CommandError::Invalid("Those images are too large to send together".into()));
    }
    let mut keys = std::collections::HashSet::new();
    let mut dimensions = Vec::with_capacity(images.len());
    for image in images {
        let key = image.placeholder_key.as_str();
        if key.is_empty()
            || key.len() > 64
            || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            || !keys.insert(key)
        {
            return Err(CommandError::Invalid("That image placeholder isn't valid".into()));
        }
        if image.name.is_empty()
            || image.name.len() > 255
            || image.name.chars().any(|c| c.is_control() || c == '/' || c == '\\')
        {
            return Err(CommandError::Invalid("That image filename isn't valid".into()));
        }
        let dims = quay_jira::media::validate_upload_image(&image.mime, &image.bytes)
            .map_err(CommandError::Invalid)?;
        dimensions.push(dims);
    }
    Ok(dimensions)
}

/// Sent when an internal note can't be kept internal, so nothing is posted.
pub(crate) const INTERNAL_NOTE_REFUSED: &str = "This ticket can't take internal notes. Nothing was sent.";

#[derive(Debug, Clone, Copy)]
struct TicketCommentKind {
    service_desk: bool,
    /// The issue has a Service Management request type, so the servicedeskapi
    /// request comment endpoint can be used for plain text.
    request_type: bool,
}

impl TicketClient {
    pub(crate) async fn from_state(state: &AppState) -> CommandResult<Self> {
        let (connection, client) = state.live_session().await?;
        let count_query = count_query(&state.count_statuses().await?);
        Ok(Self {
            store: state.store.clone(),
            client,
            connection,
            count_query,
            write_locks: state.ticket_writes.clone(),
        })
    }

    pub(crate) async fn db<T, F>(&self, f: F) -> CommandResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&Store) -> quay_store::Result<T> + Send + 'static,
    {
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || f(&store))
            .await
            .map_err(|_| CommandError::Storage("task failed".into()))?
            .map_err(|e| CommandError::Storage(e.to_string()))
    }

    async fn load(&self, key: &str) -> CommandResult<Option<Ticket>> {
        let connection = self.connection.clone();
        let query = self.count_query.clone();
        let key = normalise_key(key);
        self.db(move |s| build_ticket(s, &connection, &query, &key)).await
    }

    async fn refresh(&self, key: &str, sink: &dyn SyncSink) -> CommandResult<Option<Ticket>> {
        let key = normalise_key(key);
        let meta = match self.client.editmeta(&key).await {
            Ok(meta) => meta,
            Err(JiraError::NotFound) => return Ok(None),
            Err(error) => return Err(ticket_error(error)),
        };
        let approvers_ids = self.client.approvers_fields().await.map_err(ticket_error)?;
        let approvers_field = approvers_field_key_for(&meta, &approvers_ids);
        let participants_field = meta
            .fields
            .iter()
            .find(|field| {
                field.schema_custom.as_deref() == Some("com.atlassian.servicedesk:sd-request-participants")
            })
            .map(|field| field.key.clone());
        let catalog = self.client.field_catalog().await.map_err(ticket_error)?;
        let mut custom_targets: Vec<(String, String, CustomFieldKind)> = Vec::new();
        for def in &catalog {
            if let Some(kind) = custom_kind_for_def(def, &approvers_ids)
                && !custom_targets.iter().any(|(id, _, _)| id == &def.id)
            {
                custom_targets.push((def.id.clone(), def.name.clone(), kind));
            }
        }
        for field in &meta.fields {
            if is_approvers_key(&approvers_ids, &field.key)
                || custom_targets.iter().any(|(id, _, _)| id.eq_ignore_ascii_case(&field.key))
            {
                continue;
            }
            if let Some(kind) = custom_kind_for_editable(field) {
                custom_targets.push((field.key.clone(), field.name.clone(), kind));
            }
        }
        let custom_field_ids: Vec<String> = custom_targets.iter().map(|(id, _, _)| id.clone()).collect();
        let Some(detail) = self
            .client
            .issue_with_attachments_for_ticket_fields(
                &key,
                approvers_field.as_deref(),
                participants_field.as_deref(),
                &custom_field_ids,
            )
            .await
            .map_err(ticket_error)?
        else {
            return Ok(None);
        };
        let issue = detail.issue;
        let attachments = detail.attachments;
        let comments = self.client.comments(&issue.id).await.map_err(ticket_error)?;
        let changelog = self.client.changelog(&issue.id).await.map_err(ticket_error)?;
        let fetched_at = now_ms();
        let mut upserts = Vec::new();
        let mut clears = Vec::new();
        for (field_id, name, kind) in &custom_targets {
            let Some(value) = detail.custom_field_values.get(field_id) else {
                // Absent from the response: keep the cached value.
                continue;
            };
            let is_empty_array = value.as_array().is_some_and(|items| items.is_empty());
            if value.is_null() || is_empty_array {
                clears.push(field_id.clone());
            } else {
                upserts.push(custom_field_cache_row(field_id, name, *kind, value, fetched_at));
            }
        }
        let keep: Vec<String> = custom_targets.iter().map(|(id, _, _)| id.clone()).collect();
        let stored = issue.clone();
        self.db(move |s| {
            s.upsert_issues(std::slice::from_ref(&stored))?;
            s.apply_custom_field_refresh(&stored.id, &upserts, &clears, &keep)?;
            s.replace_comments(&stored.id, &comments)?;
            s.replace_changelog(&stored.id, &changelog)?;
            s.replace_attachments(&stored.id, &attachments)?;
            s.set_ticket_fetched_at(&stored.id, fetched_at)?;
            Ok(())
        })
        .await?;
        sink.changed(CacheChanged { keys: vec![issue.key.clone()], ..CacheChanged::default() });
        self.load(&issue.key).await
    }

    /// Refreshes after a write. The write already succeeded, so a failed
    /// refresh must not look like a failed write (the user might send it
    /// again): fall back to the cached ticket and let the next sync catch up.
    pub(crate) async fn require_refresh(&self, key: &str, sink: &dyn SyncSink) -> CommandResult<Ticket> {
        self.require_refresh_merged(key, sink, |_| {}).await
    }

    /// As `require_refresh`, but if the refresh fails the written field is
    /// merged into the cached ticket so the interface keeps the new value
    /// until sync reconciles.
    async fn require_refresh_merged<F>(
        &self,
        key: &str,
        sink: &dyn SyncSink,
        merge: F,
    ) -> CommandResult<Ticket>
    where
        F: FnOnce(&mut Issue),
    {
        let note_key = normalise_key(key);
        let _ = self.db(move |s| s.note_own_write(&note_key, now_ms())).await;
        match self.refresh(key, sink).await {
            Ok(Some(ticket)) => Ok(ticket),
            Ok(None) => Err(CommandError::Invalid("The ticket no longer exists".into())),
            Err(e) => {
                tracing::warn!(%key, "refresh after a successful write failed: {e}");
                let Some(mut ticket) = self.load(key).await? else {
                    return Err(e);
                };
                merge(&mut ticket.issue);
                Ok(ticket)
            }
        }
    }

    async fn transitions(&self, key: &str) -> CommandResult<Vec<Transition>> {
        let key = normalise_key(key);
        let transitions = self.client.transitions(&key).await.map_err(ticket_error)?;
        Ok(transitions
            .into_iter()
            .map(|t| Transition { id: t.id, name: t.name, to: t.to, has_screen: t.has_screen })
            .collect())
    }

    async fn priorities(&self, key: &str) -> CommandResult<Vec<Priority>> {
        let key = normalise_key(key);
        self.client.priorities(&key).await.map_err(ticket_error)
    }

    async fn assignable_users(&self, key: &str, query: &str) -> CommandResult<Vec<UserRef>> {
        let key = normalise_key(key);
        self.client.assignable_users(&key, query).await.map_err(ticket_error)
    }

    async fn reporter_users(&self, query: &str) -> CommandResult<Vec<UserRef>> {
        self.client.reporter_candidates(query).await.map_err(ticket_error)
    }

    async fn transition(&self, key: &str, transition_id: &str, sink: &dyn SyncSink) -> CommandResult<Ticket> {
        let key = normalise_key(key);
        self.client.transition_issue(&key, transition_id).await.map_err(ticket_error)?;
        self.require_refresh(&key, sink).await
    }

    async fn assign(
        &self,
        key: &str,
        account_id: Option<&str>,
        sink: &dyn SyncSink,
    ) -> CommandResult<Ticket> {
        let key = normalise_key(key);
        self.client.assign_issue(&key, account_id).await.map_err(ticket_error)?;
        self.require_refresh(&key, sink).await
    }

    async fn set_priority(&self, key: &str, priority_id: &str, sink: &dyn SyncSink) -> CommandResult<Ticket> {
        let key = normalise_key(key);
        self.client.set_issue_priority(&key, priority_id).await.map_err(ticket_error)?;
        self.require_refresh(&key, sink).await
    }

    async fn fields(&self, key: &str) -> CommandResult<TicketFields> {
        let key = normalise_key(key);
        let meta = self.client.editmeta(&key).await.map_err(ticket_error)?;
        let approvers_ids = self.client.approvers_fields().await.map_err(ticket_error)?;
        let catalog = self.client.field_catalog().await.map_err(ticket_error)?;
        let has_approvers_field = !approvers_ids.is_empty();
        let approvers_field_key = approvers_field_key_for(&meta, &approvers_ids);
        let mut custom_fields: Vec<CustomFieldDef> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for def in &catalog {
            if let Some(kind) = custom_kind_for_def(def, &approvers_ids)
                && !seen.iter().any(|id| id.eq_ignore_ascii_case(&def.id))
            {
                seen.push(def.id.clone());
                custom_fields.push(CustomFieldDef { id: def.id.clone(), name: def.name.clone(), kind });
            }
        }
        for field in &meta.fields {
            if is_approvers_key(&approvers_ids, &field.key)
                || seen.iter().any(|id| id.eq_ignore_ascii_case(&field.key))
            {
                continue;
            }
            if let Some(kind) = custom_kind_for_editable(field) {
                seen.push(field.key.clone());
                custom_fields.push(CustomFieldDef { id: field.key.clone(), name: field.name.clone(), kind });
            }
        }
        Ok(TicketFields {
            fields: meta
                .fields
                .into_iter()
                .map(|field| TicketField {
                    key: field.key,
                    name: field.name,
                    schema_type: field.schema_type,
                    schema_items: field.schema_items,
                    schema_custom: field.schema_custom,
                    operations: field.operations,
                    allowed_values: field.allowed_values,
                })
                .collect(),
            has_approvers_field,
            approvers_field_key,
            custom_fields,
        })
    }

    async fn editable_field(&self, key: &str, field_key: &str, label: &str) -> CommandResult<EditableField> {
        let meta = self.client.editmeta(key).await.map_err(ticket_error)?;
        meta.fields
            .into_iter()
            .find(|field| field.key.eq_ignore_ascii_case(field_key))
            .ok_or_else(|| CommandError::Invalid(format!("{label} can't be changed on this ticket.")))
    }

    pub(crate) async fn lock_writes(&self, key: &str) -> TicketWriteGuard<'_> {
        let key = normalise_key(key);
        let guard = self.write_locks.lock(&key).await;
        TicketWriteGuard { locks: &self.write_locks, key, guard: Some(guard) }
    }

    /// `PUT /rest/api/3/issue/{key}` never retries a 5xx here: a field edit
    /// that may have reached Jira is reported rather than sent again.
    async fn write_fields_unlocked<F>(
        &self,
        key: &str,
        body: &Value,
        sink: &dyn SyncSink,
        merge: F,
    ) -> CommandResult<Ticket>
    where
        F: FnOnce(&mut Issue),
    {
        self.client.update_issue_fields_once(key, body).await.map_err(ticket_error)?;
        self.require_refresh_merged(key, sink, merge).await
    }

    /// Writes for one ticket are serialised around the PUT and its refresh.
    async fn write_fields<F>(
        &self,
        key: &str,
        body: Value,
        sink: &dyn SyncSink,
        merge: F,
    ) -> CommandResult<Ticket>
    where
        F: FnOnce(&mut Issue),
    {
        let key = normalise_key(key);
        let _guard = self.lock_writes(&key).await;
        self.write_fields_unlocked(&key, &body, sink, merge).await
    }

    async fn set_people(
        &self,
        key: &str,
        kind: PeopleFieldKind,
        field_key: &str,
        add: Vec<String>,
        remove: Vec<String>,
        sink: &dyn SyncSink,
    ) -> CommandResult<Ticket> {
        let label = kind.field_id();
        let clean = |values: &[String]| -> CommandResult<Vec<String>> {
            let mut out = Vec::new();
            for value in values {
                let id = value.trim();
                if id.is_empty() {
                    return Err(CommandError::Invalid("Pick a person first.".into()));
                }
                if !out.iter().any(|existing: &String| existing == id) {
                    out.push(id.to_owned());
                }
            }
            Ok(out)
        };
        let add = clean(&add)?;
        let remove = clean(&remove)?;
        if add.is_empty() && remove.is_empty() {
            return Err(CommandError::Invalid("Add or remove a person first.".into()));
        }
        if add.iter().any(|id| remove.contains(id)) {
            return Err(CommandError::Invalid("A person can't be both added and removed.".into()));
        }
        let key = normalise_key(key);
        let _guard = self.lock_writes(&key).await;
        let unchanged = || CommandError::Invalid(format!("{label} can't be changed on this ticket."));
        if field_key.trim().is_empty() {
            return Err(unchanged());
        }
        // Resolve the exact editmeta field the interface chose, validating its
        // schema server-side so duplicate same-schema fields use the one on
        // this ticket's edit screen. Approvers may be an sd-approvers field
        // or a user-list picker named Approvers, so it is matched against the
        // site's discovered Approvers field ids.
        let meta = self.client.editmeta(&key).await.map_err(ticket_error)?;
        let approver_ids = match kind {
            PeopleFieldKind::Approvers => self.client.approvers_fields().await.map_err(ticket_error)?,
            PeopleFieldKind::Participants => Vec::new(),
        };
        let field = meta
            .fields
            .into_iter()
            .find(|field| {
                field.key.eq_ignore_ascii_case(field_key.trim())
                    && match kind {
                        PeopleFieldKind::Participants => {
                            field.schema_custom.as_deref() == Some(kind.schema())
                        }
                        PeopleFieldKind::Approvers => {
                            approver_ids.iter().any(|id| id.eq_ignore_ascii_case(&field.key))
                        }
                    }
            })
            .ok_or_else(unchanged)?;
        self.apply_people_field_change(&key, &field, &add, &remove, true).await?;
        let merge_add = add;
        let merge_remove = remove;
        self.require_refresh_merged(&key, sink, move |issue| {
            merge_people(issue, kind, &merge_add, &merge_remove);
        })
        .await
    }

    async fn cached_custom_value(&self, key: &str, field_id: &str) -> CommandResult<Option<Value>> {
        let key = key.to_owned();
        let field_id = field_id.to_owned();
        self.db(move |s| {
            let Some(issue) = s.get_issue(&key)? else {
                return Ok(None);
            };
            let rows = s.list_custom_fields(&issue.id)?;
            let Some(row) = rows.into_iter().find(|row| row.field_id == field_id) else {
                return Ok(None);
            };
            Ok(serde_json::from_str::<Value>(&row.value_json).ok())
        })
        .await
    }

    async fn read_custom_field_fresh(&self, key: &str, field_id: &str) -> CommandResult<Option<Value>> {
        let fields =
            self.client.issue_field_values(key, &[field_id.to_owned()]).await.map_err(ticket_error)?;
        Ok(fields.get(field_id).cloned())
    }

    async fn write_custom_cache(
        &self,
        key: &str,
        field_id: &str,
        name: &str,
        value: Option<(CustomFieldKind, &Value)>,
    ) -> CommandResult<()> {
        let key = key.to_owned();
        let field_id = field_id.to_owned();
        let name = name.to_owned();
        let value = value.map(|(kind, value)| (kind, value.clone()));
        self.db(move |s| {
            let Some(issue) = s.get_issue(&key)? else {
                return Ok(());
            };
            match value {
                Some((kind, value)) => {
                    let row = custom_field_cache_row(&field_id, &name, kind, &value, now_ms());
                    s.save_custom_field(&issue.id, Some(&row), &field_id)?;
                }
                None => {
                    s.save_custom_field(&issue.id, None, &field_id)?;
                }
            }
            Ok(())
        })
        .await
    }

    /// Merges an add/remove people change into the cached value so a failed
    /// refresh after the write still shows the new list. Existing person
    /// objects keep their names and photos; new people have only an account id
    /// until the next refresh (or the interface's optimistic pick).
    async fn merge_cached_people(
        &self,
        key: &str,
        field_id: &str,
        name: &str,
        add: &[String],
        remove: &[String],
    ) -> CommandResult<()> {
        let key = key.to_owned();
        let field_id = field_id.to_owned();
        let name = name.to_owned();
        let add = add.to_vec();
        let remove = remove.to_vec();
        self.db(move |s| {
            let Some(issue) = s.get_issue(&key)? else {
                return Ok(());
            };
            let row = s.list_custom_fields(&issue.id)?.into_iter().find(|row| row.field_id == field_id);
            let (row_name, items) = match row {
                Some(row) if row.kind == CustomFieldKind::MultiUser.as_str() && !row.too_large => {
                    let items = match serde_json::from_str::<Value>(&row.value_json) {
                        Ok(Value::Array(items)) => items,
                        _ => Vec::new(),
                    };
                    let row_name = if row.name.trim().is_empty() { name } else { row.name };
                    (row_name, items)
                }
                Some(_) => return Ok(()),
                None => (name, Vec::new()),
            };
            let mut next: Vec<Value> = items
                .into_iter()
                .filter(|item| {
                    item.get("accountId")
                        .and_then(Value::as_str)
                        .is_none_or(|id| !remove.iter().any(|gone| gone == id))
                })
                .collect();
            for id in add {
                if !next.iter().any(|item| item.get("accountId").and_then(Value::as_str) == Some(id.as_str()))
                {
                    next.push(json!({ "accountId": id }));
                }
            }
            if next.is_empty() {
                s.save_custom_field(&issue.id, None, &field_id)?;
            } else {
                let value = Value::Array(next);
                let row = custom_field_cache_row(
                    &field_id,
                    &row_name,
                    CustomFieldKind::MultiUser,
                    &value,
                    now_ms(),
                );
                s.save_custom_field(&issue.id, Some(&row), &field_id)?;
            }
            Ok(())
        })
        .await
    }

    fn clean_account_ids(values: &[String]) -> CommandResult<Vec<String>> {
        let mut out: Vec<String> = Vec::new();
        for value in values {
            let id = value.trim();
            if id.is_empty() {
                return Err(CommandError::Invalid("Pick a person first.".into()));
            }
            if !out.iter().any(|existing| existing == id) {
                out.push(id.to_owned());
            }
        }
        Ok(out)
    }

    /// One generic path for custom field writes. Holds the per-ticket write
    /// lock, checks the field is on the ticket's editmeta with the needed
    /// operation, validates the value shape for its type, sends one
    /// `PUT /rest/api/3/issue/{key}` (never retried on 5xx), updates the cached
    /// row so a failed refresh keeps the written value, then refreshes.
    async fn set_custom_field(
        &self,
        key: &str,
        field_key: &str,
        change: CustomFieldChange,
        sink: &dyn SyncSink,
    ) -> CommandResult<Ticket> {
        let key = normalise_key(key);
        let field_trimmed = field_key.trim();
        if field_trimmed.is_empty() {
            return Err(CommandError::Invalid("Choose a field first.".into()));
        }
        let _guard = self.lock_writes(&key).await;
        let meta = self.client.editmeta(&key).await.map_err(ticket_error)?;
        let field = meta
            .fields
            .into_iter()
            .find(|field| field.key.eq_ignore_ascii_case(field_trimmed))
            .ok_or_else(|| CommandError::Invalid("That field can't be changed on this ticket.".into()))?;
        let kind = custom_kind_for_editable(&field).ok_or_else(|| {
            CommandError::Invalid(format!("{} can't be changed on this ticket.", field.name))
        })?;
        if kind.is_read_only() {
            return Err(CommandError::Invalid(format!("{} is read only on this ticket.", field.name)));
        }
        let field_id = field.key.clone();
        let field_name = field.name.clone();
        if kind == CustomFieldKind::MultiUser {
            if change.value_json.is_some() || change.expected_json.is_some() {
                return Err(CommandError::Invalid("Add or remove people instead.".into()));
            }
            let add = Self::clean_account_ids(&change.add)?;
            let remove = Self::clean_account_ids(&change.remove)?;
            if add.is_empty() && remove.is_empty() {
                return Err(CommandError::Invalid("Add or remove a person first.".into()));
            }
            if add.iter().any(|id| remove.contains(id)) {
                return Err(CommandError::Invalid("A person can't be both added and removed.".into()));
            }
            if !field.allowed_values.is_empty()
                && add.iter().any(|id| !field.allowed_values.iter().any(|choice| choice.id == *id))
            {
                return Err(CommandError::Invalid(format!(
                    "That user isn't available for {field_name} on this ticket."
                )));
            }
            self.apply_people_field_change(&key, &field, &add, &remove, true).await?;
            if let Err(error) = self.merge_cached_people(&key, &field_id, &field_name, &add, &remove).await {
                tracing::warn!(%key, field = %field_id, %error, "couldn't update cached people field after a successful write");
            }
            return self.require_refresh(&key, sink).await;
        }
        let use_label_ops = kind == CustomFieldKind::Labels
            && field.operations.iter().any(|op| op == "add")
            && field.operations.iter().any(|op| op == "remove");
        if !use_label_ops {
            let supports_set = field.operations.is_empty() || field.operations.iter().any(|op| op == "set");
            if !supports_set {
                return Err(CommandError::Invalid(format!("{field_name} can't be changed on this ticket.")));
            }
        }
        if !change.add.is_empty() || !change.remove.is_empty() {
            return Err(CommandError::Invalid("Use a value for this field.".into()));
        }
        let expected: Option<Value> = match change.expected_json {
            Some(raw) => Some(
                serde_json::from_str(&raw)
                    .map_err(|_| CommandError::Invalid("That expected value isn't valid.".into()))?,
            ),
            None => None,
        };
        let Some(raw) = change.value_json else {
            return Err(CommandError::Invalid("Choose a value first.".into()));
        };
        let value: Value = serde_json::from_str(&raw)
            .map_err(|_| CommandError::Invalid("That value isn't valid.".into()))?;
        let need_fresh = expected.is_some() || use_label_ops;
        let fresh = if need_fresh { self.read_custom_field_fresh(&key, &field_id).await? } else { None };
        if let Some(expected) = &expected {
            let changed = || {
                CommandError::Invalid(format!(
                    "{field_name} changed in Jira since your edit, so Undo did nothing."
                ))
            };
            let Some(fresh_value) = &fresh else {
                return Err(changed());
            };
            if !custom_values_equal(kind, &field, fresh_value, expected) {
                return Err(changed());
            }
        }
        let current = if expected.is_some() || (use_label_ops && fresh.is_some()) {
            fresh
        } else {
            self.cached_custom_value(&key, &field_id).await?
        };
        let normalized =
            validate_custom_field_value(kind, &field, value, current.as_ref(), expected.is_some())?;
        if use_label_ops {
            let old_labels = label_list(current.as_ref());
            let new_labels = label_list(Some(&normalized));
            let mut ops: Vec<Value> = Vec::new();
            for label in &new_labels {
                if !old_labels.contains(label) {
                    ops.push(json!({ "add": label }));
                }
            }
            for label in &old_labels {
                if !new_labels.contains(label) {
                    ops.push(json!({ "remove": label }));
                }
            }
            if !ops.is_empty() {
                let mut update = serde_json::Map::new();
                update.insert(field_id.clone(), Value::Array(ops));
                let body = json!({ "update": update });
                self.client.update_issue_fields_once(&key, &body).await.map_err(ticket_error)?;
            }
        } else {
            let mut fields = serde_json::Map::new();
            fields.insert(field_id.clone(), normalized.clone());
            let body = json!({ "fields": fields });
            self.client.update_issue_fields_once(&key, &body).await.map_err(ticket_error)?;
        }
        let cache_result = if normalized.is_null() {
            self.write_custom_cache(&key, &field_id, &field_name, None).await
        } else {
            self.write_custom_cache(&key, &field_id, &field_name, Some((kind, &normalized))).await
        };
        if let Err(error) = cache_result {
            tracing::warn!(%key, field = %field_id, %error, "couldn't update cached custom field after a successful write");
        }
        self.require_refresh(&key, sink).await
    }

    /// Applies an add/remove change to one people field under the caller's
    /// ticket write lock. Uses editmeta `add`/`remove` operations when both
    /// needed verbs are listed; otherwise (or after any 400 on the update
    /// attempt) reads only that field fresh and sets the full list. A fresh
    /// read that omits the field is refused rather than treating it as empty.
    pub(crate) async fn apply_people_field_change(
        &self,
        key: &str,
        field: &EditableField,
        add: &[String],
        remove: &[String],
        multi: bool,
    ) -> CommandResult<()> {
        let field_id = field.key.as_str();
        let label = field.name.as_str();
        let operations = &field.operations;
        let explicit = |op: &str| operations.iter().any(|value| value == op);
        let use_operations = !operations.is_empty()
            && (add.is_empty() || explicit("add"))
            && (remove.is_empty() || explicit("remove"));
        let can_set = operations.is_empty() || explicit("set");
        if use_operations {
            let mut ops: Vec<Value> = Vec::with_capacity(add.len() + remove.len());
            for id in add {
                ops.push(json!({ "add": { "accountId": id } }));
            }
            for id in remove {
                ops.push(json!({ "remove": { "accountId": id } }));
            }
            let body = json!({ "update": { field_id: ops } });
            match self.client.update_issue_fields_once(key, &body).await {
                Ok(()) => return Ok(()),
                // Any 400 on the first update attempt wrote nothing: fall
                // back once to the locked fresh-read-and-set path when set is
                // allowed. Non-400 errors are never retried.
                Err(JiraError::Http { status: 400, .. }) if can_set => {}
                Err(error) => return Err(ticket_error(error)),
            }
        } else if !can_set {
            return Err(CommandError::Invalid(format!("{label} can't be changed on this ticket.")));
        }
        let current = self.read_people_field(key, field_id, label, multi).await?;
        let mut next: Vec<String> = current.into_iter().filter(|id| !remove.contains(id)).collect();
        for id in add {
            if !next.iter().any(|existing| existing == id) {
                next.push(id.clone());
            }
        }
        let body = json!({ "fields": { field_id: people_value(&next, multi) } });
        self.client.update_issue_fields_once(key, &body).await.map_err(ticket_error)
    }

    async fn read_people_field(
        &self,
        key: &str,
        field_id: &str,
        label: &str,
        multi: bool,
    ) -> CommandResult<Vec<String>> {
        let fields =
            self.client.issue_field_values(key, &[field_id.to_owned()]).await.map_err(ticket_error)?;
        let Some(value) = fields.get(field_id) else {
            return Err(CommandError::Invalid(format!(
                "Couldn't read the current {label}, so nothing was changed."
            )));
        };
        account_ids_from_value(value, multi).ok_or_else(|| {
            CommandError::Invalid(format!("Couldn't read the current {label}, so nothing was changed."))
        })
    }

    async fn set_labels(
        &self,
        key: &str,
        add: Vec<String>,
        remove: Vec<String>,
        sink: &dyn SyncSink,
    ) -> CommandResult<Ticket> {
        let clean = |values: &[String]| -> CommandResult<Vec<String>> {
            let mut out = Vec::new();
            for value in values {
                let label = value.trim();
                if label.is_empty() {
                    return Err(CommandError::Invalid("A label can't be empty.".into()));
                }
                if label.chars().any(char::is_whitespace) {
                    return Err(CommandError::Invalid("Labels can't contain spaces.".into()));
                }
                if !out.iter().any(|existing: &String| existing == label) {
                    out.push(label.to_owned());
                }
            }
            Ok(out)
        };
        let add = clean(&add)?;
        let remove = clean(&remove)?;
        let merge_add = add.clone();
        let merge_remove = remove.clone();
        if add.is_empty() && remove.is_empty() {
            return Err(CommandError::Invalid("Add or remove a label first.".into()));
        }
        if add.iter().any(|label| remove.contains(label)) {
            return Err(CommandError::Invalid("A label can't be both added and removed.".into()));
        }
        let key = normalise_key(key);
        let field = self.editable_field(&key, "labels", "Labels").await?;
        let supports =
            |op: &str| field.operations.is_empty() || field.operations.iter().any(|value| value == op);
        if !add.is_empty() && !supports("add") {
            return Err(CommandError::Invalid("Labels can't be added on this ticket.".into()));
        }
        if !remove.is_empty() && !supports("remove") {
            return Err(CommandError::Invalid("Labels can't be removed on this ticket.".into()));
        }
        let mut operations: Vec<Value> = Vec::with_capacity(add.len() + remove.len());
        for label in add {
            operations.push(json!({ "add": label }));
        }
        for label in remove {
            operations.push(json!({ "remove": label }));
        }
        self.write_fields(&key, json!({ "update": { "labels": operations } }), sink, move |issue| {
            for label in merge_add {
                if !issue.labels.contains(&label) {
                    issue.labels.push(label);
                }
            }
            issue.labels.retain(|label| !merge_remove.contains(label));
        })
        .await
    }

    fn set_choice_list_body(
        field_key: &str,
        ids: Vec<String>,
        field: &EditableField,
        label: &str,
        current_ids: &[String],
    ) -> CommandResult<Value> {
        if !field.operations.is_empty() && !field.operations.iter().any(|op| op == "set") {
            return Err(CommandError::Invalid(format!("{label} can't be changed on this ticket.")));
        }
        let mut seen = Vec::new();
        for id in ids {
            let id = id.trim();
            if id.is_empty() {
                return Err(CommandError::Invalid("Choose a value first.".into()));
            }
            if !seen.iter().any(|existing: &String| existing == id) {
                let allowed = field.allowed_values.is_empty()
                    || field.allowed_values.iter().any(|value| value.id == id)
                    || current_ids.iter().any(|existing| existing == id);
                if !allowed {
                    return Err(CommandError::Invalid(format!(
                        "That value isn't available for {label} on this ticket."
                    )));
                }
                seen.push(id.to_owned());
            }
        }
        let values: Vec<Value> = seen.iter().map(|id| json!({ "id": id })).collect();
        let mut fields = serde_json::Map::new();
        fields.insert(field_key.to_owned(), Value::Array(values));
        Ok(json!({ "fields": Value::Object(fields) }))
    }

    async fn current_choice_values(&self, key: &str, field_key: &str) -> CommandResult<Vec<NamedChoice>> {
        let key = key.to_owned();
        let field_key = field_key.to_owned();
        self.db(move |s| {
            let Some(issue) = s.get_issue(&key)? else {
                return Ok(Vec::new());
            };
            Ok(match field_key.as_str() {
                "components" => issue.components,
                "fixVersions" => issue.fix_versions,
                _ => Vec::new(),
            })
        })
        .await
    }

    async fn set_resolution(
        &self,
        key: &str,
        resolution_id: Option<String>,
        sink: &dyn SyncSink,
    ) -> CommandResult<Ticket> {
        let key = normalise_key(key);
        let field = self.editable_field(&key, "resolution", "Resolution").await?;
        if !field.operations.is_empty() && !field.operations.iter().any(|op| op == "set") {
            return Err(CommandError::Invalid("Resolution can't be changed on this ticket.".into()));
        }
        let (value, merge_name) =
            match resolution_id.map(|id| id.trim().to_owned()).filter(|id| !id.is_empty()) {
                Some(id) => {
                    let Some(choice) = field.allowed_values.iter().find(|value| value.id == id) else {
                        return Err(CommandError::Invalid(
                            "That resolution isn't available on this ticket.".into(),
                        ));
                    };
                    (json!({ "id": id }), Some(choice.name.clone()))
                }
                None => (Value::Null, None),
            };
        self.write_fields(&key, json!({ "fields": { "resolution": value } }), sink, move |issue| {
            issue.resolution = merge_name;
        })
        .await
    }

    async fn set_components(
        &self,
        key: &str,
        ids: Vec<String>,
        sink: &dyn SyncSink,
    ) -> CommandResult<Ticket> {
        let key = normalise_key(key);
        let field = self.editable_field(&key, "components", "Components").await?;
        let current = self.current_choice_values(&key, "components").await?;
        let current_ids: Vec<String> = current.iter().map(|value| value.id.clone()).collect();
        let body = Self::set_choice_list_body("components", ids, &field, "Components", &current_ids)?;
        let chosen: Vec<NamedChoice> = body
            .pointer("/fields/components")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|value| value.get("id").and_then(Value::as_str))
            .map(|id| {
                field
                    .allowed_values
                    .iter()
                    .chain(current.iter())
                    .find(|value| value.id == id)
                    .cloned()
                    .unwrap_or_else(|| NamedChoice { id: id.to_owned(), name: id.to_owned() })
            })
            .collect();
        self.write_fields(&key, body, sink, move |issue| {
            issue.components = chosen;
        })
        .await
    }

    async fn set_fix_versions(
        &self,
        key: &str,
        ids: Vec<String>,
        sink: &dyn SyncSink,
    ) -> CommandResult<Ticket> {
        let key = normalise_key(key);
        let field = self.editable_field(&key, "fixVersions", "Fix versions").await?;
        let current = self.current_choice_values(&key, "fixVersions").await?;
        let current_ids: Vec<String> = current.iter().map(|value| value.id.clone()).collect();
        let body = Self::set_choice_list_body("fixVersions", ids, &field, "Fix versions", &current_ids)?;
        let chosen: Vec<NamedChoice> = body
            .pointer("/fields/fixVersions")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|value| value.get("id").and_then(Value::as_str))
            .map(|id| {
                field
                    .allowed_values
                    .iter()
                    .chain(current.iter())
                    .find(|value| value.id == id)
                    .cloned()
                    .unwrap_or_else(|| NamedChoice { id: id.to_owned(), name: id.to_owned() })
            })
            .collect();
        self.write_fields(&key, body, sink, move |issue| {
            issue.fix_versions = chosen;
        })
        .await
    }

    async fn set_due_date(
        &self,
        key: &str,
        due_date: Option<String>,
        sink: &dyn SyncSink,
    ) -> CommandResult<Ticket> {
        let key = normalise_key(key);
        let field = self.editable_field(&key, "duedate", "Due date").await?;
        if !field.operations.is_empty() && !field.operations.iter().any(|op| op == "set") {
            return Err(CommandError::Invalid("Due date can't be changed on this ticket.".into()));
        }
        let next = due_date.map(|value| value.trim().to_owned()).filter(|value| !value.is_empty());
        let value = match &next {
            Some(date) => {
                if !is_due_date(date) {
                    return Err(CommandError::Invalid("Use a valid due date.".into()));
                }
                json!(date)
            }
            None => Value::Null,
        };
        self.write_fields(&key, json!({ "fields": { "duedate": value } }), sink, move |issue| {
            issue.due_date = next;
        })
        .await
    }

    async fn set_reporter(&self, key: &str, account_id: &str, sink: &dyn SyncSink) -> CommandResult<Ticket> {
        let key = normalise_key(key);
        let field = self.editable_field(&key, "reporter", "Reporter").await?;
        if !field.operations.is_empty() && !field.operations.iter().any(|op| op == "set") {
            return Err(CommandError::Invalid("Reporter can't be changed on this ticket.".into()));
        }
        let account_id = account_id.trim();
        if account_id.is_empty() {
            return Err(CommandError::Invalid("Pick a person first.".into()));
        }
        let account_id = account_id.to_owned();
        let merge_id = account_id.clone();
        self.write_fields(
            &key,
            json!({ "fields": { "reporter": { "accountId": account_id } } }),
            sink,
            move |issue| {
                let unchanged =
                    issue.reporter.as_ref().is_some_and(|reporter| reporter.account_id == merge_id);
                if !unchanged {
                    issue.reporter = Some(UserRef {
                        account_id: merge_id.clone(),
                        display_name: merge_id,
                        kind: quay_core::AccountKind::Unknown,
                        email: None,
                        avatar_url: None,
                    });
                }
            },
        )
        .await
    }

    /// Whether a Space is a Service Management project. A cached "yes" is
    /// trusted. A cached "no" is only trusted when `confirm` is false: an
    /// internal note sent to a Space wrongly taken for an ordinary one would be
    /// posted where customers can see it, so that case asks Jira again.
    pub(crate) async fn space_is_service_desk(&self, space_key: &str, confirm: bool) -> CommandResult<bool> {
        let lookup_space = space_key.to_owned();
        let cached = self
            .db(move |s| {
                let spaces = s.list_spaces()?;
                Ok(spaces
                    .into_iter()
                    .find(|space| space.key.eq_ignore_ascii_case(&lookup_space))
                    .map(|space| space.service_desk_id.is_some()))
            })
            .await?;
        match cached {
            Some(true) => return Ok(true),
            Some(false) if !confirm => return Ok(false),
            _ => {}
        }
        let spaces = self.client.spaces().await.map_err(ticket_error)?;
        let flag = spaces
            .iter()
            .find(|space| space.key.eq_ignore_ascii_case(space_key))
            .is_some_and(|space| space.service_desk_id.is_some());
        self.db(move |s| {
            s.upsert_spaces(&spaces)?;
            Ok(())
        })
        .await?;
        Ok(flag)
    }

    /// Which comment path an issue takes. A Service Management project gives
    /// public replies and internal notes even when an older issue has no request
    /// type. Those issues cannot use the servicedeskapi request endpoints (they
    /// return 404 without a request type, JSDCLOUD-15609); the platform comment
    /// endpoint with the `sd.public.comment` property works for them.
    ///
    /// An internal note is refused, before anything is sent or uploaded, unless
    /// the issue is confirmed to be in Service Management: anywhere else Jira
    /// ignores the visibility property and the note would be public.
    async fn comment_kind(&self, key: &str, public: bool) -> CommandResult<TicketCommentKind> {
        let key = normalise_key(key);
        let lookup_key = key.clone();
        let issue = match self.db(move |s| s.get_issue(&lookup_key)).await? {
            Some(issue) => issue,
            None => self
                .client
                .issue(&key)
                .await
                .map_err(ticket_error)?
                .ok_or_else(|| CommandError::Invalid("The ticket no longer exists".into()))?,
        };
        let request_type = issue.request_type.is_some();
        // Request types exist only in Service Management.
        let service_desk = request_type || self.space_is_service_desk(&issue.space_key, !public).await?;
        if !public && !service_desk {
            return Err(CommandError::Invalid(INTERNAL_NOTE_REFUSED.into()));
        }
        Ok(TicketCommentKind { service_desk, request_type })
    }

    async fn add_comment(
        &self,
        key: &str,
        body: &str,
        public: bool,
        sink: &dyn SyncSink,
    ) -> CommandResult<Ticket> {
        if body.trim().is_empty() {
            return Err(CommandError::Invalid("Write something first".into()));
        }
        let key = normalise_key(key);
        let kind = self.comment_kind(&key, public).await?;
        if kind.service_desk && kind.request_type {
            self.client.add_request_comment(&key, body, public).await.map_err(ticket_error)?;
        } else if kind.service_desk {
            // No request type: servicedeskapi request comments return 404, so
            // use the platform endpoint with the visibility property.
            let adf = quay_jira::adf::from_plain_text(body);
            self.client.add_request_comment_adf(&key, &adf, public).await.map_err(ticket_error)?;
        } else {
            let adf = quay_jira::adf::from_plain_text(body);
            self.client.add_issue_comment(&key, &adf).await.map_err(ticket_error)?;
        }
        self.require_refresh(&key, sink).await
    }

    async fn add_comment_adf(
        &self,
        key: &str,
        raw_adf: &str,
        public: bool,
        sink: &dyn SyncSink,
    ) -> CommandResult<Ticket> {
        let doc = quay_jira::adf::parse_document(raw_adf).map_err(CommandError::Invalid)?;
        if quay_jira::adf::to_text(&doc).trim().is_empty() {
            return Err(CommandError::Invalid("Write something first".into()));
        }
        let key = normalise_key(key);
        let kind = self.comment_kind(&key, public).await?;
        if kind.service_desk {
            self.client.add_request_comment_adf(&key, &doc, public).await.map_err(ticket_error)?;
        } else {
            self.client.add_issue_comment(&key, &doc).await.map_err(ticket_error)?;
        }
        self.require_refresh(&key, sink).await
    }

    async fn add_comment_with_images(
        &self,
        key: &str,
        raw_adf: &str,
        public: bool,
        images: Vec<ImageUpload>,
        sink: &dyn SyncSink,
    ) -> CommandResult<ImageCommentResult> {
        let dimensions = validate_image_uploads(&images)?;
        let keys: Vec<&str> = images.iter().map(|image| image.placeholder_key.as_str()).collect();
        let mut doc = quay_jira::adf::parse_document_with_placeholders(raw_adf, &keys)
            .map_err(CommandError::Invalid)?;
        let has_text = !quay_jira::adf::to_text(&doc).trim().is_empty();
        let has_media = quay_jira::adf::contains_media(&doc);
        if !has_text && !has_media {
            return Err(CommandError::Invalid("Write something first".into()));
        }
        let key = normalise_key(key);
        if key.is_empty() {
            return Err(CommandError::Invalid("Write something first".into()));
        }
        let kind = self.comment_kind(&key, public).await?;

        // Validate the substituted shape before uploading anything, so a bad
        // placeholder can't leave an orphan attachment behind.
        let mut probe = doc.clone();
        let pins: BTreeMap<String, quay_jira::adf::MediaReplacement> = images
            .iter()
            .map(|image| {
                (
                    image.placeholder_key.clone(),
                    quay_jira::adf::MediaReplacement {
                        media_id: "00000000-0000-4000-8000-000000000000".into(),
                        alt: image.name.clone(),
                        width: 1,
                        height: 1,
                    },
                )
            })
            .collect();
        quay_jira::adf::substitute_media_placeholders(&mut probe, &pins).map_err(CommandError::Invalid)?;
        quay_jira::adf::parse_document(&probe.to_string()).map_err(CommandError::Invalid)?;

        let mut uploaded: Vec<UploadedImage> = Vec::new();
        let mut replacements = BTreeMap::new();
        for (image, (width, height)) in images.iter().zip(dimensions) {
            let mime = image.mime.trim().to_ascii_lowercase();
            let attachment_id = match self
                .client
                .upload_attachment(&key, &image.name, &mime, &image.bytes)
                .await
            {
                Ok(id) => id,
                Err(error) => {
                    return Ok(ImageCommentResult { ticket: None, uploaded, error: Some(jira_error(error)) });
                }
            };
            let media_id = match self.client.attachment_media_id(&attachment_id).await {
                Ok(id) => id,
                Err(error) => {
                    // Without a media id the image can't go in the comment, and a
                    // retry uploads it again; remove this copy so none is orphaned.
                    if let Err(cleanup) = self.client.delete_attachment(&attachment_id).await {
                        tracing::warn!(%cleanup, "couldn't remove an attachment after its media id lookup failed");
                    }
                    return Ok(ImageCommentResult { ticket: None, uploaded, error: Some(jira_error(error)) });
                }
            };
            uploaded.push(UploadedImage {
                placeholder_key: image.placeholder_key.clone(),
                attachment_id,
                media_id: media_id.clone(),
                width,
                height,
            });
            replacements.insert(
                image.placeholder_key.clone(),
                quay_jira::adf::MediaReplacement { media_id, alt: image.name.clone(), width, height },
            );
        }
        quay_jira::adf::substitute_media_placeholders(&mut doc, &replacements)
            .map_err(CommandError::Invalid)?;
        let doc = quay_jira::adf::parse_document(&doc.to_string()).map_err(CommandError::Invalid)?;
        let posted = if kind.service_desk {
            self.client.add_request_comment_adf(&key, &doc, public).await
        } else {
            self.client.add_issue_comment(&key, &doc).await
        };
        if let Err(error) = posted {
            return Ok(ImageCommentResult { ticket: None, uploaded, error: Some(ticket_error(error)) });
        }
        let ticket = self.require_refresh(&key, sink).await?;
        Ok(ImageCommentResult { ticket: Some(ticket), uploaded, error: None })
    }
}

/// The ticket from the local cache, or `None` if it was never synced.
#[tauri::command]
pub async fn ticket(state: State<'_, AppState>, key: String) -> CommandResult<Option<Ticket>> {
    let connection = state.connection().await?.ok_or(CommandError::NotConnected)?;
    let query = count_query(&state.count_statuses().await?);
    let key = normalise_key(&key);
    state.db(move |s| build_ticket(s, &connection, &query, &key)).await
}

/// Fetches the issue, all its comments and its history from Jira, stores
/// them and returns the fresh ticket. `None` if Jira says it doesn't exist
/// or isn't visible. Emits `CacheChanged` with the key.
#[tauri::command]
pub async fn refresh_ticket(state: State<'_, AppState>, key: String) -> CommandResult<Option<Ticket>> {
    let app_state = state.inner();
    let ctx = TicketClient::from_state(app_state).await?;
    let sink = app_sink(app_state);
    ctx.refresh(&key, &sink).await
}

/// Opens the ticket on the Jira site in the default browser.
#[tauri::command]
pub async fn open_in_jira(state: State<'_, AppState>, key: String) -> CommandResult<()> {
    let connection = state.connection().await?.ok_or(CommandError::NotConnected)?;
    let url = ticket_url(&connection.site, &normalise_key(&key));
    let url = check_external_url(&url)?;
    open_browser(url)
}

/// Opens an http or https link from ticket content in the default browser.
/// Anything else is refused.
#[tauri::command]
pub async fn open_external(url: String) -> CommandResult<()> {
    let url = check_external_url(&url)?;
    open_browser(url)
}

/// Transitions available from the ticket's current status.
#[tauri::command]
pub async fn ticket_transitions(state: State<'_, AppState>, key: String) -> CommandResult<Vec<Transition>> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    ctx.transitions(&key).await
}

/// Priorities the ticket can be set to. Empty when priority isn't editable.
#[tauri::command]
pub async fn ticket_priorities(state: State<'_, AppState>, key: String) -> CommandResult<Vec<Priority>> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    ctx.priorities(&key).await
}

/// People the ticket can be assigned to, matching `query` (name or email).
#[tauri::command]
pub async fn assignable_users(
    state: State<'_, AppState>,
    key: String,
    query: String,
) -> CommandResult<Vec<UserRef>> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    ctx.assignable_users(&key, &query).await
}

/// People who can be set as a ticket's reporter, customers included,
/// matching `query` (name or email). Empty for an empty query.
#[tauri::command]
pub async fn reporter_users(state: State<'_, AppState>, query: String) -> CommandResult<Vec<UserRef>> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    ctx.reporter_users(&query).await
}

/// WRITES TO JIRA. Runs a transition without fields, then returns the
/// refreshed ticket.
#[tauri::command]
pub async fn transition_ticket(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    transition_id: String,
) -> CommandResult<Ticket> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.transition(&key, &transition_id, &sink).await
}

/// WRITES TO JIRA. Assigns the ticket, or unassigns it with `None`, then
/// returns the refreshed ticket.
#[tauri::command]
pub async fn assign_ticket(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    account_id: Option<String>,
) -> CommandResult<Ticket> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.assign(&key, account_id.as_deref(), &sink).await
}

/// WRITES TO JIRA. Sets the priority, then returns the refreshed ticket.
#[tauri::command]
pub async fn set_ticket_priority(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    priority_id: String,
) -> CommandResult<Ticket> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.set_priority(&key, &priority_id, &sink).await
}

/// The fields the ticket sidebar may edit, from Jira's edit metadata.
#[tauri::command]
pub async fn ticket_fields(state: State<'_, AppState>, key: String) -> CommandResult<TicketFields> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    ctx.fields(&key).await
}

/// Existing label suggestions matching `field_value` from Jira's JQL
/// auto-complete endpoint.
#[tauri::command]
pub async fn label_suggestions(
    state: State<'_, AppState>,
    field_value: String,
) -> CommandResult<Vec<String>> {
    let (_, client) = state.live_session().await?;
    client.label_suggestions(&field_value).await.map_err(jira_error)
}

/// WRITES TO JIRA. Adds and/or removes labels through `update.labels`
/// operations, so concurrent labels edits by others are kept, then returns
/// the refreshed ticket.
#[tauri::command]
pub async fn set_ticket_labels(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    add: Vec<String>,
    remove: Vec<String>,
) -> CommandResult<Ticket> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.set_labels(&key, add, remove, &sink).await
}

/// WRITES TO JIRA. Sets or clears the resolution, only when editmeta allows
/// it, then returns the refreshed ticket.
#[tauri::command]
pub async fn set_ticket_resolution(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    resolution_id: Option<String>,
) -> CommandResult<Ticket> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.set_resolution(&key, resolution_id, &sink).await
}

/// WRITES TO JIRA. Sets the issue's components from editmeta allowed values.
#[tauri::command]
pub async fn set_ticket_components(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    ids: Vec<String>,
) -> CommandResult<Ticket> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.set_components(&key, ids, &sink).await
}

/// WRITES TO JIRA. Sets the issue's fix versions from editmeta allowed values.
#[tauri::command]
pub async fn set_ticket_fix_versions(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    ids: Vec<String>,
) -> CommandResult<Ticket> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.set_fix_versions(&key, ids, &sink).await
}

/// WRITES TO JIRA. Sets or clears the due date (`YYYY-MM-DD`).
#[tauri::command]
pub async fn set_ticket_due_date(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    due_date: Option<String>,
) -> CommandResult<Ticket> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.set_due_date(&key, due_date, &sink).await
}

/// WRITES TO JIRA. Changes the reporter to another person.
#[tauri::command]
pub async fn set_ticket_reporter(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    account_id: String,
) -> CommandResult<Ticket> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.set_reporter(&key, &account_id, &sink).await
}

/// WRITES TO JIRA. Adds and/or removes request participants through the
/// Service Management Request participants field, using add/remove operations
/// when editmeta offers them, otherwise setting the list.
#[tauri::command]
pub async fn set_ticket_participants(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    field_key: String,
    add: Vec<String>,
    remove: Vec<String>,
) -> CommandResult<Ticket> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.set_people(&key, PeopleFieldKind::Participants, &field_key, add, remove, &sink).await
}

/// WRITES TO JIRA. Adds and/or removes Approvers through the Service
/// Management Approvers field, using add/remove operations when editmeta
/// offers them, otherwise setting the list.
#[tauri::command]
pub async fn set_ticket_approvers(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    field_key: String,
    add: Vec<String>,
    remove: Vec<String>,
) -> CommandResult<Ticket> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.set_people(&key, PeopleFieldKind::Approvers, &field_key, add, remove, &sink).await
}

/// WRITES TO JIRA. Sets, clears or adds/removes people on one generic custom
/// field, only when the ticket's editmeta allows it, then returns the
/// refreshed ticket.
#[tauri::command]
pub async fn set_ticket_custom_field(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    field_key: String,
    change: CustomFieldChange,
) -> CommandResult<Ticket> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.set_custom_field(&key, &field_key, change, &sink).await
}

/// WRITES TO JIRA. Adds a comment from plain text (blank lines split
/// paragraphs, single newlines are line breaks). On requests `public` picks
/// a reply to the customer or an internal note; other issues ignore it and
/// get a plain comment. Returns the refreshed ticket.
#[tauri::command]
pub async fn add_comment(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    body: String,
    public: bool,
) -> CommandResult<Ticket> {
    if body.trim().is_empty() {
        return Err(CommandError::Invalid("Write something first".into()));
    }
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.add_comment(&key, &body, public, &sink).await
}

/// WRITES TO JIRA. Adds a comment from an ADF JSON document, validated here
/// before sending. On requests `public` picks a reply to the customer or an
/// internal note; other issues ignore it and get a plain comment. Returns the
/// refreshed ticket.
#[tauri::command]
pub async fn add_comment_adf(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    adf: String,
    public: bool,
) -> CommandResult<Ticket> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.add_comment_adf(&key, &adf, public, &sink).await
}

/// WRITES TO JIRA. Uploads inline images as Jira attachments, resolves their
/// Media Services ids, replaces `local-image:<key>` media nodes with ADF
/// `mediaSingle`/`media` nodes, then posts the comment (public reply or
/// internal note on requests, plain comment otherwise) and returns the
/// refreshed ticket. If posting fails, the uploaded ids are returned so the
/// interface can retry without uploading the same bytes again.
#[tauri::command]
pub async fn add_comment_with_images(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    adf: String,
    public: bool,
    images: Vec<ImageUpload>,
) -> CommandResult<ImageCommentResult> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let sink = TauriSink::new(app, state.status.clone());
    ctx.add_comment_with_images(&key, &adf, public, images, &sink).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    use quay_mock::{Failure, Fixtures, JIRA_EMAIL, JIRA_TOKEN, MockServer};
    use secrecy::SecretString;
    use serde_json::{Value, json};

    #[derive(Default)]
    struct Recorder {
        changes: StdMutex<Vec<CacheChanged>>,
    }

    impl SyncSink for Recorder {
        fn status(&self, _: &SyncStatus) {}

        fn changed(&self, change: CacheChanged) {
            self.changes.lock().unwrap_or_else(|e| e.into_inner()).push(change);
        }
    }

    impl Recorder {
        fn take(&self) -> Vec<CacheChanged> {
            std::mem::take(&mut *self.changes.lock().unwrap_or_else(|e| e.into_inner()))
        }
    }

    struct Harness {
        server: MockServer,
        ctx: TicketClient,
        rec: Recorder,
    }

    async fn setup_with(fixtures: Fixtures) -> Harness {
        let server = MockServer::start(fixtures).await.unwrap();
        let client =
            JiraClient::new(&server.base_url(), JIRA_EMAIL, &SecretString::from(JIRA_TOKEN)).unwrap();
        let store = Store::open_in_memory().unwrap();
        let spaces = client.spaces().await.unwrap();
        store.upsert_spaces(&spaces).unwrap();
        let connection = Connection {
            site: client.site().to_string(),
            email: JIRA_EMAIL.to_owned(),
            account_id: "me-0001".to_owned(),
            display_name: "Alex Morgan".to_owned(),
            time_zone: Some("Europe/London".to_owned()),
        };
        let count_query = count_query(&["Open".to_owned()]);
        let ctx =
            TicketClient { store, client, connection, count_query, write_locks: TicketWriteLocks::default() };
        Harness { server, ctx, rec: Recorder::default() }
    }

    async fn setup() -> Harness {
        setup_with(Fixtures::standard(now_ms())).await
    }

    fn request_body(request: &quay_mock::RecordedRequest) -> Value {
        serde_json::from_str(&request.body).unwrap()
    }

    #[tokio::test]
    async fn cache_only_ticket_is_none_until_refreshed() {
        let Harness { server, ctx, rec } = setup().await;
        assert!(ctx.load("HAL-1").await.unwrap().is_none());
        assert!(ctx.refresh("NOPE-1", &rec).await.unwrap().is_none());

        let fresh = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert_eq!(fresh.issue.key, "HAL-1");
        assert!(fresh.is_request);
        assert!(fresh.fetched_at.is_some());
        assert_eq!(fresh.url, format!("{}browse/HAL-1", ctx.connection.site));
        assert_eq!(fresh.issue.status.name, "Waiting for support");
        assert!(fresh.space.is_some());
        assert!(!fresh.comments.is_empty());
        assert!(fresh.comments.windows(2).all(|w| w[0].created <= w[1].created));
        assert!(fresh.changelog.windows(2).all(|w| w[0].created <= w[1].created));
        let changes = rec.take();
        assert!(changes.iter().any(|c| c.keys == ["HAL-1"]));

        // The Space summary matches the sidebar colour logic.
        let summaries = panels::space_summaries(&ctx.store, &ctx.count_query).unwrap();
        let expected = summaries.into_iter().find(|s| s.space.key == "HAL").unwrap();
        assert_eq!(fresh.space.as_ref().unwrap().colour, expected.colour);

        let cached = ctx.load("HAL-1").await.unwrap().unwrap();
        assert_eq!(cached.fetched_at, fresh.fetched_at);
        assert_eq!(cached.comments.len(), fresh.comments.len());
        assert_eq!(cached.changelog.len(), fresh.changelog.len());

        let plain = ctx.refresh("INT-1", &rec).await.unwrap().unwrap();
        assert!(!plain.is_request);

        // A Service Management ticket without a request type is still a
        // service-desk ticket (replies and internal notes).
        let old = ctx.refresh("HAL-12", &rec).await.unwrap().unwrap();
        assert!(old.is_request);
        assert!(old.issue.request_type.is_none());
        assert!(old.comments.is_empty());
        server.stop().await;
    }

    #[tokio::test]
    async fn refresh_replaces_deleted_comments_and_changelog() {
        let Harness { server, ctx, rec } = setup().await;
        let first = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        let comment_count = first.comments.len();
        assert!(comment_count > 0);
        let removed_id = first.comments[0].id.clone();
        assert!(server.state().remove_comment("HAL-1", &removed_id));

        let second = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert_eq!(second.comments.len(), comment_count - 1);
        assert!(second.comments.iter().all(|c| c.id != removed_id));
        assert_eq!(ctx.store.comment_count(&second.issue.id).unwrap() as usize, comment_count - 1);
        server.stop().await;
    }

    #[tokio::test]
    async fn transitions_priorities_and_assignable_users() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        server.state().clear_requests();

        let transitions = ctx.transitions("HAL-1").await.unwrap();
        let resolved = transitions.iter().find(|t| t.name == "Resolved").unwrap();
        assert!(resolved.has_screen);
        let closed = transitions.iter().find(|t| t.name == "Closed").unwrap();
        assert!(!closed.has_screen);
        let in_progress = transitions.iter().find(|t| t.name == "In progress").unwrap();
        assert!(!in_progress.has_screen);
        assert_eq!(in_progress.to.category, quay_core::StatusCategory::InProgress);
        assert!(transitions.iter().all(|t| t.to.name != "Waiting for support"));

        let priorities = ctx.priorities("HAL-1").await.unwrap();
        assert_eq!(
            priorities.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(),
            ["Highest", "High", "Medium", "Low"]
        );
        assert_eq!(priorities[0].id, "1");

        let users = ctx.assignable_users("HAL-1", "pri").await.unwrap();
        assert_eq!(users.len(), 1);
        assert_eq!(users[0].account_id, "priya-0002");
        let by_email = ctx.assignable_users("HAL-1", "john.ahern@").await.unwrap();
        assert_eq!(by_email.len(), 1);
        assert_eq!(by_email[0].account_id, "john-0003");

        let requests = server.state().requests();
        let transitions_request = requests
            .iter()
            .find(|r| r.method == "GET" && r.path == "/rest/api/3/issue/HAL-1/transitions")
            .unwrap();
        assert!(transitions_request.query.split('&').any(|p| p == "expand=transitions.fields"));
        assert!(requests.iter().any(|r| {
            r.method == "GET" && r.path == "/rest/api/3/issue/HAL-1/editmeta" && r.query.is_empty()
        }));
        let assignable = requests
            .iter()
            .find(|r| r.method == "GET" && r.path == "/rest/api/3/user/assignable/search")
            .unwrap();
        assert_eq!(assignable.query, "issueKey=HAL-1&query=pri&maxResults=20");
        server.stop().await;
    }

    #[tokio::test]
    async fn writes_update_jira_and_return_the_refreshed_ticket() {
        let Harness { server, ctx, rec } = setup().await;
        let initial = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert_eq!(initial.issue.assignee.as_ref().unwrap().account_id, "me-0001");
        assert_eq!(initial.issue.priority.as_ref().unwrap().name, "High");
        assert_eq!(initial.issue.status.name, "Waiting for support");
        rec.take();
        server.state().clear_requests();

        let assigned = ctx.assign("HAL-1", Some("priya-0002"), &rec).await.unwrap();
        assert_eq!(assigned.issue.assignee.as_ref().unwrap().account_id, "priya-0002");
        assert_eq!(assigned.issue.assignee.as_ref().unwrap().display_name, "Priya Nair");
        let requests = server.state().requests();
        let put = requests
            .iter()
            .find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1/assignee")
            .unwrap();
        assert_eq!(request_body(put), json!({ "accountId": "priya-0002" }));
        assert!(rec.take().iter().any(|c| c.keys == ["HAL-1"]));

        server.state().clear_requests();
        let transitioned = ctx.transition("HAL-1", "3", &rec).await.unwrap();
        assert_eq!(transitioned.issue.status.name, "In progress");
        let requests = server.state().requests();
        let post = requests
            .iter()
            .find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/HAL-1/transitions")
            .unwrap();
        assert_eq!(request_body(post), json!({ "transition": { "id": "3" } }));
        assert!(transitioned.changelog.iter().any(|e| {
            e.items.iter().any(|i| i.field == "status" && i.to.as_deref() == Some("In progress"))
        }));

        server.state().clear_requests();
        let prioritised = ctx.set_priority("HAL-1", "1", &rec).await.unwrap();
        assert_eq!(prioritised.issue.priority.as_ref().unwrap().name, "Highest");
        let requests = server.state().requests();
        let put = requests.iter().find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1").unwrap();
        assert_eq!(request_body(put), json!({ "fields": { "priority": { "id": "1" } } }));
        server.stop().await;
    }

    #[tokio::test]
    async fn comments_route_by_issue_type() {
        let Harness { server, ctx, rec } = setup().await;
        let request_ticket = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert!(request_ticket.is_request);
        let before = request_ticket.comments.len();
        rec.take();
        server.state().clear_requests();

        let text = "Line one\nLine two\n\nSecond paragraph";
        let replied = ctx.add_comment("HAL-1", text, true, &rec).await.unwrap();
        assert_eq!(replied.comments.len(), before + 1);
        assert!(replied.comments.last().unwrap().public);
        let requests = server.state().requests();
        let posts: Vec<_> =
            requests.iter().filter(|r| r.method == "POST" && r.path.ends_with("/comment")).collect();
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0].path, "/rest/servicedeskapi/request/HAL-1/comment");
        assert_eq!(request_body(posts[0]), json!({ "body": text, "public": true }));
        assert!(rec.take().iter().any(|c| c.keys == ["HAL-1"]));

        server.state().clear_requests();
        let noted = ctx.add_comment("HAL-1", "Internal note", false, &rec).await.unwrap();
        assert!(!noted.comments.last().unwrap().public);
        let requests = server.state().requests();
        let post = requests
            .iter()
            .find(|r| r.method == "POST" && r.path == "/rest/servicedeskapi/request/HAL-1/comment")
            .unwrap();
        assert_eq!(request_body(post), json!({ "body": "Internal note", "public": false }));

        let plain = ctx.refresh("INT-1", &rec).await.unwrap().unwrap();
        assert!(!plain.is_request);
        let before = plain.comments.len();
        server.state().clear_requests();
        let plain_text = "Fixed\nPlease retest\n\nThanks";
        let updated = ctx.add_comment("INT-1", plain_text, true, &rec).await.unwrap();
        assert_eq!(updated.comments.len(), before + 1);
        let requests = server.state().requests();
        let posts: Vec<_> =
            requests.iter().filter(|r| r.method == "POST" && r.path.ends_with("/comment")).collect();
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0].path, "/rest/api/3/issue/INT-1/comment");
        let body = request_body(posts[0]);
        assert_eq!(body["body"], quay_jira::adf::from_plain_text(plain_text));
        assert!(body.get("public").is_none());
        assert!(requests.iter().all(|r| !r.path.starts_with("/rest/servicedeskapi/")));

        let err = ctx.add_comment("INT-1", " \n\t ", true, &rec).await.unwrap_err();
        match err {
            CommandError::Invalid(message) => assert_eq!(message, "Write something first"),
            other => panic!("expected an invalid error, got {other:?}"),
        }
        server.stop().await;
    }

    /// Marks a cached Space as not Service Management, as a stale or wiped
    /// Spaces cache would.
    async fn forget_service_desk(ctx: &TicketClient, space_key: &'static str) {
        ctx.db(move |s| {
            let mut spaces = s.list_spaces()?;
            for space in &mut spaces {
                if space.key == space_key {
                    space.service_desk_id = None;
                }
            }
            s.upsert_spaces(&spaces)?;
            Ok(())
        })
        .await
        .unwrap();
    }

    fn comment_posts(server: &MockServer) -> Vec<quay_mock::RecordedRequest> {
        server
            .state()
            .requests()
            .into_iter()
            .filter(|r| {
                r.method == "POST" && (r.path.ends_with("/comment") || r.path.ends_with("/attachments"))
            })
            .collect()
    }

    #[tokio::test]
    async fn internal_note_confirms_a_stale_space_with_jira_before_sending() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-12", &rec).await.unwrap().unwrap();
        forget_service_desk(&ctx, "HAL").await;
        server.state().clear_requests();

        let doc = quay_jira::adf::from_plain_text("Internal note, stale Spaces");
        let updated = ctx.add_comment_adf("HAL-12", &doc.to_string(), false, &rec).await.unwrap();
        assert!(!updated.comments.last().unwrap().public);
        let requests = server.state().requests();
        assert!(requests.iter().any(|r| r.method == "GET" && r.path == "/rest/servicedeskapi/servicedesk"));
        let posts = comment_posts(&server);
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0].path, "/rest/api/3/issue/HAL-12/comment");
        assert_eq!(
            request_body(&posts[0])["properties"],
            json!([{ "key": "sd.public.comment", "value": { "internal": true } }])
        );
        // The cache is corrected for next time.
        let spaces = ctx.db(|s| s.list_spaces()).await.unwrap();
        assert!(spaces.iter().any(|space| space.key == "HAL" && space.service_desk_id.is_some()));
        server.stop().await;
    }

    #[tokio::test]
    async fn internal_note_is_refused_on_every_route_where_it_would_be_public() {
        let Harness { server, ctx, rec } = setup().await;
        let plain = ctx.refresh("INT-1", &rec).await.unwrap().unwrap();
        assert!(!plain.is_request);
        let before = plain.comments.len();
        server.state().clear_requests();

        let refused = |result: CommandResult<()>| match result {
            Err(CommandError::Invalid(message)) => assert_eq!(message, INTERNAL_NOTE_REFUSED),
            other => panic!("expected the internal note to be refused, got {other:?}"),
        };
        refused(ctx.add_comment("INT-1", "Private", false, &rec).await.map(|_| ()));
        let doc = quay_jira::adf::from_plain_text("Private");
        refused(ctx.add_comment_adf("INT-1", &doc.to_string(), false, &rec).await.map(|_| ()));
        let adf = media_placeholder_doc("local-image:img-1");
        refused(
            ctx.add_comment_with_images("INT-1", &adf.to_string(), false, vec![png_upload("img-1")], &rec)
                .await
                .map(|_| ()),
        );
        assert!(comment_posts(&server).is_empty(), "nothing is posted or uploaded");
        let after = ctx.refresh("INT-1", &rec).await.unwrap().unwrap();
        assert_eq!(after.comments.len(), before);

        // Jira can't confirm the Space either: still refused, still nothing sent.
        let held = ctx.refresh("HAL-12", &rec).await.unwrap().unwrap();
        forget_service_desk(&ctx, "HAL").await;
        server.state().clear_requests();
        server.state().fail_next_on("GET", "/rest/servicedeskapi/servicedesk", Failure::ServerError, 10);
        assert!(ctx.add_comment("HAL-12", "Private", false, &rec).await.is_err());
        assert!(comment_posts(&server).is_empty());
        let fresh = ctx.refresh("HAL-12", &rec).await.unwrap().unwrap();
        assert_eq!(fresh.comments.len(), held.comments.len());
        server.stop().await;
    }

    #[tokio::test]
    async fn older_service_desk_ticket_without_request_type_uses_platform_property() {
        let Harness { server, ctx, rec } = setup().await;
        let ticket = ctx.refresh("HAL-12", &rec).await.unwrap().unwrap();
        assert!(ticket.is_request);
        assert!(ticket.issue.request_type.is_none());
        assert_eq!(ticket.comments.len(), 0);

        for (index, (public, text, internal)) in
            [(true, "Public reply on an old ticket", false), (false, "Internal note on an old ticket", true)]
                .into_iter()
                .enumerate()
        {
            rec.take();
            server.state().clear_requests();
            let updated = ctx.add_comment("HAL-12", text, public, &rec).await.unwrap();
            assert_eq!(updated.comments.len(), index + 1);
            let newest = updated.comments.last().unwrap();
            assert_eq!(newest.public, public, "{text}");
            assert_eq!(newest.body_text, text);
            let requests = server.state().requests();
            assert!(
                requests.iter().all(|r| {
                    (r.method == "GET" && r.path == "/rest/servicedeskapi/request/HAL-12/participant")
                        || !r.path.starts_with("/rest/servicedeskapi/")
                }),
                "HAL-12 has no request type, so the request comment API would return 404"
            );
            let post = requests
                .iter()
                .find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/HAL-12/comment")
                .unwrap();
            assert_eq!(
                request_body(post),
                json!({
                    "body": quay_jira::adf::from_plain_text(text),
                    "properties": [{ "key": "sd.public.comment", "value": { "internal": internal } }],
                })
            );
            assert!(rec.take().iter().any(|c| c.keys == ["HAL-12"]));
        }

        // Read back from the cache and from a fresh fetch, as the interface does.
        let cached = ctx.load("HAL-12").await.unwrap().unwrap();
        assert_eq!(cached.comments.len(), 2);
        assert!(cached.comments.iter().any(|c| c.body_text.contains("Public reply") && c.public));
        assert!(cached.comments.iter().any(|c| c.body_text.contains("Internal note") && !c.public));
        let refreshed = ctx.refresh("HAL-12", &rec).await.unwrap().unwrap();
        assert_eq!(refreshed.comments.len(), 2);
        assert!(refreshed.comments.iter().any(|c| c.body_text.contains("Public reply") && c.public));
        assert!(refreshed.comments.iter().any(|c| c.body_text.contains("Internal note") && !c.public));
        server.stop().await;
    }

    #[tokio::test]
    async fn adf_comments_are_validated_and_sent_as_documents() {
        let Harness { server, ctx, rec } = setup().await;
        let request_ticket = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        let plain_ticket = ctx.refresh("INT-1", &rec).await.unwrap().unwrap();
        let before = request_ticket.comments.len();
        rec.take();
        server.state().clear_requests();

        let adf = json!({
            "type": "doc",
            "version": 1,
            "content": [{
                "type": "paragraph",
                "content": [
                    { "type": "text", "text": "Hello ", "marks": [{ "type": "strong" }] },
                    { "type": "emoji", "attrs": { "shortName": ":smile:", "id": "1f604", "text": "😄" } },
                    { "type": "hardBreak" },
                    { "type": "text", "text": "See ", "marks": [{ "type": "link", "attrs": { "href": "https://example.test/runbook" } }] }
                ]
            }]
        });
        let replied = ctx.add_comment_adf("HAL-1", &adf.to_string(), false, &rec).await.unwrap();
        assert_eq!(replied.comments.len(), before + 1);
        assert!(!replied.comments.last().unwrap().public);
        let text = &replied.comments.last().unwrap().body_text;
        assert!(text.contains("Hello"), "{text}");
        assert!(text.contains("See"), "{text}");
        let requests = server.state().requests();
        let post = requests
            .iter()
            .find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/HAL-1/comment")
            .unwrap();
        assert_eq!(
            request_body(post),
            json!({
                "body": adf,
                "properties": [{ "key": "sd.public.comment", "value": { "internal": true } }],
            })
        );

        server.state().clear_requests();
        let before_plain = plain_ticket.comments.len();
        let comment = ctx.add_comment_adf("INT-1", &adf.to_string(), true, &rec).await.unwrap();
        assert_eq!(comment.comments.len(), before_plain + 1);
        let requests = server.state().requests();
        let post = requests
            .iter()
            .find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/INT-1/comment")
            .unwrap();
        assert_eq!(request_body(post), json!({ "body": adf }));
        assert!(comment.comments.last().unwrap().body_text.contains("Hello"));

        // Formatted replies on a service-desk issue without a request type use
        // the same platform property path for public and internal.
        ctx.refresh("HAL-12", &rec).await.unwrap();
        for public in [true, false] {
            server.state().clear_requests();
            let posted = ctx.add_comment_adf("HAL-12", &adf.to_string(), public, &rec).await.unwrap();
            let newest = posted.comments.last().unwrap();
            assert_eq!(newest.public, public);
            let requests = server.state().requests();
            assert!(requests.iter().all(|r| {
                (r.method == "GET" && r.path == "/rest/servicedeskapi/request/HAL-12/participant")
                    || !r.path.starts_with("/rest/servicedeskapi/")
            }));
            let post = requests
                .iter()
                .find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/HAL-12/comment")
                .unwrap();
            assert_eq!(
                request_body(post),
                json!({
                    "body": adf,
                    "properties": [{ "key": "sd.public.comment", "value": { "internal": !public } }],
                })
            );
        }

        server.state().clear_requests();
        let invalid = json!({
            "type": "doc",
            "version": 1,
            "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "x", "marks": [{ "type": "link", "attrs": { "href": "javascript:alert(1)" } }] }] }]
        });
        match ctx.add_comment_adf("HAL-1", &invalid.to_string(), true, &rec).await {
            Err(CommandError::Invalid(message)) => assert!(message.contains("unsafe link"), "{message}"),
            other => panic!("expected an invalid error, got {other:?}"),
        }
        let malformed = r#"{ "type": "doc", "version": 1, "content": [ { "type": "script" } ] }"#;
        assert!(matches!(
            ctx.add_comment_adf("HAL-1", malformed, true, &rec).await,
            Err(CommandError::Invalid(_))
        ));
        let empty = json!({
            "type": "doc",
            "version": 1,
            "content": [{ "type": "paragraph", "content": [] }]
        });
        match ctx.add_comment_adf("HAL-1", &empty.to_string(), true, &rec).await {
            Err(CommandError::Invalid(message)) => assert_eq!(message, "Write something first"),
            other => panic!("expected an invalid error, got {other:?}"),
        }
        let requests = server.state().requests();
        assert!(requests.iter().all(|r| r.method != "POST"), "invalid replies must not be sent");
        server.stop().await;
    }

    const TEST_PNG: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00,
        0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00,
        0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0, 0x1f, 0x00, 0x05,
        0x00, 0x01, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
        0x60, 0x82,
    ];

    fn media_placeholder_doc(media_id: &str) -> Value {
        json!({
            "type": "doc",
            "version": 1,
            "content": [
                { "type": "paragraph", "content": [{ "type": "text", "text": "See the screenshot:" }] },
                {
                    "type": "mediaSingle",
                    "attrs": { "layout": "align-start" },
                    "content": [{
                        "type": "media",
                        "attrs": {
                            "type": "file",
                            "id": media_id,
                            "collection": "",
                            "alt": "depot shot.png",
                            "width": 640,
                            "height": 480
                        }
                    }]
                }
            ]
        })
    }

    fn png_upload(key: &str) -> ImageUpload {
        ImageUpload {
            placeholder_key: key.to_owned(),
            name: "depot shot.png".into(),
            mime: "image/png".into(),
            bytes: TEST_PNG.to_vec(),
        }
    }

    #[tokio::test]
    async fn comment_with_images_uploads_resolves_and_posts_media_adf() {
        let Harness { server, ctx, rec } = setup().await;
        let before = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        rec.take();
        server.state().clear_requests();

        let adf = media_placeholder_doc("local-image:img-1");
        let result = ctx
            .add_comment_with_images("HAL-1", &adf.to_string(), false, vec![png_upload("img-1")], &rec)
            .await
            .unwrap();
        assert!(result.error.is_none(), "{:?}", result.error);
        let uploaded = result.uploaded.first().ok_or("expected one upload").unwrap();
        assert_eq!(uploaded.placeholder_key, "img-1");
        assert_eq!(uploaded.attachment_id, "93001");
        assert_eq!(uploaded.width, 1);
        assert_eq!(uploaded.height, 1);
        assert!(quay_jira::media::is_uuid(&uploaded.media_id));
        let ticket = result.ticket.ok_or("expected refreshed ticket").unwrap();
        assert_eq!(ticket.comments.len(), before.comments.len() + 1);
        assert!(!ticket.comments.last().unwrap().public);
        assert_eq!(ticket.attachments.len(), 1);
        assert_eq!(ticket.attachments[0].filename, "depot shot.png");
        assert!(rec.take().iter().any(|c| c.keys == ["HAL-1"]));

        let requests = server.state().requests();
        assert!(
            requests
                .iter()
                .any(|r| { r.method == "POST" && r.path == "/rest/api/3/issue/HAL-1/attachments" })
        );
        assert!(
            requests
                .iter()
                .any(|r| { r.method == "GET" && r.path == "/rest/api/3/attachment/content/93001" })
        );
        let post = requests
            .iter()
            .find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/HAL-1/comment")
            .unwrap();
        let body = request_body(post);
        assert_eq!(
            body["properties"],
            json!([{ "key": "sd.public.comment", "value": { "internal": true } }])
        );
        let media = &body["body"]["content"][1]["content"][0];
        assert_eq!(body["body"]["content"][1]["attrs"]["layout"], json!("align-start"));
        assert_eq!(media["type"], json!("media"));
        assert_eq!(media["attrs"]["type"], json!("file"));
        assert_eq!(media["attrs"]["id"], json!(uploaded.media_id));
        assert_eq!(media["attrs"]["collection"], json!(""));
        assert_eq!(media["attrs"]["alt"], json!("depot shot.png"));
        assert_eq!(media["attrs"]["width"], json!(1));
        assert_eq!(media["attrs"]["height"], json!(1));

        // Plain (non-request) issues post to the same platform endpoint with no
        // service-desk property.
        ctx.refresh("INT-1", &rec).await.unwrap();
        server.state().clear_requests();
        let plain = ctx
            .add_comment_with_images(
                "INT-1",
                &media_placeholder_doc("local-image:img-1").to_string(),
                true,
                vec![png_upload("img-1")],
                &rec,
            )
            .await
            .unwrap();
        assert!(plain.error.is_none());
        let post = server
            .state()
            .requests()
            .into_iter()
            .find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/INT-1/comment")
            .unwrap();
        assert!(request_body(&post).get("properties").is_none());

        // A service-desk issue without a request type still supports images in
        // both public replies and internal notes.
        ctx.refresh("HAL-12", &rec).await.unwrap();
        for public in [true, false] {
            server.state().clear_requests();
            let result = ctx
                .add_comment_with_images(
                    "HAL-12",
                    &media_placeholder_doc("local-image:img-1").to_string(),
                    public,
                    vec![png_upload("img-1")],
                    &rec,
                )
                .await
                .unwrap();
            assert!(result.error.is_none(), "{:?}", result.error);
            let ticket = result.ticket.unwrap();
            assert_eq!(ticket.comments.last().unwrap().public, public);
            let requests = server.state().requests();
            assert!(requests.iter().all(|r| {
                (r.method == "GET" && r.path == "/rest/servicedeskapi/request/HAL-12/participant")
                    || !r.path.starts_with("/rest/servicedeskapi/")
            }));
            assert!(
                requests
                    .iter()
                    .any(|r| r.method == "POST" && r.path == "/rest/api/3/issue/HAL-12/attachments")
            );
            let post = requests
                .iter()
                .find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/HAL-12/comment")
                .unwrap();
            assert_eq!(
                request_body(post).get("properties"),
                Some(&json!([{ "key": "sd.public.comment", "value": { "internal": !public } }]))
            );
        }

        // Invalid bytes fail before any upload request.
        server.state().clear_requests();
        let bad = ImageUpload {
            placeholder_key: "img-1".into(),
            name: "bad.png".into(),
            mime: "image/png".into(),
            bytes: b"not an image".to_vec(),
        };
        let error =
            ctx.add_comment_with_images("HAL-1", &adf.to_string(), true, vec![bad], &rec).await.unwrap_err();
        assert!(matches!(error, CommandError::Invalid(_)));
        assert!(server.state().requests().is_empty());

        // More than ten images, or a mime type with parameters, fail before any request.
        let eleven: Vec<ImageUpload> = (0..11).map(|n| png_upload(&format!("img-{n}"))).collect();
        let error =
            ctx.add_comment_with_images("HAL-1", &adf.to_string(), true, eleven, &rec).await.unwrap_err();
        assert!(matches!(error, CommandError::Invalid(_)));
        let mut injected = png_upload("img-1");
        injected.mime = "image/png;\r\nX-Injected: 1".into();
        let error = ctx
            .add_comment_with_images("HAL-1", &adf.to_string(), true, vec![injected], &rec)
            .await
            .unwrap_err();
        assert!(matches!(error, CommandError::Invalid(_)));
        assert!(server.state().requests().is_empty());
        server.stop().await;
    }

    #[tokio::test]
    async fn uploads_an_image_larger_than_the_default_body_limit() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap();
        // A valid PNG header padded to 3 MB (dimensions come from the header).
        let mut big = png_upload("img-1");
        big.bytes.resize(3 * 1024 * 1024, 0);
        let result = ctx
            .add_comment_with_images(
                "HAL-1",
                &media_placeholder_doc("local-image:img-1").to_string(),
                true,
                vec![big],
                &rec,
            )
            .await
            .unwrap();
        assert!(result.error.is_none(), "{:?}", result.error);
        let ticket = result.ticket.unwrap();
        assert_eq!(ticket.attachments.last().map(|a| a.size), Some(3 * 1024 * 1024));
        server.stop().await;
    }

    #[tokio::test]
    async fn failed_media_id_lookup_removes_the_upload_and_posts_nothing() {
        let Harness { server, ctx, rec } = setup().await;
        let before = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        server.state().clear_requests();
        // One more failure than the lookup retries, so it gives up.
        server.state().fail_next_on(
            "GET",
            "/rest/api/3/attachment/content/",
            quay_mock::Failure::ServerError,
            4,
        );
        let placeholder = media_placeholder_doc("local-image:img-1");
        let failed = ctx
            .add_comment_with_images("HAL-1", &placeholder.to_string(), true, vec![png_upload("img-1")], &rec)
            .await
            .unwrap();
        assert!(failed.ticket.is_none());
        assert!(failed.error.is_some());
        assert!(failed.uploaded.is_empty());
        let requests = server.state().requests();
        let lookups = requests
            .iter()
            .filter(|r| r.method == "GET" && r.path.starts_with("/rest/api/3/attachment/content/"))
            .count();
        assert_eq!(lookups, 4);
        assert!(
            requests.iter().any(|r| r.method == "DELETE" && r.path.starts_with("/rest/api/3/attachment/"))
        );
        assert!(!requests.iter().any(|r| r.path == "/rest/api/3/issue/HAL-1/comment"));
        let after = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert_eq!(after.attachments.len(), before.attachments.len());
        assert_eq!(after.comments.len(), before.comments.len());

        // A transient failure is retried and the send goes through.
        server.state().clear_requests();
        server.state().fail_next_on(
            "GET",
            "/rest/api/3/attachment/content/",
            quay_mock::Failure::ServerError,
            1,
        );
        let ok = ctx
            .add_comment_with_images("HAL-1", &placeholder.to_string(), true, vec![png_upload("img-1")], &rec)
            .await
            .unwrap();
        assert!(ok.error.is_none(), "{:?}", ok.error);
        assert_eq!(ok.ticket.unwrap().attachments.len(), before.attachments.len() + 1);
        server.stop().await;
    }

    #[tokio::test]
    async fn failed_post_returns_uploaded_ids_so_retry_does_not_upload_again() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap();
        server.state().clear_requests();
        server.state().fail_next_on(
            "POST",
            "/rest/api/3/issue/HAL-1/comment",
            quay_mock::Failure::ServerError,
            1,
        );
        let placeholder = media_placeholder_doc("local-image:img-1");
        let failed = ctx
            .add_comment_with_images("HAL-1", &placeholder.to_string(), true, vec![png_upload("img-1")], &rec)
            .await
            .unwrap();
        assert!(failed.ticket.is_none());
        assert!(failed.error.is_some());
        let uploaded = failed.uploaded.first().unwrap().clone();
        assert!(server.state().requests().iter().any(|r| r.path == "/rest/api/3/issue/HAL-1/attachments"));

        server.state().clear_requests();
        let resolved = media_placeholder_doc(&uploaded.media_id);
        let retried = ctx
            .add_comment_with_images("HAL-1", &resolved.to_string(), true, Vec::new(), &rec)
            .await
            .unwrap();
        assert!(retried.error.is_none(), "{:?}", retried.error);
        assert!(retried.ticket.is_some());
        let requests = server.state().requests();
        assert!(
            requests.iter().all(|r| !r.path.ends_with("/attachments")),
            "retry must not upload the image again"
        );
        server.stop().await;
    }

    #[tokio::test]
    async fn jira_error_bodies_reach_the_ui() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        match ctx.transition("HAL-1", "999", &rec).await {
            Err(CommandError::Invalid(message)) => {
                assert!(message.contains("Transition id is not valid for this issue."), "{message}");
            }
            other => panic!("expected an invalid error, got {other:?}"),
        }
        match ctx.assign("HAL-1", Some("ghost-9999"), &rec).await {
            Err(CommandError::Invalid(message)) => assert!(message.contains("ghost-9999"), "{message}"),
            other => panic!("expected an invalid error, got {other:?}"),
        }
        server.stop().await;
    }

    #[tokio::test]
    async fn refresh_keeps_sidebar_details_and_request_participants() {
        let Harness { server, ctx, rec } = setup().await;
        let ticket = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert_eq!(
            ticket.issue.components,
            vec![NamedChoice { id: "10102".into(), name: "Dispatch App".into() }]
        );
        assert_eq!(
            ticket.issue.fix_versions,
            vec![NamedChoice { id: "20102".into(), name: "2027.01".into() }]
        );
        assert_eq!(ticket.issue.due_date.as_deref(), Some("2027-01-15"));
        assert_eq!(ticket.issue.organizations, vec!["Halden Logistics"]);
        assert_eq!(
            ticket.issue.request_participants.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Mark Ellis", "John Ahern"]
        );
        // Reading from the cache returns the same details.
        let cached = ctx.load("HAL-1").await.unwrap().unwrap();
        assert_eq!(cached.issue.components, ticket.issue.components);
        assert_eq!(cached.issue.request_participants.len(), 2);

        // A software issue has none of the service-desk details.
        let plain = ctx.refresh("INT-1", &rec).await.unwrap().unwrap();
        assert_eq!(plain.issue.components, vec![NamedChoice { id: "10501".into(), name: "Security".into() }]);
        assert_eq!(plain.issue.organizations, Vec::<String>::new());
        assert!(plain.issue.request_participants.is_empty());
        server.stop().await;
    }

    #[tokio::test]
    async fn sidebar_field_writes_use_editmeta_and_put_should_not_retry_5xx() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        ctx.refresh("INT-1", &rec).await.unwrap().unwrap();

        // Editmeta reflects Jira: resolution is absent for HAL-1, present for INT-1.
        let hal_fields = ctx.fields("HAL-1").await.unwrap();
        assert!(hal_fields.fields.iter().any(|f| f.key == "labels"));
        assert!(hal_fields.fields.iter().any(|f| f.key == "components"));
        assert!(hal_fields.fields.iter().any(|f| f.key == "fixVersions"));
        assert!(hal_fields.fields.iter().any(|f| f.key == "duedate"));
        assert!(hal_fields.fields.iter().any(|f| f.key == "reporter"));
        assert!(!hal_fields.fields.iter().any(|f| f.key == "resolution"));
        let int_fields = ctx.fields("INT-1").await.unwrap();
        assert!(int_fields.fields.iter().any(|f| f.key == "resolution"));
        assert!(
            int_fields.fields.iter().any(|f| f.key == "reporter"),
            "reporter is editable on software INT-1"
        );
        let epic_fields = ctx.fields("INT-6").await.unwrap();
        assert!(!epic_fields.fields.iter().any(|f| f.key == "reporter"));

        // Labels use update add/remove operations so concurrent edits survive.
        server.state().clear_requests();
        let labels = ctx
            .set_labels("HAL-1", vec!["urgent".into(), "urgent".into()], vec!["scanner".into()], &rec)
            .await
            .unwrap();
        assert!(labels.issue.labels.contains(&"urgent".to_owned()));
        assert!(!labels.issue.labels.contains(&"scanner".to_owned()));
        let requests = server.state().requests();
        let put = requests.iter().find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1").unwrap();
        assert_eq!(
            request_body(put),
            json!({ "update": { "labels": [{ "add": "urgent" }, { "remove": "scanner" }] } })
        );

        // Multi-select fields send fields.components / fields.fixVersions ids.
        server.state().clear_requests();
        let changed = ctx.set_components("HAL-1", vec!["10101".into(), "10102".into()], &rec).await.unwrap();
        assert_eq!(
            changed.issue.components,
            [
                NamedChoice { id: "10101".into(), name: "Scanner Hardware".into() },
                NamedChoice { id: "10102".into(), name: "Dispatch App".into() },
            ]
        );
        let requests = server.state().requests();
        let put = requests.iter().find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1").unwrap();
        assert_eq!(
            request_body(put),
            json!({ "fields": { "components": [{ "id": "10101" }, { "id": "10102" }] } })
        );

        server.state().clear_requests();
        let versions = ctx.set_fix_versions("HAL-1", vec!["20102".into()], &rec).await.unwrap();
        assert_eq!(versions.issue.fix_versions, [NamedChoice { id: "20102".into(), name: "2027.01".into() }]);
        let requests = server.state().requests();
        let put = requests.iter().find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1").unwrap();
        assert_eq!(request_body(put), json!({ "fields": { "fixVersions": [{ "id": "20102" }] } }));

        // Due date sends YYYY-MM-DD and clears with null.
        server.state().clear_requests();
        let dated = ctx.set_due_date("HAL-1", Some("2027-02-01".into()), &rec).await.unwrap();
        assert_eq!(dated.issue.due_date.as_deref(), Some("2027-02-01"));
        let requests = server.state().requests();
        let put = requests.iter().find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1").unwrap();
        assert_eq!(request_body(put), json!({ "fields": { "duedate": "2027-02-01" } }));
        server.state().clear_requests();
        let cleared = ctx.set_due_date("HAL-1", None, &rec).await.unwrap();
        assert_eq!(cleared.issue.due_date, None);
        let requests = server.state().requests();
        let put = requests.iter().find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1").unwrap();
        assert_eq!(request_body(put), json!({ "fields": { "duedate": null } }));

        // Whitespace-only clears too; malformed or impossible dates are refused.
        server.state().clear_requests();
        let blank = ctx.set_due_date("HAL-1", Some("   ".into()), &rec).await.unwrap();
        assert_eq!(blank.issue.due_date, None);
        server.state().clear_requests();
        for bad in
            ["2027-2-01", "2027-02-1", "2027-02-01x", "20270201", "2027-02-29", "2027-13-01", "2027/02/01"]
        {
            assert!(
                ctx.set_due_date("HAL-1", Some(bad.into()), &rec).await.is_err(),
                "accepted due date {bad}"
            );
        }
        assert!(!server.state().requests().iter().any(|r| r.method == "PUT"));

        // Reporter uses fields.reporter.accountId.
        server.state().clear_requests();
        let reporter = ctx.set_reporter("HAL-1", "priya-0002", &rec).await.unwrap();
        assert_eq!(reporter.issue.reporter.as_ref().unwrap().display_name, "Priya Nair");
        let requests = server.state().requests();
        let put = requests.iter().find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1").unwrap();
        assert_eq!(request_body(put), json!({ "fields": { "reporter": { "accountId": "priya-0002" } } }));

        // Resolution is refused where editmeta does not include it, with no PUT.
        server.state().clear_requests();
        match ctx.set_resolution("HAL-1", Some("1".into()), &rec).await {
            Err(CommandError::Invalid(message)) => {
                assert_eq!(message, "Resolution can't be changed on this ticket.");
            }
            other => panic!("expected resolution refusal, got {other:?}"),
        }
        assert!(
            !server.state().requests().iter().any(|r| r.method == "PUT"),
            "a refused edit must not write"
        );

        // Resolution is written where editmeta includes it (INT-1).
        server.state().clear_requests();
        let resolved = ctx.set_resolution("INT-1", Some("2".into()), &rec).await.unwrap();
        assert_eq!(resolved.issue.resolution.as_deref(), Some("Duplicate"));
        let requests = server.state().requests();
        let put = requests.iter().find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/INT-1").unwrap();
        assert_eq!(request_body(put), json!({ "fields": { "resolution": { "id": "2" } } }));

        // Invalid values are refused before any request is sent.
        server.state().clear_requests();
        assert!(ctx.set_labels("HAL-1", vec!["two words".into()], Vec::new(), &rec).await.is_err());
        assert!(ctx.set_due_date("HAL-1", Some("2027-02-30".into()), &rec).await.is_err());
        assert!(ctx.set_components("HAL-1", vec!["99999".into()], &rec).await.is_err());
        assert!(!server.state().requests().iter().any(|r| r.method == "PUT"));

        // A 5xx on the field PUT is never retried.
        server.state().clear_requests();
        server.state().fail_next_on("PUT", "/rest/api/3/issue/HAL-1", Failure::ServerError, 1);
        let failed = ctx.set_due_date("HAL-1", Some("2027-03-01".into()), &rec).await;
        assert!(failed.is_err());
        let requests = server.state().requests();
        let puts =
            requests.iter().filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1").count();
        assert_eq!(puts, 1, "field writes are sent once on a server error");
        server.stop().await;
    }

    #[tokio::test]
    async fn refresh_reads_participants_from_the_field_and_keeps_cache_on_failure() {
        let Harness { server, ctx, rec } = setup().await;
        let first = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert_eq!(
            first.issue.request_participants.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Mark Ellis", "John Ahern"]
        );
        assert!(
            server.state().requests().iter().any(|r| {
                r.method == "GET"
                    && r.path == "/rest/api/3/issue/HAL-1"
                    && r.query.contains("customfield_10061")
            }),
            "participants come from the issue's Request participants field"
        );
        assert!(
            !server.state().requests().iter().any(|r| r.path.starts_with("/rest/servicedeskapi/request/")),
            "the sidebar does not depend on the servicedeskapi participant endpoint"
        );

        // A failed refresh never wipes cached participants (or approvers).
        server.state().clear_requests();
        server.state().fail_next_on("GET", "/rest/api/3/issue/HAL-1", Failure::ServerError, 4);
        assert!(ctx.refresh("HAL-1", &rec).await.is_err());
        let cached = ctx.load("HAL-1").await.unwrap().unwrap();
        assert_eq!(
            cached.issue.request_participants.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Mark Ellis", "John Ahern"],
            "a failed ticket refresh must not wipe cached participants"
        );

        // An older service-desk ticket without a request type still gets its
        // participants through the field, with no servicedeskapi request.
        server.state().clear_requests();
        let old = ctx.refresh("HAL-12", &rec).await.unwrap().unwrap();
        assert!(old.is_request);
        assert!(old.issue.request_type.is_none());
        assert_eq!(
            old.issue.request_participants.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Mark Ellis"]
        );
        assert!(
            !server.state().requests().iter().any(|r| r.path.starts_with("/rest/servicedeskapi/request/")),
            "HAL-12 has no request type; its field still carries participants"
        );

        // HAL-7 is Pending QA with approvers from the Approvers field.
        let hal7 = ctx.refresh("HAL-7", &rec).await.unwrap().unwrap();
        assert_eq!(hal7.issue.status.name, "Pending QA");
        assert_eq!(
            hal7.issue.approvers.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Priya Nair", "John Ahern"]
        );
        server.stop().await;
    }

    #[tokio::test]
    async fn people_fields_use_editmeta_operations_or_set_and_never_wiped() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        ctx.refresh("BRT-1", &rec).await.unwrap().unwrap();
        ctx.refresh("OKA-1", &rec).await.unwrap().unwrap();

        // Request participants and Approvers carry their custom schema ids.
        let hal_fields = ctx.fields("HAL-1").await.unwrap();
        assert!(hal_fields.has_approvers_field);
        assert_eq!(hal_fields.approvers_field_key.as_deref(), Some("customfield_10050"));
        let participants_field = hal_fields
            .fields
            .iter()
            .find(|f| f.schema_custom.as_deref() == Some("com.atlassian.servicedesk:sd-request-participants"))
            .unwrap();
        assert_eq!(participants_field.key, "customfield_10061");
        assert_eq!(participants_field.operations, ["set", "add", "remove"]);
        let approvers_field = hal_fields
            .fields
            .iter()
            .find(|f| f.schema_custom.as_deref() == Some("com.atlassian.servicedesk:sd-approvers"))
            .unwrap();
        assert_eq!(approvers_field.key, "customfield_10050");
        assert_eq!(approvers_field.operations, ["set", "add", "remove"]);

        // HAL-1 offers add/remove: participants uses update operations so
        // other people's concurrent changes are kept.
        server.state().clear_requests();
        let participants = ctx
            .set_people(
                "HAL-1",
                PeopleFieldKind::Participants,
                "customfield_10061",
                vec!["priya-0002".into()],
                vec!["john-0003".into()],
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            participants.issue.request_participants.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["cust-0001", "priya-0002"]
        );
        let put = server
            .state()
            .requests()
            .into_iter()
            .find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1")
            .unwrap();
        assert_eq!(
            request_body(&put),
            json!({ "update": { "customfield_10061": [
                { "add": { "accountId": "priya-0002" } },
                { "remove": { "accountId": "john-0003" } }
            ] } })
        );
        // Undo is the inverse write.
        server.state().clear_requests();
        let undone = ctx
            .set_people(
                "HAL-1",
                PeopleFieldKind::Participants,
                "customfield_10061",
                vec!["john-0003".into()],
                vec!["priya-0002".into()],
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            undone.issue.request_participants.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["cust-0001", "john-0003"]
        );

        // Approvers uses the same add/remove operations.
        server.state().clear_requests();
        let approvers = ctx
            .set_people(
                "HAL-1",
                PeopleFieldKind::Approvers,
                "customfield_10050",
                vec!["aisha-0005".into()],
                Vec::new(),
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            approvers.issue.approvers.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Aisha Khan"]
        );
        let put = server
            .state()
            .requests()
            .into_iter()
            .find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1")
            .unwrap();
        assert_eq!(
            request_body(&put),
            json!({ "update": { "customfield_10050": [{ "add": { "accountId": "aisha-0005" } }] } })
        );

        // BRT-1's screen offers only set: adding a participant fetches the
        // current list and sets the full list so existing people stay.
        server.state().clear_requests();
        let brt_fields = ctx.fields("BRT-1").await.unwrap();
        let brt_participants = brt_fields
            .fields
            .iter()
            .find(|f| f.schema_custom.as_deref() == Some("com.atlassian.servicedesk:sd-request-participants"))
            .unwrap();
        assert_eq!(brt_participants.operations, ["set"]);
        let set = ctx
            .set_people(
                "BRT-1",
                PeopleFieldKind::Participants,
                "customfield_10061",
                vec!["aisha-0005".into()],
                vec!["cust-0003".into()],
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            set.issue.request_participants.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["me-0001", "aisha-0005"]
        );
        let requests = server.state().requests();
        assert!(
            requests.iter().any(|r| {
                r.method == "GET" && r.path == "/rest/api/3/issue/BRT-1" && r.query.contains("fields=")
            }),
            "set fallback reads the current list first"
        );
        let put = requests.iter().find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/BRT-1").unwrap();
        assert_eq!(
            request_body(put),
            json!({ "fields": { "customfield_10061": [
                { "accountId": "me-0001" },
                { "accountId": "aisha-0005" }
            ] } })
        );

        // Editmeta gates both fields: OKA-1 has no participants or approvers
        // on its edit screen, so nothing is written.
        server.state().clear_requests();
        for (kind, field_key) in [
            (PeopleFieldKind::Participants, "customfield_10061"),
            (PeopleFieldKind::Approvers, "customfield_10050"),
        ] {
            match ctx.set_people("OKA-1", kind, field_key, vec!["priya-0002".into()], Vec::new(), &rec).await
            {
                Err(CommandError::Invalid(message)) => {
                    assert!(message.contains("can't be changed on this ticket"), "{message}");
                }
                other => panic!("expected an editmeta refusal, got {other:?}"),
            }
        }
        assert!(!server.state().requests().iter().any(|r| r.method == "PUT"));

        // Invalid input and a 5xx write are refused or sent once, never retried.
        server.state().clear_requests();
        assert!(
            ctx.set_people(
                "HAL-1",
                PeopleFieldKind::Participants,
                "customfield_10061",
                Vec::new(),
                Vec::new(),
                &rec,
            )
            .await
            .is_err()
        );
        assert!(
            ctx.set_people(
                "HAL-1",
                PeopleFieldKind::Participants,
                "customfield_10061",
                vec![" ".into()],
                Vec::new(),
                &rec,
            )
            .await
            .is_err()
        );
        assert!(
            ctx.set_people(
                "HAL-1",
                PeopleFieldKind::Participants,
                "customfield_10061",
                vec!["priya-0002".into()],
                vec!["priya-0002".into()],
                &rec
            )
            .await
            .is_err()
        );
        assert!(!server.state().requests().iter().any(|r| r.method == "PUT"));
        server.state().clear_requests();
        server.state().fail_next_on("PUT", "/rest/api/3/issue/HAL-1", Failure::ServerError, 1);
        assert!(
            ctx.set_people(
                "HAL-1",
                PeopleFieldKind::Approvers,
                "customfield_10050",
                vec!["priya-0002".into()],
                Vec::new(),
                &rec,
            )
            .await
            .is_err()
        );
        assert_eq!(
            server
                .state()
                .requests()
                .iter()
                .filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1")
                .count(),
            1,
            "people writes are sent once on a server error"
        );
        server.stop().await;
    }

    #[tokio::test]
    async fn people_writes_fall_back_once_to_set_or_use_the_set_path_when_operations_are_omitted() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        // A 400 field error from add/remove operations falls back once to a
        // locked fetch-and-set write.
        server.state().reject_update_operations("customfield_10061");
        server.state().clear_requests();
        let updated = ctx
            .set_people(
                "HAL-1",
                PeopleFieldKind::Participants,
                "customfield_10061",
                vec!["priya-0002".into()],
                vec!["john-0003".into()],
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            updated.issue.request_participants.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["cust-0001", "priya-0002"]
        );
        let requests = server.state().requests();
        let puts: Vec<_> =
            requests.iter().filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1").collect();
        assert_eq!(puts.len(), 2, "{requests:?}");
        assert_eq!(
            request_body(puts[0]),
            json!({ "update": { "customfield_10061": [
                { "add": { "accountId": "priya-0002" } },
                { "remove": { "accountId": "john-0003" } }
            ] } })
        );
        assert_eq!(
            request_body(puts[1]),
            json!({ "fields": { "customfield_10061": [
                { "accountId": "cust-0001" },
                { "accountId": "priya-0002" }
            ] } })
        );
        server.stop().await;

        // Omitted operations mean set only, even without a fallback error.
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        server.state().omit_people_field_operations();
        let fields = ctx.fields("HAL-1").await.unwrap();
        assert!(fields.has_approvers_field);
        for schema in
            ["com.atlassian.servicedesk:sd-request-participants", "com.atlassian.servicedesk:sd-approvers"]
        {
            let field =
                fields.fields.iter().find(|field| field.schema_custom.as_deref() == Some(schema)).unwrap();
            assert!(field.operations.is_empty(), "{schema} operations: {:?}", field.operations);
        }
        server.state().clear_requests();
        let updated = ctx
            .set_people(
                "HAL-1",
                PeopleFieldKind::Approvers,
                "customfield_10050",
                vec!["aisha-0005".into()],
                Vec::new(),
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            updated.issue.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["aisha-0005"]
        );
        let requests = server.state().requests();
        let puts: Vec<_> =
            requests.iter().filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1").collect();
        assert_eq!(puts.len(), 1, "{requests:?}");
        assert_eq!(
            request_body(puts[0]),
            json!({ "fields": { "customfield_10050": [{ "accountId": "aisha-0005" }] } })
        );
        server.stop().await;
    }

    #[tokio::test]
    async fn picker_approvers_refreshes_cached_empties_and_writes_add_remove_undo_and_fallback() {
        let Harness { server, ctx, rec } = setup_with(Fixtures::picker_approvers(now_ms())).await;

        // An old cached copy with no approvers (known false) is replaced by
        // opening/refreshing the ticket, whose fetch asks for customfield_11300.
        let fresh = ctx.client.issue("HAL-7").await.unwrap().unwrap();
        let mut cached = fresh;
        cached.approvers.clear();
        cached.approvers_known = false;
        ctx.store.upsert_issues(std::slice::from_ref(&cached)).unwrap();
        assert!(ctx.load("HAL-7").await.unwrap().unwrap().issue.approvers.is_empty());
        server.state().clear_requests();
        let ticket = ctx.refresh("HAL-7", &rec).await.unwrap().unwrap();
        assert_eq!(ticket.issue.status.name, "Pending QA");
        assert!(ticket.issue.approvers_known);
        assert_eq!(
            ticket.issue.approvers.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Priya Nair"]
        );
        assert!(
            server.state().requests().iter().any(|r| {
                r.method == "GET"
                    && r.path == "/rest/api/3/issue/HAL-7"
                    && r.query.contains("customfield_11300")
            }),
            "refresh requests the picker Approvers field"
        );

        // Ticket fields name the editmeta key the ticket actually has.
        let fields = ctx.fields("HAL-7").await.unwrap();
        assert!(fields.has_approvers_field);
        assert_eq!(fields.approvers_field_key.as_deref(), Some("customfield_11300"));
        let approvers = fields.fields.iter().find(|f| f.key == "customfield_11300").unwrap();
        assert_eq!(
            approvers.schema_custom.as_deref(),
            Some("com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker")
        );
        assert_eq!(approvers.operations, ["set", "add", "remove"]);
        assert!(
            fields
                .fields
                .iter()
                .all(|f| f.schema_custom.as_deref() != Some("com.atlassian.servicedesk:sd-approvers"))
        );

        // Add writes an add operation to customfield_11300 with accountId.
        server.state().clear_requests();
        let added = ctx
            .set_people(
                "HAL-7",
                PeopleFieldKind::Approvers,
                "customfield_11300",
                vec!["aisha-0005".into()],
                Vec::new(),
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            added.issue.approvers.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Priya Nair", "Aisha Khan"]
        );
        let puts: Vec<_> = server
            .state()
            .requests()
            .into_iter()
            .filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-7")
            .collect();
        assert_eq!(puts.len(), 1);
        assert_eq!(
            request_body(&puts[0]),
            json!({ "update": { "customfield_11300": [
                { "add": { "accountId": "aisha-0005" } }
            ] } })
        );

        // Remove writes a remove operation to customfield_11300.
        server.state().clear_requests();
        let removed = ctx
            .set_people(
                "HAL-7",
                PeopleFieldKind::Approvers,
                "customfield_11300",
                Vec::new(),
                vec!["priya-0002".into()],
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            removed.issue.approvers.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Aisha Khan"]
        );
        let put = server
            .state()
            .requests()
            .into_iter()
            .find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-7")
            .unwrap();
        assert_eq!(
            request_body(&put),
            json!({ "update": { "customfield_11300": [
                { "remove": { "accountId": "priya-0002" } }
            ] } })
        );

        // Undo is the inverse write: add back the removed person and remove
        // the added one, in one update against the same field.
        server.state().clear_requests();
        let undone = ctx
            .set_people(
                "HAL-7",
                PeopleFieldKind::Approvers,
                "customfield_11300",
                vec!["priya-0002".into()],
                vec!["aisha-0005".into()],
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            undone.issue.approvers.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Priya Nair"]
        );
        let put = server
            .state()
            .requests()
            .into_iter()
            .find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-7")
            .unwrap();
        assert_eq!(
            request_body(&put),
            json!({ "update": { "customfield_11300": [
                { "add": { "accountId": "priya-0002" } },
                { "remove": { "accountId": "aisha-0005" } }
            ] } })
        );

        // A 400 field error on add/remove falls back once to the locked
        // fetch-and-set write with the full list.
        server.state().reject_update_operations("customfield_11300");
        server.state().clear_requests();
        let fallen_back = ctx
            .set_people(
                "HAL-7",
                PeopleFieldKind::Approvers,
                "customfield_11300",
                vec!["john-0003".into()],
                vec!["priya-0002".into()],
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            fallen_back.issue.approvers.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["John Ahern"]
        );
        let puts: Vec<_> = server
            .state()
            .requests()
            .into_iter()
            .filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-7")
            .collect();
        assert_eq!(puts.len(), 2, "{puts:?}");
        assert_eq!(
            request_body(&puts[0]),
            json!({ "update": { "customfield_11300": [
                { "add": { "accountId": "john-0003" } },
                { "remove": { "accountId": "priya-0002" } }
            ] } })
        );
        assert_eq!(
            request_body(&puts[1]),
            json!({ "fields": { "customfield_11300": [{ "accountId": "john-0003" }] } })
        );

        // A key that is not one of the discovered Approvers fields is refused,
        // even when it is the sd-approvers id some other site used.
        server.state().clear_requests();
        let wrong = ctx
            .set_people(
                "HAL-7",
                PeopleFieldKind::Approvers,
                "customfield_10050",
                vec!["aisha-0005".into()],
                Vec::new(),
                &rec,
            )
            .await
            .unwrap_err();
        assert!(format!("{wrong:?}").contains("can't be changed on this ticket"), "{wrong:?}");
        assert!(!server.state().requests().iter().any(|r| r.method == "PUT"));
        server.stop().await;
    }

    #[tokio::test]
    async fn refresh_preserves_cached_people_when_the_issue_get_omits_their_fields() {
        let Harness { server, ctx, rec } = setup_with(Fixtures::picker_approvers(now_ms())).await;
        let hal7 = ctx.refresh("HAL-7", &rec).await.unwrap().unwrap();
        assert_eq!(
            hal7.issue.approvers.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Priya Nair"]
        );
        let hal1 = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert_eq!(
            hal1.issue.request_participants.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Mark Ellis", "John Ahern"]
        );
        server.state().omit_issue_field("HAL-7", "customfield_11300");
        server.state().omit_issue_field("HAL-1", "customfield_10500");
        server.state().clear_requests();

        let kept7 = ctx.refresh("HAL-7", &rec).await.unwrap().unwrap();
        assert!(!kept7.issue.approvers_known);
        assert_eq!(
            kept7.issue.approvers.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Priya Nair"],
            "an omitted Approvers field must not wipe the cached approvers"
        );
        let kept1 = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert!(!kept1.issue.request_participants_known);
        assert_eq!(
            kept1.issue.request_participants.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Mark Ellis", "John Ahern"],
            "an omitted Request participants field must not wipe cached participants"
        );
        server.stop().await;
    }

    #[tokio::test]
    async fn refresh_reads_only_the_tickets_editmeta_approvers_field() {
        let Harness { server, ctx, rec } = setup().await;
        server.state().use_second_approvers_field();
        // Standard list-style issue reads prefer the first discovered
        // sd-approvers field (10050), which still carries two people.
        let preferred = ctx.client.issue("HAL-7").await.unwrap().unwrap();
        assert_eq!(
            preferred.approvers.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
            ["Priya Nair", "John Ahern"]
        );
        // This ticket's editmeta moved to 10062, which starts empty: refresh
        // must ignore the populated 10050 field.
        let exact = ctx.refresh("HAL-7", &rec).await.unwrap().unwrap();
        assert!(exact.issue.approvers_known);
        assert!(exact.issue.approvers.is_empty());
        ctx.client
            .update_issue_fields_once(
                "HAL-7",
                &json!({ "update": { "customfield_10062": [
                    { "add": { "accountId": "aisha-0005" } }
                ] } }),
            )
            .await
            .unwrap();
        let refreshed = ctx.refresh("HAL-7", &rec).await.unwrap().unwrap();
        assert_eq!(
            refreshed.issue.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["aisha-0005"],
            "per-ticket reads must not merge people from another duplicate field"
        );
        server.stop().await;
    }

    #[tokio::test]
    async fn set_people_refuses_a_full_list_when_fresh_read_omits_the_target_field() {
        let Harness { server, ctx, rec } = setup_with(Fixtures::picker_approvers(now_ms())).await;
        ctx.refresh("HAL-7", &rec).await.unwrap().unwrap();
        server.state().reject_update_operations("customfield_11300");
        server.state().omit_issue_field("HAL-7", "customfield_11300");
        server.state().clear_requests();
        match ctx
            .set_people(
                "HAL-7",
                PeopleFieldKind::Approvers,
                "customfield_11300",
                vec!["aisha-0005".into()],
                Vec::new(),
                &rec,
            )
            .await
            .unwrap_err()
        {
            CommandError::Invalid(message) => {
                assert_eq!(message, "Couldn't read the current Approvers, so nothing was changed.")
            }
            other => panic!("expected the unreadable-field refusal, got {other:?}"),
        }
        let requests = server.state().requests();
        let puts: Vec<_> =
            requests.iter().filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-7").collect();
        assert_eq!(puts.len(), 1, "only the rejected update attempt is sent: {requests:?}");
        assert_eq!(
            request_body(puts[0]),
            json!({ "update": { "customfield_11300": [
                { "add": { "accountId": "aisha-0005" } }
            ] } })
        );
        server.state().clear_issue_field_overrides("HAL-7");
        let unchanged = ctx.client.issue("HAL-7").await.unwrap().unwrap();
        assert_eq!(
            unchanged.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["priya-0002"]
        );

        // Same rule for Request participants on the picker site.
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        server.state().reject_update_operations("customfield_10500");
        server.state().omit_issue_field("HAL-1", "customfield_10500");
        server.state().clear_requests();
        match ctx
            .set_people(
                "HAL-1",
                PeopleFieldKind::Participants,
                "customfield_10500",
                vec!["aisha-0005".into()],
                Vec::new(),
                &rec,
            )
            .await
            .unwrap_err()
        {
            CommandError::Invalid(message) => {
                assert_eq!(message, "Couldn't read the current Request participants, so nothing was changed.")
            }
            other => panic!("expected the unreadable-field refusal, got {other:?}"),
        }
        let requests = server.state().requests();
        let puts: Vec<_> =
            requests.iter().filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1").collect();
        assert_eq!(puts.len(), 1, "only the rejected update attempt is sent: {requests:?}");
        assert_eq!(
            request_body(puts[0]),
            json!({ "update": { "customfield_10500": [
                { "add": { "accountId": "aisha-0005" } }
            ] } })
        );
        server.state().clear_issue_field_overrides("HAL-1");
        let unchanged = ctx.client.issue("HAL-1").await.unwrap().unwrap();
        assert_eq!(
            unchanged.request_participants.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["cust-0001", "john-0003"]
        );
        server.stop().await;
    }

    #[tokio::test]
    async fn present_null_people_value_is_empty_and_generic_400_falls_back_once() {
        assert_eq!(account_ids_from_value(&Value::Null, true), Some(Vec::new()));
        assert_eq!(account_ids_from_value(&json!([]), true), Some(Vec::new()));
        assert_eq!(account_ids_from_value(&json!("bad"), true), None);
        assert_eq!(account_ids_from_value(&json!({"accountId": "a"}), false), Some(vec!["a".to_owned()]));

        // A present null is present-and-empty: the locked set writes just the
        // added person when the field's operations omit add/remove.
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        server.state().omit_people_field_operations();
        server.state().null_issue_field("HAL-1", "customfield_10061");
        server.state().clear_requests();
        ctx.set_people(
            "HAL-1",
            PeopleFieldKind::Participants,
            "customfield_10061",
            vec!["aisha-0005".into()],
            Vec::new(),
            &rec,
        )
        .await
        .unwrap();
        let puts: Vec<_> = server
            .state()
            .requests()
            .into_iter()
            .filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1")
            .collect();
        assert_eq!(puts.len(), 1, "set-only operations take the set path directly");
        assert_eq!(
            request_body(&puts[0]),
            json!({ "fields": { "customfield_10061": [{ "accountId": "aisha-0005" }] } })
        );
        server.stop().await;

        // Any generic 400 on the first people-field update falls back once to
        // the locked fresh read and full-list set.
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        server.state().clear_requests();
        server.state().fail_next_on("PUT", "/rest/api/3/issue/HAL-1", Failure::BadRequest, 1);
        let updated = ctx
            .set_people(
                "HAL-1",
                PeopleFieldKind::Participants,
                "customfield_10061",
                vec!["aisha-0005".into()],
                Vec::new(),
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            updated.issue.request_participants.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["cust-0001", "john-0003", "aisha-0005"]
        );
        let puts: Vec<_> = server
            .state()
            .requests()
            .into_iter()
            .filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1")
            .collect();
        assert_eq!(puts.len(), 2, "{puts:?}");
        assert_eq!(
            request_body(&puts[0]),
            json!({ "update": { "customfield_10061": [
                { "add": { "accountId": "aisha-0005" } }
            ] } })
        );
        assert_eq!(
            request_body(&puts[1]),
            json!({ "fields": { "customfield_10061": [
                { "accountId": "cust-0001" },
                { "accountId": "john-0003" },
                { "accountId": "aisha-0005" }
            ] } })
        );
        server.stop().await;
    }

    #[tokio::test]
    async fn duplicate_approvers_fields_use_the_editmeta_key_and_refuse_the_other() {
        let Harness { server, ctx, rec } = setup().await;
        server.state().use_second_approvers_field();
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        let fields = ctx.fields("HAL-1").await.unwrap();
        assert!(fields.has_approvers_field);
        assert_eq!(fields.approvers_field_key.as_deref(), Some("customfield_10062"));
        let approvers: Vec<_> = fields
            .fields
            .iter()
            .filter(|field| field.schema_custom.as_deref() == Some("com.atlassian.servicedesk:sd-approvers"))
            .collect();
        assert_eq!(approvers.len(), 1);
        assert_eq!(approvers[0].key, "customfield_10062");

        server.state().clear_requests();
        let updated = ctx
            .set_people(
                "HAL-1",
                PeopleFieldKind::Approvers,
                "customfield_10062",
                vec!["aisha-0005".into()],
                Vec::new(),
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            updated.issue.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["aisha-0005"]
        );
        let put = server
            .state()
            .requests()
            .into_iter()
            .find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1")
            .unwrap();
        assert_eq!(
            request_body(&put),
            json!({ "update": { "customfield_10062": [
                { "add": { "accountId": "aisha-0005" } }
            ] } })
        );

        // The first discovered field isn't on this ticket's screen.
        server.state().clear_requests();
        let wrong = ctx
            .set_people(
                "HAL-1",
                PeopleFieldKind::Approvers,
                "customfield_10050",
                vec!["priya-0002".into()],
                Vec::new(),
                &rec,
            )
            .await
            .unwrap_err();
        assert!(format!("{wrong:?}").contains("can't be changed on this ticket"), "{wrong:?}");
        assert!(!server.state().requests().iter().any(|r| r.method == "PUT"));
        server.stop().await;
    }

    #[tokio::test]
    async fn adding_the_reporter_as_a_participant_is_refused_by_the_mock_restriction() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-2", &rec).await.unwrap().unwrap();
        server.state().clear_requests();
        let error = ctx
            .set_people(
                "HAL-2",
                PeopleFieldKind::Participants,
                "customfield_10061",
                vec!["cust-0002".into()],
                Vec::new(),
                &rec,
            )
            .await
            .unwrap_err();
        match error {
            CommandError::Invalid(message) => {
                assert!(
                    message.contains(
                        "Reporter was removed from request participants, due to a Jira Service Management API restriction"
                    ),
                    "{message}"
                );
            }
            other => panic!("expected the reporter restriction, got {other:?}"),
        }
        let hal2 = ctx.refresh("HAL-2", &rec).await.unwrap().unwrap();
        assert!(hal2.issue.request_participants.is_empty());
        server.stop().await;
    }

    #[tokio::test]
    async fn concurrent_set_only_people_writes_keep_both_changes() {
        let Harness { server, ctx, rec } = setup().await;
        let before = ctx.refresh("BRT-1", &rec).await.unwrap().unwrap();
        let initial: Vec<String> =
            before.issue.request_participants.iter().map(|person| person.account_id.clone()).collect();
        server.state().clear_requests();
        let (first, second) = tokio::join!(
            ctx.set_people(
                "BRT-1",
                PeopleFieldKind::Participants,
                "customfield_10061",
                vec!["aisha-0005".into()],
                Vec::new(),
                &rec,
            ),
            ctx.set_people(
                "BRT-1",
                PeopleFieldKind::Participants,
                "customfield_10061",
                vec!["sam-0004".into()],
                Vec::new(),
                &rec,
            ),
        );
        let first = first.unwrap();
        let second = second.unwrap();
        let first_ids: Vec<String> =
            first.issue.request_participants.iter().map(|p| p.account_id.clone()).collect();
        let second_ids: Vec<String> =
            second.issue.request_participants.iter().map(|p| p.account_id.clone()).collect();
        for initial_id in &initial {
            assert!(first_ids.contains(initial_id), "first lost {initial_id}: {first_ids:?}");
            assert!(second_ids.contains(initial_id), "second lost {initial_id}: {second_ids:?}");
        }
        assert!(first_ids.contains(&"aisha-0005".to_owned()), "{first_ids:?}");
        assert!(second_ids.contains(&"sam-0004".to_owned()), "{second_ids:?}");
        let mut expected = initial.clone();
        expected.extend(["aisha-0005".to_owned(), "sam-0004".to_owned()]);
        let refreshed = ctx.refresh("BRT-1", &rec).await.unwrap().unwrap();
        let ids: Vec<String> =
            refreshed.issue.request_participants.iter().map(|p| p.account_id.clone()).collect();
        assert_eq!(ids, expected);
        let puts = server
            .state()
            .requests()
            .into_iter()
            .filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/BRT-1")
            .count();
        assert_eq!(puts, 2);
        server.stop().await;
    }

    #[tokio::test]
    async fn overlapping_sidebar_writes_are_serialised_per_ticket() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        server.state().clear_requests();
        // Delay the first write's refresh so an unlocked second write would
        // overtake it while the read retry waits.
        server.state().fail_next_on("GET", "/rest/api/3/issue/10001/comment", Failure::ServerError, 1);
        let (dated, reported) = tokio::join!(
            ctx.set_due_date("HAL-1", Some("2027-02-01".into()), &rec),
            ctx.set_reporter("HAL-1", "priya-0002", &rec),
        );
        let dated = dated.unwrap();
        let reported = reported.unwrap();
        let requests = server.state().requests();
        let puts: Vec<usize> = requests
            .iter()
            .enumerate()
            .filter(|(_, r)| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1")
            .map(|(index, _)| index)
            .collect();
        let comment_gets: Vec<usize> = requests
            .iter()
            .enumerate()
            .filter(|(_, r)| r.method == "GET" && r.path == "/rest/api/3/issue/10001/comment")
            .map(|(index, _)| index)
            .collect();
        assert_eq!(puts.len(), 2, "{requests:?}");
        assert!(comment_gets.len() >= 2, "{requests:?}");
        assert!(puts[1] > comment_gets[1], "second PUT waited for the first refresh: {requests:?}");
        assert_eq!(dated.issue.due_date.as_deref(), Some("2027-02-01"));
        assert_eq!(dated.issue.reporter.as_ref().map(|u| u.account_id.as_str()), Some("cust-0001"));
        assert_eq!(reported.issue.due_date.as_deref(), Some("2027-02-01"));
        assert_eq!(reported.issue.reporter.as_ref().map(|u| u.account_id.as_str()), Some("priya-0002"));
        let final_ticket = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert_eq!(final_ticket.issue.due_date.as_deref(), Some("2027-02-01"));
        assert_eq!(final_ticket.issue.reporter.as_ref().map(|u| u.account_id.as_str()), Some("priya-0002"));
        server.stop().await;
    }

    #[tokio::test]
    async fn failed_refresh_after_write_returns_the_written_value() {
        let Harness { server, ctx, rec } = setup().await;
        let before = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert_eq!(before.issue.due_date.as_deref(), Some("2027-01-15"));
        server.state().clear_requests();
        // Four 500s exhaust the refresh read retries.
        server.state().fail_next_on("GET", "/rest/api/3/issue/10001/comment", Failure::ServerError, 4);
        let updated = ctx.set_due_date("HAL-1", Some("2027-02-01".into()), &rec).await.unwrap();
        assert_eq!(updated.issue.due_date.as_deref(), Some("2027-02-01"));
        assert_eq!(
            server.state().issue("HAL-1").unwrap()["fields"]["duedate"],
            "2027-02-01",
            "the PUT reached Jira"
        );
        // A people write whose refresh fails keeps the added account id as a
        // placeholder; the interface swaps in the picked name.
        server.state().clear_requests();
        server.state().fail_next_on("GET", "/rest/api/3/issue/10001/comment", Failure::ServerError, 4);
        let added = ctx
            .set_people(
                "HAL-1",
                PeopleFieldKind::Approvers,
                "customfield_10050",
                vec!["aisha-0005".into()],
                Vec::new(),
                &rec,
            )
            .await
            .unwrap();
        let person = added
            .issue
            .approvers
            .iter()
            .find(|person| person.account_id == "aisha-0005")
            .expect("added approver merged into the returned ticket");
        assert_eq!(person.display_name, "aisha-0005");
        server.stop().await;
    }

    fn custom_value(ticket: &Ticket, field_id: &str) -> Option<Value> {
        ticket
            .custom_fields
            .iter()
            .find(|value| value.field_id == field_id)
            .map(|value| serde_json::from_str(&value.value_json).unwrap())
    }

    fn change(value: &Value) -> CustomFieldChange {
        CustomFieldChange {
            value_json: Some(value.to_string()),
            add: Vec::new(),
            remove: Vec::new(),
            expected_json: None,
        }
    }

    fn expected_change(value: &Value, expected: &Value) -> CustomFieldChange {
        CustomFieldChange {
            value_json: Some(value.to_string()),
            add: Vec::new(),
            remove: Vec::new(),
            expected_json: Some(expected.to_string()),
        }
    }

    fn people_change(add: &[&str], remove: &[&str]) -> CustomFieldChange {
        CustomFieldChange {
            value_json: None,
            add: add.iter().map(|id| (*id).to_string()).collect(),
            remove: remove.iter().map(|id| (*id).to_string()).collect(),
            expected_json: None,
        }
    }

    #[tokio::test]
    async fn custom_fields_are_discovered_classified_and_cached() {
        let Harness { server, ctx, rec } = setup().await;
        let ticket = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        let kind = |id: &str| ticket.custom_fields.iter().find(|value| value.field_id == id).map(|v| v.kind);
        assert_eq!(kind("customfield_10070"), Some(CustomFieldKind::Text));
        assert_eq!(kind("customfield_10071"), Some(CustomFieldKind::Number));
        assert_eq!(kind("customfield_10072"), Some(CustomFieldKind::Select));
        assert_eq!(kind("customfield_10073"), Some(CustomFieldKind::MultiSelect));
        assert_eq!(kind("customfield_10074"), Some(CustomFieldKind::Url));
        assert_eq!(kind("customfield_10075"), Some(CustomFieldKind::DateTime));
        assert_eq!(kind("customfield_10078"), Some(CustomFieldKind::Date));
        assert_eq!(kind("customfield_10076"), Some(CustomFieldKind::Cascading));
        assert_eq!(kind("customfield_10051"), Some(CustomFieldKind::User));
        assert_eq!(kind("customfield_10079"), Some(CustomFieldKind::MultiUser));
        // Hidden SLA and Tempo Account never reach the cache.
        assert_eq!(kind("customfield_10077"), None);
        assert_eq!(kind("io.tempo.jira__account"), None);
        assert_eq!(custom_value(&ticket, "customfield_10070"), Some(json!("BK-2041")));
        assert_eq!(
            custom_value(&ticket, "customfield_10072"),
            Some(json!({ "id": "102", "value": "Medium" }))
        );
        assert_eq!(custom_value(&ticket, "customfield_10075"), Some(json!("2027-01-18T09:30:00.000+0000")));
        let booking =
            ticket.custom_fields.iter().find(|value| value.field_id == "customfield_10070").unwrap();
        assert_eq!(booking.name, "Booking reference");
        assert!(!booking.too_large);
        let reviewers =
            ticket.custom_fields.iter().find(|value| value.field_id == "customfield_10079").unwrap();
        assert_eq!(reviewers.name, "Reviewers");
        assert_eq!(reviewers.kind, CustomFieldKind::MultiUser);

        let fields = ctx.fields("HAL-1").await.unwrap();
        let ids: Vec<&str> = fields.custom_fields.iter().map(|field| field.id.as_str()).collect();
        assert!(ids.contains(&"customfield_10070"));
        assert!(ids.contains(&"customfield_10079"));
        assert!(ids.contains(&"customfield_10076"), "read-only cascading select is supported");
        assert!(!ids.contains(&"customfield_10077"), "SLA is hidden");
        assert!(!ids.contains(&"io.tempo.jira__account"), "Tempo Account is hidden");
        assert!(!ids.contains(&"customfield_10050"), "Approvers is shown with its own picker");
        let cascading = fields.custom_fields.iter().find(|field| field.id == "customfield_10076").unwrap();
        assert_eq!(cascading.name, "Product categorization");
        assert_eq!(cascading.kind, CustomFieldKind::Cascading);
        let select = fields.fields.iter().find(|field| field.key == "customfield_10072").unwrap();
        assert_eq!(select.name, "Impact");
        assert_eq!(select.allowed_values.len(), 3);
        assert_eq!(select.allowed_values[2], NamedChoice { id: "103".into(), name: "High".into() });

        // Absent field on a refresh keeps the cached value; present null clears it.
        server.state().omit_issue_field("HAL-1", "customfield_10070");
        let kept = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert_eq!(custom_value(&kept, "customfield_10070"), Some(json!("BK-2041")));
        server.state().clear_issue_field_overrides("HAL-1");
        server.state().null_issue_field("HAL-1", "customfield_10070");
        let cleared = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert_eq!(custom_value(&cleared, "customfield_10070"), None);

        // A cached row whose field id is no longer in the refresh target set
        // (removed, hidden or unsupported) is deleted by the next full refresh.
        ctx.store
            .save_custom_field(
                &cleared.issue.id,
                Some(&CustomFieldRow {
                    field_id: "customfield_stale".into(),
                    name: "Old field".into(),
                    kind: "text".into(),
                    value_json: "\"stale\"".into(),
                    too_large: false,
                    fetched_at: 1,
                }),
                "customfield_stale",
            )
            .unwrap();
        let refreshed = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        assert!(
            refreshed.custom_fields.iter().all(|value| value.field_id != "customfield_stale"),
            "{:?}",
            refreshed.custom_fields
        );
        server.stop().await;
    }

    #[tokio::test]
    async fn custom_field_writes_send_exact_jira_shapes_and_clear_with_null() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        server.state().clear_requests();
        let last_put = |requests: Vec<quay_mock::RecordedRequest>| {
            let put = requests
                .into_iter()
                .find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1")
                .expect("PUT");
            request_body(&put)
        };

        let ticket = ctx
            .set_custom_field("HAL-1", "customfield_10070", change(&json!("BK-9000")), &rec)
            .await
            .unwrap();
        assert_eq!(custom_value(&ticket, "customfield_10070"), Some(json!("BK-9000")));
        assert_eq!(
            last_put(server.state().requests()),
            json!({ "fields": { "customfield_10070": "BK-9000" } })
        );

        server.state().clear_requests();
        let ticket =
            ctx.set_custom_field("HAL-1", "customfield_10070", change(&Value::Null), &rec).await.unwrap();
        assert_eq!(custom_value(&ticket, "customfield_10070"), None);
        assert_eq!(last_put(server.state().requests()), json!({ "fields": { "customfield_10070": null } }));

        server.state().clear_requests();
        ctx.set_custom_field("HAL-1", "customfield_10071", change(&json!(99.5)), &rec).await.unwrap();
        assert_eq!(last_put(server.state().requests()), json!({ "fields": { "customfield_10071": 99.5 } }));

        server.state().clear_requests();
        let ticket = ctx
            .set_custom_field("HAL-1", "customfield_10072", change(&json!({ "value": "High" })), &rec)
            .await
            .unwrap();
        assert_eq!(
            last_put(server.state().requests()),
            json!({ "fields": { "customfield_10072": { "id": "103" } } })
        );
        assert_eq!(custom_value(&ticket, "customfield_10072"), Some(json!({ "id": "103", "value": "High" })));

        server.state().clear_requests();
        let ticket = ctx
            .set_custom_field(
                "HAL-1",
                "customfield_10073",
                change(&json!([{ "id": "201" }, { "id": "202" }])),
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            last_put(server.state().requests()),
            json!({ "fields": { "customfield_10073": [{ "id": "201" }, { "id": "202" }] } })
        );
        assert_eq!(custom_value(&ticket, "customfield_10073").unwrap().as_array().unwrap().len(), 2);

        server.state().clear_requests();
        ctx.set_custom_field("HAL-1", "customfield_10078", change(&json!("2027-03-04")), &rec).await.unwrap();
        assert_eq!(
            last_put(server.state().requests()),
            json!({ "fields": { "customfield_10078": "2027-03-04" } })
        );

        server.state().clear_requests();
        ctx.set_custom_field(
            "HAL-1",
            "customfield_10075",
            change(&json!("2027-03-04T10:15:00.000+0000")),
            &rec,
        )
        .await
        .unwrap();
        assert_eq!(
            last_put(server.state().requests()),
            json!({ "fields": { "customfield_10075": "2027-03-04T10:15:00.000+0000" } })
        );

        // Colon offsets and Z are normalised to Atlassian's documented form
        // before the PUT.
        server.state().clear_requests();
        ctx.set_custom_field("HAL-1", "customfield_10075", change(&json!("2027-03-04T11:15:00+01:00")), &rec)
            .await
            .unwrap();
        assert_eq!(
            last_put(server.state().requests()),
            json!({ "fields": { "customfield_10075": "2027-03-04T11:15:00.000+0100" } })
        );
        server.state().clear_requests();
        ctx.set_custom_field("HAL-1", "customfield_10075", change(&json!("2027-03-04T10:15:00Z")), &rec)
            .await
            .unwrap();
        assert_eq!(
            last_put(server.state().requests()),
            json!({ "fields": { "customfield_10075": "2027-03-04T10:15:00.000+0000" } })
        );

        server.state().clear_requests();
        ctx.set_custom_field(
            "HAL-1",
            "customfield_10074",
            change(&json!("https://portal.halden.example/new")),
            &rec,
        )
        .await
        .unwrap();
        assert_eq!(
            last_put(server.state().requests()),
            json!({ "fields": { "customfield_10074": "https://portal.halden.example/new" } })
        );

        server.state().clear_requests();
        let ticket = ctx
            .set_custom_field(
                "HAL-1",
                "customfield_10051",
                change(&json!({ "accountId": "aisha-0005" })),
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            last_put(server.state().requests()),
            json!({ "fields": { "customfield_10051": { "accountId": "aisha-0005" } } })
        );
        assert_eq!(custom_value(&ticket, "customfield_10051").unwrap()["accountId"], json!("aisha-0005"));
        server.stop().await;
    }

    #[tokio::test]
    async fn custom_field_writes_validate_editmeta_operations_and_shapes_without_put() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        server.state().clear_requests();
        let refused_cases: Vec<(&'static str, CustomFieldChange)> = vec![
            // Outside editmeta: read-only cascading select, hidden SLA, unknown key.
            ("customfield_10076", change(&json!({ "id": "301" }))),
            ("customfield_10077", change(&json!("x"))),
            ("customfield_99999", change(&json!("x"))),
            // Malformed shapes.
            ("customfield_10071", change(&json!("12"))),
            ("customfield_10078", change(&json!("2027-02-30"))),
            ("customfield_10075", change(&json!("2027-03-04T10:15:00"))),
            ("customfield_10072", change(&json!("High"))),
            ("customfield_10072", change(&json!({ "id": "999" }))),
            ("customfield_10073", change(&json!(["201"]))),
            ("customfield_10073", change(&json!([{ "id": "999" }]))),
            ("customfield_10074", change(&json!("not a link"))),
            ("customfield_10051", change(&json!({ "displayName": "Aisha" }))),
        ];
        for (key, bad_change) in refused_cases {
            let result = ctx.set_custom_field("HAL-1", key, bad_change, &rec).await;
            assert!(
                matches!(result, Err(CommandError::Invalid(_))),
                "expected refusal for {key}: {result:?}"
            );
        }
        assert!(!server.state().requests().iter().any(|r| r.method == "PUT"), "nothing was sent");

        // A field on an edit screen with only add/remove is refused for set.
        ctx.refresh("BRT-1", &rec).await.unwrap().unwrap();
        server.state().clear_requests();
        // BRT participants has only set, but BRT generic fields still allow set;
        // the read-only field is refused before any PUT.
        let result =
            ctx.set_custom_field("BRT-1", "customfield_10076", change(&json!({ "id": "1" })), &rec).await;
        assert!(matches!(result, Err(CommandError::Invalid(_))));
        assert!(!server.state().requests().iter().any(|r| r.method == "PUT"));

        // Multi-select clearing sends null and removes the cached row.
        server.state().clear_requests();
        ctx.set_custom_field("HAL-1", "customfield_10073", change(&Value::Null), &rec).await.unwrap();
        let put = server.state().requests().into_iter().find(|r| r.method == "PUT").expect("PUT");
        assert_eq!(request_body(&put), json!({ "fields": { "customfield_10073": null } }));

        // A 5xx is not retried: one PUT and an error.
        server.state().clear_requests();
        server.state().fail_next_on("PUT", "/rest/api/3/issue/HAL-1", Failure::ServerError, 1);
        let result = ctx.set_custom_field("HAL-1", "customfield_10070", change(&json!("Once")), &rec).await;
        assert!(result.is_err());
        let puts = server
            .state()
            .requests()
            .iter()
            .filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1")
            .count();
        assert_eq!(puts, 1, "custom field PUT is one-shot");
        server.stop().await;
    }

    #[tokio::test]
    async fn custom_field_undo_restores_previous_value_through_the_same_path() {
        let Harness { server, ctx, rec } = setup().await;
        let before = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        let previous = custom_value(&before, "customfield_10072").unwrap();
        let previous_text = custom_value(&before, "customfield_10070").unwrap();
        server.state().clear_requests();
        ctx.set_custom_field("HAL-1", "customfield_10072", change(&json!({ "id": "103" })), &rec)
            .await
            .unwrap();
        server.state().clear_requests();
        let undone = ctx
            .set_custom_field(
                "HAL-1",
                "customfield_10072",
                expected_change(&previous, &json!({ "id": "103" })),
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(
            custom_value(&undone, "customfield_10072"),
            Some(json!({ "id": "102", "value": "Medium" }))
        );
        let put = server.state().requests().into_iter().find(|r| r.method == "PUT").expect("PUT");
        assert_eq!(request_body(&put), json!({ "fields": { "customfield_10072": { "id": "102" } } }));
        assert!(server.state().requests().iter().any(|r| {
            r.method == "GET"
                && r.path == "/rest/api/3/issue/HAL-1"
                && r.query.contains("fields=customfield_10072")
        }));

        server.state().clear_requests();
        ctx.set_custom_field("HAL-1", "customfield_10070", change(&Value::Null), &rec).await.unwrap();
        server.state().clear_requests();
        let restored = ctx
            .set_custom_field(
                "HAL-1",
                "customfield_10070",
                expected_change(&previous_text, &Value::Null),
                &rec,
            )
            .await
            .unwrap();
        assert_eq!(custom_value(&restored, "customfield_10070"), Some(previous_text));
        server.stop().await;
    }

    #[tokio::test]
    async fn generic_multi_user_uses_add_remove_and_fresh_read_fallback() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        server.state().clear_requests();
        let added = ctx
            .set_custom_field(
                "HAL-1",
                "customfield_10079",
                people_change(&["aisha-0005"], &["john-0003"]),
                &rec,
            )
            .await
            .unwrap();
        let put = server.state().requests().into_iter().find(|r| r.method == "PUT").expect("PUT");
        assert_eq!(
            request_body(&put),
            json!({ "update": { "customfield_10079": [
                { "add": { "accountId": "aisha-0005" } },
                { "remove": { "accountId": "john-0003" } }
            ] } })
        );
        let people = custom_value(&added, "customfield_10079").unwrap();
        let ids: Vec<&str> =
            people.as_array().unwrap().iter().filter_map(|p| p["accountId"].as_str()).collect();
        assert_eq!(ids, ["priya-0002", "aisha-0005"]);

        // Undo reverses add and remove.
        server.state().clear_requests();
        let undone = ctx
            .set_custom_field(
                "HAL-1",
                "customfield_10079",
                people_change(&["john-0003"], &["aisha-0005"]),
                &rec,
            )
            .await
            .unwrap();
        let people = custom_value(&undone, "customfield_10079").unwrap();
        let ids: Vec<&str> =
            people.as_array().unwrap().iter().filter_map(|p| p["accountId"].as_str()).collect();
        assert_eq!(ids, ["priya-0002", "john-0003"]);

        // With operations omitted, the client reads the field fresh and sets
        // the full list so a concurrent change survives.
        server.state().omit_people_field_operations();
        // Simulate another user adding Aisha directly on the server after the
        // ticket was cached.
        server.state().set_issue_people_field(
            "HAL-1",
            "customfield_10079",
            &["priya-0002", "john-0003", "aisha-0005"],
        );
        server.state().clear_requests();
        let changed = ctx
            .set_custom_field(
                "HAL-1",
                "customfield_10079",
                people_change(&["sam-0004"], &["john-0003"]),
                &rec,
            )
            .await
            .unwrap();
        let people = custom_value(&changed, "customfield_10079").unwrap();
        let ids: Vec<&str> =
            people.as_array().unwrap().iter().filter_map(|p| p["accountId"].as_str()).collect();
        assert_eq!(ids, ["priya-0002", "aisha-0005", "sam-0004"]);
        let requests = server.state().requests();
        assert!(requests.iter().any(|r| {
            r.method == "GET" && r.path == "/rest/api/3/issue/HAL-1" && r.query.contains("customfield_10079")
        }));
        let put = requests.iter().find(|r| r.method == "PUT").unwrap();
        assert_eq!(
            request_body(put),
            json!({ "fields": { "customfield_10079": [
                { "accountId": "priya-0002" },
                { "accountId": "aisha-0005" },
                { "accountId": "sam-0004" }
            ] } })
        );
        server.stop().await;
    }

    #[tokio::test]
    async fn archived_multi_select_keeps_current_value_and_undo_restores_it() {
        let Harness { server, ctx, rec } = setup().await;
        let before = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        let previous = custom_value(&before, "customfield_10073").unwrap();
        assert!(previous.as_array().unwrap().iter().any(|item| item["id"] == "200"));
        server.state().clear_requests();
        // The archived Legacy option is not in editmeta allowedValues, but the
        // current cached value carries it. Replacing the whole list can drop
        // it, and Undo can restore it because expected equals the pre-write
        // value this Undo is reverting.
        ctx.set_custom_field(
            "HAL-1",
            "customfield_10073",
            change(&json!([{ "id": "201" }, { "id": "202" }])),
            &rec,
        )
        .await
        .unwrap();
        server.state().clear_requests();
        let restored = ctx
            .set_custom_field(
                "HAL-1",
                "customfield_10073",
                expected_change(&previous, &json!([{ "id": "201" }, { "id": "202" }])),
                &rec,
            )
            .await
            .unwrap();
        let put = server.state().requests().into_iter().find(|r| r.method == "PUT").expect("PUT");
        assert_eq!(
            request_body(&put),
            json!({ "fields": { "customfield_10073": [
                { "id": "200" }, { "id": "201" }, { "id": "203" }
            ] } })
        );
        assert_eq!(custom_value(&restored, "customfield_10073"), Some(previous));
        server.stop().await;
    }

    #[tokio::test]
    async fn undo_refuses_with_no_put_when_the_field_changed_in_jira() {
        let Harness { server, ctx, rec } = setup().await;
        let before = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        let previous = custom_value(&before, "customfield_10072").unwrap();
        server.state().clear_requests();
        ctx.set_custom_field("HAL-1", "customfield_10072", change(&json!({ "id": "103" })), &rec)
            .await
            .unwrap();
        // A colleague changes Impact after Quay's write.
        server.state().set_issue_custom_field(
            "HAL-1",
            "customfield_10072",
            json!({ "id": "101", "value": "Low" }),
        );
        server.state().clear_requests();
        let error = ctx
            .set_custom_field(
                "HAL-1",
                "customfield_10072",
                expected_change(&previous, &json!({ "id": "103" })),
                &rec,
            )
            .await
            .unwrap_err();
        match error {
            CommandError::Invalid(message) => {
                assert_eq!(message, "Impact changed in Jira since your edit, so Undo did nothing.")
            }
            other => panic!("expected an invalid error, got {other:?}"),
        }
        let requests = server.state().requests();
        assert!(!requests.iter().any(|r| r.method == "PUT"), "{requests:?}");
        assert!(
            requests.iter().all(|r| !r.path.contains("/comment") && !r.path.contains("/changelog")),
            "Undo fresh-reads only the one field: {requests:?}"
        );
        assert!(requests.iter().any(|r| {
            r.method == "GET"
                && r.path == "/rest/api/3/issue/HAL-1"
                && r.query.contains("fields=customfield_10072")
        }));
        assert_eq!(
            server.state().issue("HAL-1").unwrap()["fields"]["customfield_10072"]["id"],
            "101",
            "the colleague's value is untouched"
        );
        server.stop().await;
    }

    #[tokio::test]
    async fn labels_use_add_remove_when_listed_and_set_with_expected_check_otherwise() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        server.state().clear_requests();
        ctx.set_custom_field("HAL-1", quay_mock::TAGS_FIELD, change(&json!(["escalation", "urgent"])), &rec)
            .await
            .unwrap();
        let put = server.state().requests().into_iter().find(|r| r.method == "PUT").expect("PUT");
        assert_eq!(
            request_body(&put),
            json!({ "update": { "customfield_10080": [
                { "add": "urgent" }, { "remove": "scanner" }
            ] } })
        );

        // A stale Undo is refused before any label operation is sent.
        server.state().set_issue_custom_field("HAL-1", quay_mock::TAGS_FIELD, json!(["other"]));
        server.state().clear_requests();
        let error = ctx
            .set_custom_field(
                "HAL-1",
                quay_mock::TAGS_FIELD,
                expected_change(&json!(["scanner", "escalation"]), &json!(["escalation", "urgent"])),
                &rec,
            )
            .await
            .unwrap_err();
        match error {
            CommandError::Invalid(message) => {
                assert_eq!(message, "Tags changed in Jira since your edit, so Undo did nothing.")
            }
            other => panic!("expected an invalid error, got {other:?}"),
        }
        assert!(!server.state().requests().iter().any(|r| r.method == "PUT"));

        // When the field has the fresh value, Undo sends the inverse update.
        server.state().set_issue_custom_field(
            "HAL-1",
            quay_mock::TAGS_FIELD,
            json!(["escalation", "urgent"]),
        );
        server.state().clear_requests();
        let restored = ctx
            .set_custom_field(
                "HAL-1",
                quay_mock::TAGS_FIELD,
                expected_change(&json!(["scanner", "escalation"]), &json!(["escalation", "urgent"])),
                &rec,
            )
            .await
            .unwrap();
        let put = server.state().requests().into_iter().find(|r| r.method == "PUT").expect("PUT");
        assert_eq!(
            request_body(&put),
            json!({ "update": { "customfield_10080": [
                { "add": "scanner" }, { "remove": "urgent" }
            ] } })
        );
        assert_eq!(custom_value(&restored, quay_mock::TAGS_FIELD), Some(json!(["escalation", "scanner"])));

        // A screen that only lists set uses fields.{} with the same expected
        // check instead of add/remove operations.
        server.state().override_field_operations(quay_mock::TAGS_FIELD, &["set"]);
        server.state().set_issue_custom_field(
            "HAL-1",
            quay_mock::TAGS_FIELD,
            json!(["scanner", "escalation"]),
        );
        server.state().clear_requests();
        let ticket = ctx
            .set_custom_field("HAL-1", quay_mock::TAGS_FIELD, change(&json!(["alpha"])), &rec)
            .await
            .unwrap();
        let put = server.state().requests().into_iter().find(|r| r.method == "PUT").expect("PUT");
        assert_eq!(request_body(&put), json!({ "fields": { "customfield_10080": ["alpha"] } }));
        assert_eq!(custom_value(&ticket, quay_mock::TAGS_FIELD), Some(json!(["alpha"])));

        server.state().set_issue_custom_field("HAL-1", quay_mock::TAGS_FIELD, json!(["other"]));
        server.state().clear_requests();
        let error = ctx
            .set_custom_field(
                "HAL-1",
                quay_mock::TAGS_FIELD,
                expected_change(&json!(["scanner", "escalation"]), &json!(["alpha"])),
                &rec,
            )
            .await
            .unwrap_err();
        assert!(matches!(error, CommandError::Invalid(ref message) if message.contains("changed in Jira")));
        assert!(!server.state().requests().iter().any(|r| r.method == "PUT"));

        server.state().set_issue_custom_field("HAL-1", quay_mock::TAGS_FIELD, json!(["alpha"]));
        server.state().clear_requests();
        ctx.set_custom_field(
            "HAL-1",
            quay_mock::TAGS_FIELD,
            expected_change(&json!(["scanner", "escalation"]), &json!(["alpha"])),
            &rec,
        )
        .await
        .unwrap();
        let put = server.state().requests().into_iter().find(|r| r.method == "PUT").expect("PUT");
        assert_eq!(
            request_body(&put),
            json!({ "fields": { "customfield_10080": ["scanner", "escalation"] } })
        );
        server.stop().await;
    }

    #[tokio::test]
    async fn people_writes_validate_editmeta_allowed_values_when_present() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        server.state().set_field_allowed_values("customfield_10051", &[("priya-0002", "Priya Nair")]);
        server.state().set_field_allowed_values(quay_mock::REVIEWERS_FIELD, &[("aisha-0005", "Aisha Khan")]);
        server.state().clear_requests();
        let error = ctx
            .set_custom_field(
                "HAL-1",
                "customfield_10051",
                change(&json!({ "accountId": "aisha-0005" })),
                &rec,
            )
            .await
            .unwrap_err();
        assert!(
            matches!(error, CommandError::Invalid(ref message) if message.contains("isn't available for Reviewer")),
            "{error:?}"
        );
        assert!(!server.state().requests().iter().any(|r| r.method == "PUT"));
        ctx.set_custom_field(
            "HAL-1",
            "customfield_10051",
            change(&json!({ "accountId": "priya-0002" })),
            &rec,
        )
        .await
        .unwrap();

        server.state().clear_requests();
        let error = ctx
            .set_custom_field("HAL-1", quay_mock::REVIEWERS_FIELD, people_change(&["john-0003"], &[]), &rec)
            .await
            .unwrap_err();
        assert!(
            matches!(error, CommandError::Invalid(ref message) if message.contains("isn't available for Reviewers")),
            "{error:?}"
        );
        assert!(!server.state().requests().iter().any(|r| r.method == "PUT"));
        let added = ctx
            .set_custom_field("HAL-1", quay_mock::REVIEWERS_FIELD, people_change(&["aisha-0005"], &[]), &rec)
            .await
            .unwrap();
        let people = custom_value(&added, quay_mock::REVIEWERS_FIELD).unwrap();
        assert!(people.as_array().unwrap().iter().any(|person| person["accountId"] == "aisha-0005"));
        server.stop().await;
    }

    #[tokio::test]
    async fn refresh_exposes_field_name_and_marks_oversized_values_with_their_kind() {
        let Harness { server, ctx, rec } = setup().await;
        server.state().set_issue_custom_field(
            "HAL-1",
            "customfield_10070",
            json!("x".repeat(MAX_CUSTOM_FIELD_BYTES + 1)),
        );
        let ticket = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        let row = ticket.custom_fields.iter().find(|value| value.field_id == "customfield_10070").unwrap();
        assert_eq!(row.name, "Booking reference");
        assert_eq!(row.kind, CustomFieldKind::Text);
        assert!(row.too_large);
        assert_eq!(row.value_json, "null");
        let cached = ctx.load("HAL-1").await.unwrap().unwrap();
        let row = cached.custom_fields.iter().find(|value| value.field_id == "customfield_10070").unwrap();
        assert_eq!(row.name, "Booking reference");
        assert_eq!(row.kind, CustomFieldKind::Text);
        assert!(row.too_large);
        server.stop().await;
    }

    #[tokio::test]
    async fn cache_failure_after_accepted_put_is_best_effort_and_refresh_continues() {
        let Harness { server, ctx, rec } = setup().await;
        ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        server.state().clear_requests();
        ctx.store.fail_custom_field_cache_for_test().unwrap();
        let result =
            ctx.set_custom_field("HAL-1", "customfield_10070", change(&json!("BK-9000")), &rec).await;
        assert!(result.is_ok(), "{result:?}");
        let requests = server.state().requests();
        let put_index = requests
            .iter()
            .position(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1")
            .expect("PUT was sent");
        assert!(
            requests.iter().skip(put_index + 1).any(|r| r.method == "GET" && r.path.ends_with("/editmeta")),
            "refresh continued after the cache write failed: {requests:?}"
        );
        assert_eq!(server.state().issue("HAL-1").unwrap()["fields"]["customfield_10070"], "BK-9000");
        server.stop().await;
    }

    #[tokio::test]
    async fn merge_cached_people_creates_a_row_when_absent_so_failed_refresh_keeps_the_added_person() {
        let Harness { server, ctx, rec } = setup().await;
        let ticket = ctx.refresh("HAL-1", &rec).await.unwrap().unwrap();
        ctx.store.save_custom_field(&ticket.issue.id, None, quay_mock::REVIEWERS_FIELD).unwrap();
        server.state().clear_requests();
        server.state().fail_next_on("GET", "/rest/api/3/issue/10001/comment", Failure::ServerError, 4);
        let updated = ctx
            .set_custom_field("HAL-1", quay_mock::REVIEWERS_FIELD, people_change(&["aisha-0005"], &[]), &rec)
            .await
            .unwrap();
        let row = updated
            .custom_fields
            .iter()
            .find(|value| value.field_id == quay_mock::REVIEWERS_FIELD)
            .expect("merged row is created when the cache row was absent");
        assert_eq!(row.name, "Reviewers");
        assert_eq!(row.kind, CustomFieldKind::MultiUser);
        let value: Value = serde_json::from_str(&row.value_json).unwrap();
        let ids: Vec<&str> =
            value.as_array().unwrap().iter().filter_map(|person| person["accountId"].as_str()).collect();
        assert_eq!(ids, ["aisha-0005"]);
        server.stop().await;
    }

    #[test]
    fn custom_values_compare_normalised_forms_for_undo() {
        let select = EditableField {
            key: "customfield_10072".into(),
            name: "Impact".into(),
            schema_type: "option".into(),
            schema_items: None,
            schema_custom: None,
            operations: vec!["set".into()],
            allowed_values: vec![
                NamedChoice { id: "102".into(), name: "Medium".into() },
                NamedChoice { id: "103".into(), name: "High".into() },
            ],
            schema_multi: false,
        };
        assert!(custom_values_equal(
            CustomFieldKind::Select,
            &select,
            &json!({ "id": "103", "value": "High" }),
            &json!({ "id": "103" })
        ));
        assert!(custom_values_equal(
            CustomFieldKind::Select,
            &select,
            &json!({ "id": "103", "value": "High" }),
            &json!({ "value": "high" })
        ));
        assert!(!custom_values_equal(
            CustomFieldKind::Select,
            &select,
            &json!({ "id": "102", "value": "Medium" }),
            &json!({ "id": "103" })
        ));

        let multi = EditableField { schema_type: "array".into(), ..select.clone() };
        assert!(custom_values_equal(
            CustomFieldKind::MultiSelect,
            &multi,
            &json!([{ "id": "201", "value": "Safety" }, { "id": "202", "value": "Site" }]),
            &json!([{ "id": "202" }, { "id": "201" }])
        ));
        assert!(!custom_values_equal(
            CustomFieldKind::MultiSelect,
            &multi,
            &json!([{ "id": "201" }]),
            &json!([{ "id": "201" }, { "id": "202" }])
        ));
        assert!(custom_values_equal(CustomFieldKind::MultiSelect, &multi, &Value::Null, &json!([])));

        assert!(custom_values_equal(
            CustomFieldKind::Labels,
            &select,
            &json!(["beta", "alpha"]),
            &json!(["alpha", "beta"])
        ));
        assert!(!custom_values_equal(
            CustomFieldKind::Labels,
            &select,
            &json!(["alpha"]),
            &json!(["alpha", "beta"])
        ));

        assert!(custom_values_equal(
            CustomFieldKind::User,
            &select,
            &json!({ "accountId": "aisha-0005", "displayName": "Aisha" }),
            &json!({ "accountId": "aisha-0005" })
        ));
        assert!(!custom_values_equal(
            CustomFieldKind::User,
            &select,
            &json!({ "accountId": "priya-0002" }),
            &json!({ "accountId": "aisha-0005" })
        ));

        assert!(custom_values_equal(CustomFieldKind::Number, &select, &json!(1e2), &json!(100.0)));
        assert!(!custom_values_equal(CustomFieldKind::Number, &select, &json!(100), &json!(100.5)));
        assert!(custom_values_equal(
            CustomFieldKind::DateTime,
            &select,
            &json!("2027-03-04T10:15:00.000+0000"),
            &json!("2027-03-04T11:15:00.000+0100")
        ));
        assert!(!custom_values_equal(
            CustomFieldKind::DateTime,
            &select,
            &json!("2027-03-04T10:15:00.000+0000"),
            &json!("2027-03-04T10:15:00.000+0100")
        ));
        assert!(custom_values_equal(
            CustomFieldKind::Date,
            &select,
            &json!("2027-03-04"),
            &json!("2027-03-04")
        ));
    }

    #[test]
    fn archived_select_undo_validates_against_the_prewrite_value() {
        let field = EditableField {
            key: "customfield_10072".into(),
            name: "Impact".into(),
            schema_type: "option".into(),
            schema_items: None,
            schema_custom: None,
            operations: vec!["set".into()],
            allowed_values: vec![NamedChoice { id: "103".into(), name: "High".into() }],
            schema_multi: false,
        };
        // Undo may restore an archived option that is no longer in allowedValues.
        let restored = validate_custom_field_value(
            CustomFieldKind::Select,
            &field,
            json!({ "id": "200", "value": "Legacy" }),
            Some(&json!({ "id": "103", "value": "High" })),
            true,
        )
        .unwrap();
        assert_eq!(restored, json!({ "id": "200" }));
        // A normal edit can't pick an archived option that isn't current.
        let refused = validate_custom_field_value(
            CustomFieldKind::Select,
            &field,
            json!({ "id": "200", "value": "Legacy" }),
            Some(&json!({ "id": "103", "value": "High" })),
            false,
        )
        .unwrap_err();
        assert!(matches!(refused, CommandError::Invalid(_)));
        // An archived current option is still accepted when carried on a save.
        let unselected = validate_custom_field_value(
            CustomFieldKind::MultiSelect,
            &field,
            json!([{ "id": "200" }, { "id": "103" }]),
            Some(&json!([{ "id": "200", "value": "Legacy" }])),
            false,
        )
        .unwrap();
        assert_eq!(unselected, json!([{ "id": "200" }, { "id": "103" }]));
    }

    #[test]
    fn oversized_custom_field_values_are_dropped_to_too_large() {
        let big = Value::String("x".repeat(MAX_CUSTOM_FIELD_BYTES + 1));
        let row =
            custom_field_cache_row("customfield_1", "Booking reference", CustomFieldKind::Text, &big, 10);
        assert_eq!(row.kind, "text");
        assert!(row.too_large);
        assert_eq!(row.name, "Booking reference");
        assert_eq!(row.value_json, "null");
        let small = Value::String("ok".into());
        let row =
            custom_field_cache_row("customfield_1", "Booking reference", CustomFieldKind::Text, &small, 10);
        assert_eq!(row.kind, "text");
        assert!(!row.too_large);
        assert_eq!(row.value_json, "\"ok\"");
    }

    #[test]
    fn choice_list_validation_accepts_current_archived_ids_and_uses_clear_copy() {
        let field = EditableField {
            key: "components".into(),
            name: "Components".into(),
            schema_type: "array".into(),
            schema_items: Some("component".into()),
            schema_custom: None,
            operations: vec!["set".into()],
            allowed_values: vec![NamedChoice { id: "10101".into(), name: "Scanner Hardware".into() }],
            schema_multi: false,
        };
        let err =
            TicketClient::set_choice_list_body("components", vec![" ".into()], &field, "Components", &[])
                .unwrap_err();
        match err {
            CommandError::Invalid(message) => assert_eq!(message, "Choose a value first."),
            other => panic!("expected an invalid error, got {other:?}"),
        }
        let body = TicketClient::set_choice_list_body(
            "components",
            vec!["archived-1".into(), "10101".into()],
            &field,
            "Components",
            &["archived-1".into()],
        )
        .unwrap();
        assert_eq!(body, json!({ "fields": { "components": [{ "id": "archived-1" }, { "id": "10101" }] } }));
    }

    #[test]
    fn external_url_check_accepts_only_http_and_https() {
        assert_eq!(
            check_external_url("https://127.0.0.1/browse/HAL-1").unwrap(),
            "https://127.0.0.1/browse/HAL-1"
        );
        assert_eq!(
            check_external_url("  http://localhost:4818/x?a=1  ").unwrap(),
            "http://localhost:4818/x?a=1"
        );
        for bad in [
            "",
            "not a url",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "ftp://127.0.0.1/file",
            "mailto:alex@localhost",
            "data:text/plain,hello",
        ] {
            assert!(matches!(check_external_url(bad), Err(CommandError::Invalid(_))), "accepted {bad}");
        }
    }

    #[test]
    fn ticket_url_joins_site_and_key_once() {
        assert_eq!(ticket_url("http://127.0.0.1:4818/", "HAL-1"), "http://127.0.0.1:4818/browse/HAL-1");
        assert_eq!(ticket_url("http://127.0.0.1:4818", "HAL-1"), "http://127.0.0.1:4818/browse/HAL-1");
    }
}
