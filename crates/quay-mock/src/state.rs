//! Shared mock state: `MockState` is the cheap clone handle exposed to tests,
//! `Inner` holds all data behind a `std::sync::Mutex`.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex};

use serde_json::{Map, Value, json};

use crate::adf;
use crate::jql::Query;
use crate::model::{
    Attachment, ChangeItem, ChangelogEntry, Comment, Issue, IssueTypeDef, ME_ID, PriorityDef, Project,
    RequestTypeDef, ResolutionDef, StatusDef, User, Worklog, status_category_json,
};
use crate::time::{date_time_to_millis, friendly_timestamp, jira_timestamp, tempo_datetime};

/// A rejected `PUT /rest/api/3/issue/{key}`: either a general Jira error
/// message or field-keyed screen errors.
#[derive(Debug)]
pub(crate) enum UpdateError {
    Message(String),
    Fields(BTreeMap<String, String>),
}

impl From<String> for UpdateError {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

impl From<&str> for UpdateError {
    fn from(message: &str) -> Self {
        Self::Message(message.to_owned())
    }
}

/// A failure injected with [`MockState::fail_next`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
    /// HTTP 429 with `Retry-After: retry_after_secs`.
    RateLimited { retry_after_secs: u64 },
    /// HTTP 401 with the route family's unauthorised body.
    Unauthorized,
    /// HTTP 400 with a generic field edit error (not naming a field).
    BadRequest,
    /// HTTP 500 internal server error.
    ServerError,
}

/// One request seen by the mock, recorded for assertions in tests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedRequest {
    pub method: String,
    pub path: String,
    pub query: String,
    pub body: String,
    /// Request headers, names in lower case.
    pub headers: BTreeMap<String, String>,
}

/// Handle to the mock's state. Cheap to clone; all clones share one state.
#[derive(Debug, Clone)]
pub struct MockState {
    pub(crate) inner: Arc<Mutex<Inner>>,
}

/// Where the Service Management request type lives on this mock site.
pub const REQUEST_TYPE_FIELD: &str = "customfield_10101";
/// A software field occupying the id other tools assume is the request type.
pub const EPIC_COLOUR_FIELD: &str = "customfield_10010";
/// Multi-user custom field: Approvers, editable on HAL and BRT.
pub const APPROVERS_FIELD: &str = "customfield_10050";
/// Single-user custom field: Reviewer, editable on BRT.
pub const REVIEWER_FIELD: &str = "customfield_10051";
/// Service Management Organizations field on issues (schema
/// `com.atlassian.servicedesk:sd-customer-organizations`; the field id
/// differs per site, so clients discover it through `GET /rest/api/3/field`).
pub const ORGANIZATIONS_FIELD: &str = "customfield_10060";
/// Service Management Request participants field on issues (schema
/// `com.atlassian.servicedesk:sd-request-participants`, array of user
/// objects with `accountId` and `displayName`; the field id differs per
/// site, so clients discover it through `GET /rest/api/3/field`).
/// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-fields/#api-rest-api-3-field-get>
pub const REQUEST_PARTICIPANTS_FIELD: &str = "customfield_10061";
/// A second Approvers-schema field used by the duplicate-schema test. It only
/// appears when enabled on the mock state.
pub const SECOND_APPROVERS_FIELD: &str = "customfield_10062";
/// The Approvers multi-user picker on the site variant without an
/// `sd-approvers` field (schema
/// `com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker`).
pub const PICKER_APPROVERS_FIELD: &str = "customfield_11300";
/// Jira Service Management's approval record on the picker site variant
/// (schema `com.atlassian.servicedesk.approvals-plugin:sd-approvals`). This
/// is a different field from Approvers and must be left alone.
pub const APPROVALS_FIELD: &str = "customfield_10900";
/// Group picker "Approver groups" on the picker site variant (schema
/// `com.atlassian.jira.plugin.system.customfieldtypes:multigrouppicker`).
pub const APPROVER_GROUPS_FIELD: &str = "customfield_11808";
/// Request participants field id on the picker site variant. The service
/// desk plugin's participants field had a different id on that site.
pub const PICKER_REQUEST_PARTICIPANTS_FIELD: &str = "customfield_10500";

/// Generic custom fields on the mock site, using Jira's standard custom field
/// schemas (shapes from a real site's `GET /rest/api/3/field`, values are
/// fictional).
pub const BOOKING_REFERENCE_FIELD: &str = "customfield_10070";
pub const OPPORTUNITY_VALUE_FIELD: &str = "customfield_10071";
pub const IMPACT_FIELD: &str = "customfield_10072";
pub const AUTHORIZED_FIELD: &str = "customfield_10073";
pub const AFFECTED_URL_FIELD: &str = "customfield_10074";
pub const PLANNED_START_FIELD: &str = "customfield_10075";
pub const PRODUCT_CATEGORY_FIELD: &str = "customfield_10076";
pub const SLA_FIELD: &str = "customfield_10077";
pub const TARGET_DATE_FIELD: &str = "customfield_10078";
pub const REVIEWERS_FIELD: &str = "customfield_10079";
pub const TAGS_FIELD: &str = "customfield_10080";
pub const TEMPO_ACCOUNT_FIELD: &str = "io.tempo.jira__account";

pub(crate) const IMPACT_OPTIONS: &[(&str, &str)] = &[("101", "Low"), ("102", "Medium"), ("103", "High")];
/// `200 / Legacy` is archived: it is accepted for values already using it
/// but is not offered in editmeta `allowedValues`.
pub(crate) const AUTHORIZED_OPTIONS: &[(&str, &str)] =
    &[("200", "Legacy"), ("201", "Safety"), ("202", "Site"), ("203", "Environmental")];

#[derive(Debug, Clone, Copy)]
pub(crate) enum GenericFieldKind {
    Text,
    Number,
    Url,
    Date,
    DateTime,
    Select(&'static [(&'static str, &'static str)]),
    MultiSelect(&'static [(&'static str, &'static str)]),
    Labels,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct GenericFieldDef {
    pub id: &'static str,
    pub name: &'static str,
    pub kind: GenericFieldKind,
}

/// Custom fields editable on HAL and BRT edit screens.
pub(crate) const GENERIC_EDITABLE_FIELDS: &[GenericFieldDef] = &[
    GenericFieldDef { id: BOOKING_REFERENCE_FIELD, name: "Booking reference", kind: GenericFieldKind::Text },
    GenericFieldDef {
        id: OPPORTUNITY_VALUE_FIELD,
        name: "Opportunity value",
        kind: GenericFieldKind::Number,
    },
    GenericFieldDef { id: IMPACT_FIELD, name: "Impact", kind: GenericFieldKind::Select(IMPACT_OPTIONS) },
    GenericFieldDef {
        id: AUTHORIZED_FIELD,
        name: "Authorized",
        kind: GenericFieldKind::MultiSelect(AUTHORIZED_OPTIONS),
    },
    GenericFieldDef { id: AFFECTED_URL_FIELD, name: "Affected URL", kind: GenericFieldKind::Url },
    GenericFieldDef { id: PLANNED_START_FIELD, name: "Planned start", kind: GenericFieldKind::DateTime },
    GenericFieldDef { id: TARGET_DATE_FIELD, name: "Target date", kind: GenericFieldKind::Date },
    GenericFieldDef { id: TAGS_FIELD, name: "Tags", kind: GenericFieldKind::Labels },
];

pub(crate) fn generic_field_def(id: &str) -> Option<&'static GenericFieldDef> {
    GENERIC_EDITABLE_FIELDS.iter().find(|field| field.id == id)
}

/// Definitions appended to `GET /rest/api/3/field` for the mock's generic
/// custom fields, including the read-only and hidden ones.
pub(crate) fn generic_field_definitions() -> Vec<Value> {
    vec![
        json!({
            "id": BOOKING_REFERENCE_FIELD,
            "key": BOOKING_REFERENCE_FIELD,
            "name": "Booking reference",
            "untranslatedName": "Booking reference",
            "custom": true,
            "orderable": true,
            "navigable": true,
            "searchable": true,
            "clauseNames": ["Booking reference", "cf[10070]"],
            "schema": {
                "type": "string",
                "custom": "com.atlassian.jira.plugin.system.customfieldtypes:textfield",
                "customId": 10070
            }
        }),
        json!({
            "id": OPPORTUNITY_VALUE_FIELD,
            "key": OPPORTUNITY_VALUE_FIELD,
            "name": "Opportunity value",
            "untranslatedName": "Opportunity value",
            "custom": true,
            "orderable": true,
            "navigable": true,
            "searchable": true,
            "clauseNames": ["Opportunity value", "cf[10071]"],
            "schema": {
                "type": "number",
                "custom": "com.atlassian.jira.plugin.system.customfieldtypes:float",
                "customId": 10071
            }
        }),
        json!({
            "id": IMPACT_FIELD,
            "key": IMPACT_FIELD,
            "name": "Impact",
            "untranslatedName": "Impact",
            "custom": true,
            "orderable": true,
            "navigable": true,
            "searchable": true,
            "clauseNames": ["Impact", "cf[10072]"],
            "schema": {
                "type": "option",
                "custom": "com.atlassian.jira.plugin.system.customfieldtypes:select",
                "customId": 10072
            }
        }),
        json!({
            "id": AUTHORIZED_FIELD,
            "key": AUTHORIZED_FIELD,
            "name": "Authorized",
            "untranslatedName": "Authorized",
            "custom": true,
            "orderable": true,
            "navigable": true,
            "searchable": true,
            "clauseNames": ["Authorized", "cf[10073]"],
            "schema": {
                "type": "array",
                "items": "option",
                "custom": "com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes",
                "customId": 10073
            }
        }),
        json!({
            "id": AFFECTED_URL_FIELD,
            "key": AFFECTED_URL_FIELD,
            "name": "Affected URL",
            "untranslatedName": "Affected URL",
            "custom": true,
            "orderable": true,
            "navigable": true,
            "searchable": true,
            "clauseNames": ["Affected URL", "cf[10074]"],
            "schema": {
                "type": "string",
                "custom": "com.atlassian.jira.plugin.system.customfieldtypes:url",
                "customId": 10074
            }
        }),
        json!({
            "id": PLANNED_START_FIELD,
            "key": PLANNED_START_FIELD,
            "name": "Planned start",
            "untranslatedName": "Planned start",
            "custom": true,
            "orderable": true,
            "navigable": true,
            "searchable": true,
            "clauseNames": ["Planned start", "cf[10075]"],
            "schema": {
                "type": "datetime",
                "custom": "com.atlassian.jira.plugin.system.customfieldtypes:datetime",
                "customId": 10075
            }
        }),
        json!({
            "id": TARGET_DATE_FIELD,
            "key": TARGET_DATE_FIELD,
            "name": "Target date",
            "untranslatedName": "Target date",
            "custom": true,
            "orderable": true,
            "navigable": true,
            "searchable": true,
            "clauseNames": ["Target date", "cf[10078]"],
            "schema": {
                "type": "date",
                "custom": "com.atlassian.jira.plugin.system.customfieldtypes:datepicker",
                "customId": 10078
            }
        }),
        json!({
            "id": PRODUCT_CATEGORY_FIELD,
            "key": PRODUCT_CATEGORY_FIELD,
            "name": "Product categorization",
            "untranslatedName": "Product categorization",
            "custom": true,
            "orderable": true,
            "navigable": true,
            "searchable": true,
            "clauseNames": ["Product categorization", "cf[10076]"],
            "schema": {
                "type": "option-with-child",
                "custom": "com.atlassian.jira.plugin.system.customfieldtypes:cascadingselect",
                "customId": 10076
            }
        }),
        json!({
            "id": SLA_FIELD,
            "key": SLA_FIELD,
            "name": "Time to resolution",
            "untranslatedName": "Time to resolution",
            "custom": true,
            "orderable": true,
            "navigable": true,
            "searchable": true,
            "clauseNames": ["Time to resolution", "cf[10077]"],
            "schema": {
                "type": "sd-servicelevelagreement",
                "custom": "com.atlassian.servicedesk:sd-sla-field",
                "customId": 10077
            }
        }),
        json!({
            "id": TAGS_FIELD,
            "key": TAGS_FIELD,
            "name": "Tags",
            "untranslatedName": "Tags",
            "custom": true,
            "orderable": true,
            "navigable": true,
            "searchable": true,
            "clauseNames": ["Tags", "cf[10080]"],
            "schema": {
                "type": "array",
                "items": "string",
                "custom": "com.atlassian.jira.plugin.system.customfieldtypes:labels",
                "customId": 10080
            }
        }),
        json!({
            "id": REVIEWERS_FIELD,
            "key": REVIEWERS_FIELD,
            "name": "Reviewers",
            "untranslatedName": "Reviewers",
            "custom": true,
            "orderable": true,
            "navigable": true,
            "searchable": true,
            "clauseNames": ["Reviewers", "cf[10079]"],
            "schema": {
                "type": "user",
                "custom": "com.atlassian.jira.plugin.system.customfieldtypes:people",
                "customId": 10079,
                "configuration": { "isMulti": true }
            }
        }),
        json!({
            "id": TEMPO_ACCOUNT_FIELD,
            "key": TEMPO_ACCOUNT_FIELD,
            "name": "Account",
            "untranslatedName": "Account",
            "custom": true,
            "orderable": true,
            "navigable": true,
            "searchable": true,
            "clauseNames": ["Account", "cf[10600]"],
            "schema": {
                "type": "option2",
                "custom": "com.atlassian.plugins.atlassian-connect-plugin:io.tempo.jira__account",
                "customId": 10600
            }
        }),
    ]
}

/// Field error for one custom field, as Jira reports bad field values.
fn custom_field_error(field: &str, message: String) -> UpdateError {
    UpdateError::Fields(BTreeMap::from([(field.to_owned(), message)]))
}

fn resolve_option(
    options: &[(&'static str, &'static str)],
    raw: &Value,
    field: &str,
) -> Result<(&'static str, &'static str), String> {
    let Some(object) = raw.as_object() else {
        return Err(format!("{field} must be an option object with an id or value."));
    };
    let id = object.get("id").and_then(Value::as_str);
    let value = object.get("value").and_then(Value::as_str);
    if id.is_none() && value.is_none() {
        return Err(format!("{field} needs an option id or value."));
    }
    let found = options
        .iter()
        .find(|(option_id, option_value)| {
            let id_matches = id.is_none_or(|id| id == *option_id);
            let value_matches = value.is_none_or(|value| value.eq_ignore_ascii_case(option_value));
            id_matches && value_matches
        })
        .copied();
    found.ok_or_else(|| format!("{field} does not accept that value."))
}

/// Validates and normalises one generic custom field value as Jira would:
/// text/url strings, numbers, strict dates, ISO date-times with offsets,
/// select objects (`{"id"}` or `{"value"}`), multi-select arrays of option
/// objects, and null to clear.
fn validate_generic_field(def: &GenericFieldDef, raw: &Value) -> Result<Value, String> {
    let name = def.name;
    match def.kind {
        GenericFieldKind::Text => match raw {
            Value::Null => Ok(Value::Null),
            Value::String(value) => Ok(Value::String(value.clone())),
            _ => Err(format!("{name} must be text or null.")),
        },
        GenericFieldKind::Number => match raw {
            Value::Null => Ok(Value::Null),
            Value::Number(number) => Ok(Value::Number(number.clone())),
            _ => Err(format!("{name} must be a number or null.")),
        },
        GenericFieldKind::Url => match raw {
            Value::Null => Ok(Value::Null),
            Value::String(value) => {
                let trimmed = value.trim();
                let parsed = url::Url::parse(trimmed).ok();
                if trimmed.chars().any(char::is_whitespace)
                    || !parsed.is_some_and(|url| {
                        matches!(url.scheme(), "http" | "https") && url.host_str().is_some()
                    })
                {
                    return Err(format!("{name} must be an http or https URL."));
                }
                Ok(Value::String(trimmed.to_owned()))
            }
            _ => Err(format!("{name} must be a URL string or null.")),
        },
        GenericFieldKind::Date => match raw {
            Value::Null => Ok(Value::Null),
            Value::String(value) => {
                let trimmed = value.trim();
                if crate::time::parse_date(trimmed).is_none() {
                    return Err(format!("{name} must be a valid date (YYYY-MM-DD)."));
                }
                Ok(Value::String(trimmed.to_owned()))
            }
            _ => Err(format!("{name} must be a date string or null.")),
        },
        GenericFieldKind::DateTime => match raw {
            Value::Null => Ok(Value::Null),
            Value::String(value) => {
                let trimmed = value.trim();
                if crate::time::parse_iso_datetime(trimmed).is_none() {
                    return Err(format!("{name} must be an ISO date and time with an offset."));
                }
                Ok(Value::String(trimmed.to_owned()))
            }
            _ => Err(format!("{name} must be a date-time string or null.")),
        },
        GenericFieldKind::Select(options) => match raw {
            Value::Null => Ok(Value::Null),
            Value::Object(object) => {
                if !object.keys().all(|key| key == "id" || key == "value" || key == "self" || key == "name") {
                    return Err(format!("{name} accepts an option id or value."));
                }
                let (id, value) = resolve_option(options, raw, name)?;
                Ok(json!({ "id": id, "value": value }))
            }
            _ => Err(format!("{name} must be an option object or null.")),
        },
        GenericFieldKind::MultiSelect(options) => match raw {
            Value::Null => Ok(Value::Null),
            Value::Array(items) => {
                let mut out: Vec<Value> = Vec::with_capacity(items.len());
                let mut seen: Vec<&str> = Vec::new();
                for item in items {
                    let (id, value) = resolve_option(options, item, name)?;
                    if !seen.contains(&id) {
                        seen.push(id);
                        out.push(json!({ "id": id, "value": value }));
                    }
                }
                Ok(Value::Array(out))
            }
            _ => Err(format!("{name} must be a list of option objects or null.")),
        },
        GenericFieldKind::Labels => match raw {
            Value::Null => Ok(Value::Null),
            Value::Array(items) => {
                let mut labels: Vec<String> = Vec::new();
                for item in items {
                    let Some(label) = item.as_str() else {
                        return Err(format!("{name} must be a list of labels."));
                    };
                    let label = label.trim();
                    if label.is_empty() || label.chars().any(char::is_whitespace) {
                        return Err("Labels can't be empty or contain spaces.".into());
                    }
                    if !labels.iter().any(|existing| existing.eq_ignore_ascii_case(label)) {
                        labels.push(label.to_owned());
                    }
                }
                if labels.is_empty() {
                    Ok(Value::Null)
                } else {
                    Ok(Value::Array(labels.into_iter().map(Value::String).collect()))
                }
            }
            _ => Err(format!("{name} must be a list of labels or null.")),
        },
    }
}

/// Applies `update` operations (`set`, and `add`/`remove` where Jira supports
/// them for multi-select and labels) to one generic custom field.
fn apply_generic_update(def: &GenericFieldDef, current: &Value, ops: &[Value]) -> Result<Value, String> {
    let name = def.name;
    let mut value = current.clone();
    for op in ops {
        let Some(object) = op.as_object() else {
            return Err(format!("{name} update operation is not valid."));
        };
        if object.len() != 1 {
            return Err(format!("{name} update operation is not valid."));
        }
        let Some((verb, raw)) = object.iter().next() else {
            return Err(format!("{name} update operation is not valid."));
        };
        match verb.as_str() {
            "set" => value = validate_generic_field(def, raw)?,
            "add" | "remove" => match def.kind {
                GenericFieldKind::MultiSelect(options) => {
                    let mut selected: Vec<(&'static str, &'static str)> = value
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|item| {
                            item.get("id")
                                .and_then(Value::as_str)
                                .and_then(|id| options.iter().find(|(option_id, _)| *option_id == id))
                                .copied()
                        })
                        .collect();
                    let items: Vec<&Value> = match raw {
                        Value::Null => Vec::new(),
                        Value::Array(items) => items.iter().collect(),
                        Value::Object(_) => vec![raw],
                        _ => return Err(format!("{name} must be an option object or list.")),
                    };
                    for item in items {
                        let resolved = resolve_option(options, item, name)?;
                        if verb == "add" {
                            if !selected.iter().any(|(id, _)| *id == resolved.0) {
                                selected.push(resolved);
                            }
                        } else {
                            selected.retain(|(id, _)| *id != resolved.0);
                        }
                    }
                    value = Value::Array(
                        selected.iter().map(|(id, label)| json!({ "id": id, "value": label })).collect(),
                    );
                }
                GenericFieldKind::Labels => {
                    let mut labels: Vec<String> = value
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect();
                    let incoming: Vec<String> = match raw {
                        Value::String(label) => vec![label.clone()],
                        Value::Array(items) => items
                            .iter()
                            .map(|item| {
                                item.as_str()
                                    .map(str::to_owned)
                                    .ok_or_else(|| format!("{name} must be a list of labels."))
                            })
                            .collect::<Result<_, _>>()?,
                        _ => return Err(format!("{name} needs a label or a list of labels.")),
                    };
                    for label in incoming {
                        let label = label.trim();
                        if label.is_empty() || label.chars().any(char::is_whitespace) {
                            return Err("Labels can't be empty or contain spaces.".into());
                        }
                        if verb == "add" {
                            if !labels.iter().any(|existing| existing.eq_ignore_ascii_case(label)) {
                                labels.push(label.to_owned());
                            }
                        } else {
                            labels.retain(|existing| !existing.eq_ignore_ascii_case(label));
                        }
                    }
                    value = if labels.is_empty() {
                        Value::Array(Vec::new())
                    } else {
                        Value::Array(labels.into_iter().map(Value::String).collect())
                    };
                }
                _ => return Err(format!("{name} doesn't support {verb}.")),
            },
            _ => return Err(format!("Unsupported update operation for {name}.")),
        }
    }
    Ok(value)
}

fn generic_display_value(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Object(object) => {
            object.get("value").or_else(|| object.get("name")).and_then(Value::as_str).map(str::to_owned)
        }
        Value::Array(items) => {
            let names: Vec<String> = items.iter().filter_map(generic_display_value).collect();
            (!names.is_empty()).then(|| names.join(", "))
        }
        _ => None,
    }
}

/// Allowed option values for select/multi-select fields, both id and value.
pub(crate) fn select_options(field: &GenericFieldDef) -> Vec<(&'static str, &'static str)> {
    match field.kind {
        GenericFieldKind::Select(options) | GenericFieldKind::MultiSelect(options) => options.to_vec(),
        _ => Vec::new(),
    }
}

/// Components available per project, as `(id, name)` pairs.
pub(crate) fn project_components(project_key: &str) -> Vec<(String, String)> {
    let items: &[(&str, &str)] = match project_key {
        "HAL" => &[("10101", "Scanner Hardware"), ("10102", "Dispatch App"), ("10103", "Integrations")],
        "BRT" => &[("10201", "Invoicing"), ("10202", "Catalogue")],
        "OKA" => &[("10301", "Website")],
        "MFC" => &[("10401", "Accounts")],
        "INT" => &[("10501", "Security")],
        _ => &[],
    };
    items.iter().map(|(id, name)| ((*id).to_owned(), (*name).to_owned())).collect()
}

/// Fix versions available per project, as `(id, name)` pairs.
pub(crate) fn project_versions(project_key: &str) -> Vec<(String, String)> {
    let items: &[(&str, &str)] = match project_key {
        "HAL" => &[("20101", "2026.12"), ("20102", "2027.01")],
        "BRT" => &[("20201", "Winter 2026")],
        "OKA" => &[("20301", "Spring 2027")],
        "MFC" => &[("20401", "2027.02")],
        "INT" => &[("20501", "Q1 2027")],
        _ => &[],
    };
    items.iter().map(|(id, name)| ((*id).to_owned(), (*name).to_owned())).collect()
}

#[derive(Debug, Clone)]
pub(crate) struct FailureSlot {
    pub method: Option<String>,
    pub path_contains: Option<String>,
    pub failure: Failure,
}

impl FailureSlot {
    pub(crate) fn matches(&self, method: &str, path: &str) -> bool {
        self.method.as_deref().is_none_or(|m| m.eq_ignore_ascii_case(method))
            && self.path_contains.as_deref().is_none_or(|p| path.contains(p))
    }
}

impl MockState {
    pub(crate) fn new(inner: Inner) -> Self {
        Self { inner: Arc::new(Mutex::new(inner)) }
    }

    /// Runs `f` with the state locked. The lock is never held across `.await`.
    pub(crate) fn with<R>(&self, f: impl FnOnce(&mut Inner) -> R) -> R {
        let mut guard = self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        f(&mut guard)
    }

    /// Returns the current JSON for an issue, as `GET /rest/api/3/issue/{key}` would.
    pub fn issue(&self, key: &str) -> Option<Value> {
        self.with(|inner| {
            let inner = &*inner;
            let issue = inner.issues.get(&key.to_ascii_uppercase())?;
            Some(inner.issue_json(issue, None, false))
        })
    }

    /// Number of comments on an issue (0 when the issue is unknown).
    pub fn comment_count(&self, key: &str) -> usize {
        self.with(|inner| inner.comments.get(&key.to_ascii_uppercase()).map_or(0, Vec::len))
    }

    /// All Tempo worklogs as JSON, ordered by start date, start time and id.
    pub fn worklogs(&self) -> Vec<Value> {
        self.with(|inner| inner.worklogs_sorted().into_iter().map(|w| inner.worklog_json(w)).collect())
    }

    /// Adds a comment as `author_account_id` and bumps the issue's `updated`.
    pub fn add_comment(&self, key: &str, author_account_id: &str, text: &str, public: bool) {
        self.with(|inner| {
            let at = inner.now;
            let body = adf::doc_from_text(text);
            let _ = inner.add_comment_at(key, author_account_id, body, text.to_string(), public, at);
        });
    }

    /// Removes a comment from an issue, as if deleted in Jira. Returns whether
    /// a comment with that id was present.
    pub fn remove_comment(&self, key: &str, comment_id: &str) -> bool {
        self.with(|inner| {
            let Some(comments) = inner.comments.get_mut(&key.to_ascii_uppercase()) else {
                return false;
            };
            let before = comments.len();
            comments.retain(|comment| comment.id != comment_id);
            comments.len() != before
        })
    }

    /// Adds a Tempo worklog fixture for an issue key. Returns false when the
    /// issue is unknown or the date/time or duration is invalid.
    pub fn add_worklog(
        &self,
        issue_key: &str,
        author_account_id: &str,
        start_date: &str,
        start_time: &str,
        time_spent_seconds: u32,
        description: &str,
    ) -> bool {
        self.with(|inner| {
            if time_spent_seconds == 0 || !crate::time::is_valid_time(start_time) {
                return false;
            }
            let Some(issue_id) = inner.issue(issue_key).map(|issue| issue.numeric_id) else {
                return false;
            };
            let Some(start_millis) = date_time_to_millis(start_date, start_time) else {
                return false;
            };
            let id = inner.next_worklog_id;
            inner.next_worklog_id += 1;
            inner.worklogs.insert(
                id,
                Worklog {
                    id,
                    issue_id,
                    author_account_id: author_account_id.to_string(),
                    start_date: start_date.to_string(),
                    start_time: start_time.to_string(),
                    time_spent_seconds: u64::from(time_spent_seconds),
                    description: description.to_string(),
                    created_at: start_millis,
                    updated_at: start_millis,
                },
            );
            true
        })
    }

    /// Sets an issue's status by name and bumps its `updated`.
    pub fn set_status(&self, key: &str, status_name: &str) {
        self.with(|inner| {
            let Some(status_id) = inner.status_by_name(status_name).map(|s| s.id.clone()) else {
                return;
            };
            let now = inner.now;
            inner.apply_status(key, &status_id, now, false);
        });
    }

    /// Adds a comment whose ADF mentions another user.
    pub fn add_mention_comment(
        &self,
        key: &str,
        author_account_id: &str,
        mentioned_account_id: &str,
        text: &str,
        public: bool,
    ) {
        self.with(|inner| {
            let at = inner.now;
            let mention_text = inner
                .user(mentioned_account_id)
                .map(|user| format!("@{}", user.display_name))
                .unwrap_or_else(|| format!("@{mentioned_account_id}"));
            let body = json!({
                "type": "doc",
                "version": 1,
                "content": [{
                    "type": "paragraph",
                    "content": [
                        { "type": "text", "text": format!("{text} ") },
                        { "type": "mention", "attrs": { "id": mentioned_account_id, "text": mention_text } }
                    ]
                }]
            });
            let plain = format!("{text} {mention_text}");
            let _ = inner.add_comment_at(key, author_account_id, body, plain, public, at);
        });
    }

    /// Sets an issue's assignee as a specific actor, recording a changelog entry.
    pub fn set_assignee_as(&self, key: &str, actor_account_id: &str, assignee: Option<&str>) -> bool {
        self.with(|inner| {
            let key_upper = key.to_ascii_uppercase();
            let Some(issue) = inner.issues.get(&key_upper).cloned() else {
                return false;
            };
            if let Some(account_id) = assignee
                && !inner.users.contains_key(account_id)
            {
                return false;
            }
            if issue.assignee_id.as_deref() == assignee {
                return true;
            }
            let now = inner.now;
            let old = issue.assignee_id.as_deref().and_then(|id| inner.user(id)).cloned();
            let new = assignee.and_then(|id| inner.user(id)).cloned();
            let item = ChangeItem {
                field: "assignee".into(),
                from: old.as_ref().map(|user| user.account_id.clone()),
                from_string: old.as_ref().map(|user| user.display_name.clone()),
                to: new.as_ref().map(|user| user.account_id.clone()),
                to_string: new.as_ref().map(|user| user.display_name.clone()),
            };
            inner.push_changelog(&key_upper, actor_account_id, now, vec![item]);
            if let Some(issue) = inner.issues.get_mut(&key_upper) {
                issue.assignee_id = assignee.map(ToString::to_string);
                issue.updated = now;
            }
            true
        })
    }

    /// Sets an issue's priority as a specific actor, recording a changelog entry.
    pub fn set_priority_as(&self, key: &str, actor_account_id: &str, priority_name: &str) -> bool {
        self.with(|inner| {
            let key_upper = key.to_ascii_uppercase();
            let Some(priority) =
                inner.priorities.iter().find(|p| p.name.eq_ignore_ascii_case(priority_name)).cloned()
            else {
                return false;
            };
            let Some(issue) = inner.issues.get(&key_upper).cloned() else {
                return false;
            };
            if issue.priority_id.as_deref() == Some(priority.id.as_str()) {
                return true;
            }
            let now = inner.now;
            let old = issue.priority_id.as_deref().and_then(|id| inner.priority_def(id)).cloned();
            let item = ChangeItem {
                field: "priority".into(),
                from: old.as_ref().map(|p| p.id.clone()),
                from_string: old.as_ref().map(|p| p.name.clone()),
                to: Some(priority.id.clone()),
                to_string: Some(priority.name.clone()),
            };
            inner.push_changelog(&key_upper, actor_account_id, now, vec![item]);
            if let Some(issue) = inner.issues.get_mut(&key_upper) {
                issue.priority_id = Some(priority.id);
                issue.updated = now;
            }
            true
        })
    }

    /// Sets an issue's status as a specific actor, recording a changelog entry.
    pub fn set_status_as(&self, key: &str, actor_account_id: &str, status_name: &str) -> bool {
        self.with(|inner| {
            let key_upper = key.to_ascii_uppercase();
            let Some(issue) = inner.issues.get(&key_upper).cloned() else {
                return false;
            };
            let Some(new_status) = inner.status_by_name(status_name).map(|s| (s.id.clone(), s.name.clone()))
            else {
                return false;
            };
            if issue.status_id == new_status.0 {
                return true;
            }
            let now = inner.now;
            let old_status = inner.status_def(&issue.status_id).map(|s| (s.id.clone(), s.name.clone()));
            if !inner.apply_status(&key_upper, &new_status.0, now, false) {
                return false;
            }
            let item = ChangeItem {
                field: "status".into(),
                from: old_status.as_ref().map(|s| s.0.clone()),
                from_string: old_status.as_ref().map(|s| s.1.clone()),
                to: Some(new_status.0),
                to_string: Some(new_status.1),
            };
            inner.push_changelog(&key_upper, actor_account_id, now, vec![item]);
            true
        })
    }

    /// Creates a new issue in a project as if someone opened it in Jira.
    pub fn add_issue(&self, project_key: &str, summary: &str, reporter_id: &str) -> Option<String> {
        self.with(|inner| {
            let project = inner.project(project_key)?.clone();
            if !inner.users.contains_key(reporter_id) {
                return None;
            }
            let numeric_id = inner.next_issue_id;
            inner.next_issue_id += 1;
            let key = format!("{}-{}", project.key.to_ascii_uppercase(), numeric_id);
            let now = inner.now;
            let issue = Issue {
                numeric_id,
                id: numeric_id.to_string(),
                key: key.clone(),
                project_key: project.key.clone(),
                summary: summary.to_string(),
                status_id: inner
                    .status_by_name("Waiting for support")
                    .map_or_else(|| "1".to_string(), |s| s.id.clone()),
                priority_id: None,
                assignee_id: None,
                reporter_id: reporter_id.to_string(),
                labels: Vec::new(),
                resolution: None,
                components: Vec::new(),
                fix_versions: Vec::new(),
                due_date: None,
                organizations: Vec::new(),
                participant_ids: Vec::new(),
                created: now,
                updated: now,
                description: None,
                request_type_id: project.is_service_desk().then(|| "2".to_string()),
                issue_type_id: if project.is_service_desk() { "10001" } else { "10002" }.to_string(),
                parent_key: None,
                custom_user_fields: BTreeMap::new(),
                custom_fields: BTreeMap::new(),
            };
            inner.issue_ids.insert(numeric_id, key.clone());
            inner.issues.insert(key.clone(), issue);
            Some(key)
        })
    }

    /// Sets the mock's clock. New writes use this time for `created`/`updated`.
    pub fn set_now(&self, millis: i64) {
        self.with(|inner| inner.now = millis);
    }

    /// Makes the next `times` requests of any kind fail with `failure`.
    pub fn fail_next(&self, failure: Failure, times: usize) {
        self.with(|inner| {
            for _ in 0..times {
                inner.failures.push_back(FailureSlot {
                    method: None,
                    path_contains: None,
                    failure: failure.clone(),
                });
            }
        });
    }

    /// Makes the next `times` matching requests fail, leaving other traffic alone.
    pub fn fail_next_on(&self, method: &str, path_contains: &str, failure: Failure, times: usize) {
        self.with(|inner| {
            for _ in 0..times {
                inner.failures.push_back(FailureSlot {
                    method: Some(method.to_ascii_uppercase()),
                    path_contains: Some(path_contains.to_string()),
                    failure: failure.clone(),
                });
            }
        });
    }

    /// Stops transitions to a named status on one issue (for undo tests).
    pub fn block_transition(&self, key: &str, status_name: &str) {
        self.with(|inner| {
            inner
                .blocked_transitions
                .entry(key.to_ascii_uppercase())
                .or_default()
                .insert(status_name.to_ascii_lowercase());
        });
    }

    /// Makes `PUT /rest/api/3/issue/{key}` reject `update` operations on one
    /// field with a 400 field error. `fields` set still works, so the client's
    /// one-time fallback can be tested.
    pub fn reject_update_operations(&self, field_id: &str) {
        self.with(|inner| {
            inner.reject_update_fields.insert(field_id.to_string());
        });
    }

    /// Adds a second Approvers-schema field to `/rest/api/3/field` and moves
    /// HAL's edit screen onto it instead of the first discovered field.
    pub fn use_second_approvers_field(&self) {
        self.with(|inner| inner.second_approvers_field = true);
    }

    /// Omits `operations` from the people fields' editmeta entries so the
    /// client must take the locked set path instead of add/remove updates.
    pub fn omit_people_field_operations(&self) {
        self.with(|inner| inner.omit_people_operations = true);
    }

    /// Omits one field from issue reads for an issue, as Jira sometimes does
    /// for fields the screen can edit but the response leaves out.
    pub fn omit_issue_field(&self, key: &str, field_id: &str) {
        self.with(|inner| {
            inner
                .omitted_issue_fields
                .entry(key.to_ascii_uppercase())
                .or_default()
                .insert(field_id.to_string());
        });
    }

    /// Returns one field as `null` on issue reads for an issue, which is a
    /// present-and-empty value rather than an omitted field.
    pub fn null_issue_field(&self, key: &str, field_id: &str) {
        self.with(|inner| {
            inner
                .nulled_issue_fields
                .entry(key.to_ascii_uppercase())
                .or_default()
                .insert(field_id.to_string());
        });
    }

    /// Hides a field from `/field` and editmeta, as if removed or unsupported.
    pub fn hide_field(&self, field_id: &str) {
        self.with(|inner| {
            inner.hidden_fields.insert(field_id.to_string());
        });
    }

    /// Overrides the `operations` list editmeta publishes for one field.
    pub fn override_field_operations(&self, field_id: &str, operations: &[&str]) {
        self.with(|inner| {
            inner.field_operation_overrides.insert(
                field_id.to_string(),
                operations.iter().map(|operation| (*operation).to_owned()).collect(),
            );
        });
    }

    /// Restricts one field's editmeta `allowedValues` to the given `(id, name)`
    /// pairs, as Jira does for some restricted user fields.
    pub fn set_field_allowed_values(&self, field_id: &str, values: &[(&str, &str)]) {
        self.with(|inner| {
            inner.field_allowed_values.insert(
                field_id.to_string(),
                values.iter().map(|(id, name)| ((*id).to_owned(), (*name).to_owned())).collect(),
            );
        });
    }

    /// Sets a custom field value directly, to simulate a colleague's edit.
    pub fn set_issue_custom_field(&self, key: &str, field_id: &str, value: Value) {
        self.with(|inner| {
            if let Some(issue) = inner.issues.get_mut(&key.to_ascii_uppercase()) {
                if value.is_null() {
                    issue.custom_fields.remove(field_id);
                } else {
                    issue.custom_fields.insert(field_id.to_string(), value);
                }
            }
        });
    }

    /// Sets a multi-user custom field on an issue directly, to simulate
    /// another user changing it between Quay's read and write.
    pub fn set_issue_people_field(&self, key: &str, field_id: &str, account_ids: &[&str]) {
        self.with(|inner| {
            if let Some(issue) = inner.issues.get_mut(&key.to_ascii_uppercase()) {
                issue
                    .custom_user_fields
                    .insert(field_id.to_string(), account_ids.iter().map(|id| (*id).to_string()).collect());
            }
        });
    }

    /// Clears issue-read field overrides so later reads are normal again.
    pub fn clear_issue_field_overrides(&self, key: &str) {
        self.with(|inner| {
            let key = key.to_ascii_uppercase();
            inner.omitted_issue_fields.remove(&key);
            inner.nulled_issue_fields.remove(&key);
        });
    }

    /// The stored Google Tasks status override for a task, if it was patched.
    pub fn google_task_status(&self, list_id: &str, task_id: &str) -> Option<String> {
        self.with(|inner| inner.google_task_status.get(&format!("{list_id}/{task_id}")).cloned())
    }

    /// Every request received so far, in arrival order.
    pub fn requests(&self) -> Vec<RecordedRequest> {
        self.with(|inner| inner.requests.clone())
    }

    /// Forgets all recorded requests.
    pub fn clear_requests(&self) {
        self.with(|inner| inner.requests.clear());
    }

    /// Queues replies for the next AI chat/responses calls. Each call takes
    /// the next reply; when the queue is empty the mock answers `OK`.
    pub fn push_ai_reply(&self, reply: &str) {
        self.with(|inner| inner.ai_replies.push_back(reply.to_owned()));
    }

    /// Replaces the AI reply queue.
    pub fn set_ai_replies(&self, replies: &[&str]) {
        self.with(|inner| {
            inner.ai_replies.clear();
            for reply in replies {
                inner.ai_replies.push_back((*reply).to_owned());
            }
        });
    }

    /// Makes every ChatGPT call fail as revoked and every refresh invalid.
    pub fn revoke_chatgpt_tokens(&self) {
        self.with(|inner| inner.chatgpt_revoked = true);
    }
}

/// State behind the mutex. Fixture builders and route handlers work on this.
#[derive(Debug, Clone)]
pub(crate) struct Inner {
    pub base_url: String,
    pub now: i64,
    pub users: BTreeMap<String, User>,
    pub projects: Vec<Project>,
    pub statuses: Vec<StatusDef>,
    pub priorities: Vec<PriorityDef>,
    pub resolutions: Vec<ResolutionDef>,
    pub request_types: Vec<RequestTypeDef>,
    pub issue_types: Vec<IssueTypeDef>,
    pub blocked_transitions: BTreeMap<String, BTreeSet<String>>,
    pub issues: BTreeMap<String, Issue>,
    pub issue_ids: BTreeMap<u64, String>,
    pub comments: BTreeMap<String, Vec<Comment>>,
    pub changelogs: BTreeMap<String, Vec<ChangelogEntry>>,
    pub worklogs: BTreeMap<u64, Worklog>,
    pub attachments: BTreeMap<String, Attachment>,
    pub next_issue_id: u64,
    pub next_comment_id: u64,
    pub next_changelog_id: u64,
    pub next_worklog_id: u64,
    pub next_attachment_id: u64,
    pub failures: VecDeque<FailureSlot>,
    pub requests: Vec<RecordedRequest>,
    pub ai_replies: VecDeque<String>,
    pub chatgpt_access_token: String,
    pub chatgpt_refresh_token: String,
    pub chatgpt_generation: u32,
    pub chatgpt_revoked: bool,
    pub google_task_status: BTreeMap<String, String>,
    /// Fields whose `update` operations return a 400 field error, to exercise
    /// the client's one-time fetch-and-set fallback.
    pub reject_update_fields: BTreeSet<String>,
    /// Exposes a second Approvers-schema field and puts it on HAL's edit
    /// screen instead of the first one, exercising duplicate-schema writes.
    pub second_approvers_field: bool,
    /// Site variant without an `sd-approvers` field: Approvers is a
    /// multiuserpicker custom field on `PICKER_APPROVERS_FIELD`, alongside
    /// sd-approvals "Approvals" and "Approver groups".
    pub picker_approvers: bool,
    /// Omits the `operations` list on people fields, exercising the client's
    /// explicit-operations rule (omitted means set only).
    pub omit_people_operations: bool,
    /// Fields to omit from `GET /rest/api/3/issue/{key}` responses, keyed by
    /// issue key, to exercise presence-aware people reads.
    pub omitted_issue_fields: BTreeMap<String, BTreeSet<String>>,
    /// Fields to serve as `null` on issue reads, keyed by issue key.
    pub nulled_issue_fields: BTreeMap<String, BTreeSet<String>>,
    /// Fields removed from `/field` and editmeta, to exercise stale cache
    /// row cleanup when a field becomes hidden or unsupported.
    pub hidden_fields: BTreeSet<String>,
    /// Per-field `operations` overrides in editmeta, to exercise screens that
    /// list only `set` (or omit operations) for otherwise update-capable fields.
    pub field_operation_overrides: BTreeMap<String, Vec<String>>,
    /// Per-field editmeta `allowedValues` overrides, to exercise people
    /// validation when Jira restricts the choices on a field.
    pub field_allowed_values: BTreeMap<String, Vec<(String, String)>>,
}

impl Inner {
    pub(crate) fn new(now: i64) -> Self {
        let statuses = vec![
            ("1", "Waiting for support", "new"),
            ("2", "Waiting for customer", "indeterminate"),
            ("3", "In progress", "indeterminate"),
            ("4", "In QA", "indeterminate"),
            ("5", "Pending", "indeterminate"),
            ("6", "Resolved", "done"),
            ("7", "Closed", "done"),
            ("8", "Pending QA", "indeterminate"),
        ]
        .into_iter()
        .map(|(id, name, category)| StatusDef {
            id: id.to_string(),
            name: name.to_string(),
            category: category.to_string(),
        })
        .collect();
        let priorities = vec![("1", "Highest", 4), ("2", "High", 3), ("3", "Medium", 2), ("4", "Low", 1)]
            .into_iter()
            .map(|(id, name, rank)| PriorityDef { id: id.to_string(), name: name.to_string(), rank })
            .collect();
        let resolutions =
            vec![("1", "Done"), ("2", "Duplicate"), ("3", "Won't do"), ("4", "Cannot reproduce")]
                .into_iter()
                .map(|(id, name)| ResolutionDef { id: id.to_string(), name: name.to_string() })
                .collect();
        let request_types =
            vec![("1", "Something's broken"), ("2", "Ask a question"), ("3", "Request a change")]
                .into_iter()
                .map(|(id, name)| RequestTypeDef { id: id.to_string(), name: name.to_string() })
                .collect();
        let issue_types = vec![
            ("10001", "Service Request", 0),
            ("10002", "Task", 0),
            ("10003", "Epic", 1),
            ("10004", "Sub-task", -1),
        ]
        .into_iter()
        .map(|(id, name, hierarchy_level)| IssueTypeDef {
            id: id.to_string(),
            name: name.to_string(),
            hierarchy_level,
        })
        .collect();
        Self {
            base_url: String::new(),
            now,
            users: BTreeMap::new(),
            projects: Vec::new(),
            statuses,
            priorities,
            resolutions,
            request_types,
            issue_types,
            blocked_transitions: BTreeMap::new(),
            issues: BTreeMap::new(),
            issue_ids: BTreeMap::new(),
            comments: BTreeMap::new(),
            changelogs: BTreeMap::new(),
            worklogs: BTreeMap::new(),
            attachments: BTreeMap::new(),
            next_issue_id: 10001,
            next_comment_id: 30000,
            next_changelog_id: 20000,
            next_worklog_id: 1,
            next_attachment_id: 93001,
            failures: VecDeque::new(),
            requests: Vec::new(),
            ai_replies: VecDeque::new(),
            chatgpt_access_token: crate::CHATGPT_ACCESS_TOKEN.to_string(),
            chatgpt_refresh_token: crate::CHATGPT_REFRESH_TOKEN.to_string(),
            chatgpt_generation: 1,
            chatgpt_revoked: false,
            google_task_status: BTreeMap::new(),
            reject_update_fields: BTreeSet::new(),
            second_approvers_field: false,
            picker_approvers: false,
            omit_people_operations: false,
            omitted_issue_fields: BTreeMap::new(),
            nulled_issue_fields: BTreeMap::new(),
            hidden_fields: BTreeSet::new(),
            field_operation_overrides: BTreeMap::new(),
            field_allowed_values: BTreeMap::new(),
        }
    }

    // ---- lookups -------------------------------------------------------

    pub(crate) fn status_def(&self, id: &str) -> Option<&StatusDef> {
        self.statuses.iter().find(|status| status.id == id)
    }

    pub(crate) fn status_by_name(&self, name: &str) -> Option<&StatusDef> {
        self.statuses.iter().find(|status| status.name.eq_ignore_ascii_case(name))
    }

    pub(crate) fn priority_def(&self, id: &str) -> Option<&PriorityDef> {
        self.priorities.iter().find(|priority| priority.id == id)
    }

    pub(crate) fn priority_lookup(&self, name: Option<&str>, id: Option<&str>) -> Option<&PriorityDef> {
        self.priorities.iter().find(|priority| {
            name.is_some_and(|n| priority.name.eq_ignore_ascii_case(n))
                || id.is_some_and(|i| priority.id == i)
        })
    }

    pub(crate) fn project(&self, key: &str) -> Option<&Project> {
        self.projects.iter().find(|project| project.key.eq_ignore_ascii_case(key))
    }

    pub(crate) fn user(&self, id: &str) -> Option<&User> {
        self.users.get(id)
    }

    pub(crate) fn request_type(&self, id: &str) -> Option<&RequestTypeDef> {
        self.request_types.iter().find(|request_type| request_type.id == id)
    }

    pub(crate) fn resolution_by_id_or_name(&self, value: &Value) -> Option<ResolutionDef> {
        let id = value.get("id").and_then(Value::as_str);
        let name = value.get("name").and_then(Value::as_str);
        self.resolutions
            .iter()
            .find(|resolution| {
                id.is_some_and(|id| resolution.id == id)
                    || name.is_some_and(|name| resolution.name.eq_ignore_ascii_case(name))
            })
            .cloned()
    }

    /// User fields editable on a Space as `(field id, multi user)`.
    pub(crate) fn editable_user_fields(&self, project_key: &str) -> Vec<(&'static str, bool)> {
        let approvers = self.approvers_field();
        match project_key {
            "HAL" | "BRT" => vec![(approvers, true), (REVIEWER_FIELD, false), (REVIEWERS_FIELD, true)],
            _ => Vec::new(),
        }
    }

    /// The site's Approvers field id: `sd-approvers` on the standard fixture,
    /// or the multi-user picker on the picker site variant.
    pub(crate) fn approvers_field(&self) -> &'static str {
        if self.picker_approvers { PICKER_APPROVERS_FIELD } else { APPROVERS_FIELD }
    }

    /// The site's Request participants field id.
    pub(crate) fn request_participants_field(&self) -> &'static str {
        if self.picker_approvers { PICKER_REQUEST_PARTICIPANTS_FIELD } else { REQUEST_PARTICIPANTS_FIELD }
    }

    /// The fields on the issue's edit screen, as
    /// `GET /rest/api/3/issue/{key}/editmeta` serves them. `update_issue_fields`
    /// derives its screen validation from this same map so the two cannot drift.
    /// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-editmeta-get>
    pub(crate) fn editmeta_fields(&self, issue: &Issue) -> Map<String, Value> {
        let allowed: Vec<Value> = self.priorities.iter().map(PriorityDef::json).collect();
        let mut fields = Map::new();
        fields.insert(
            "summary".into(),
            json!({
                "name": "Summary",
                "required": false,
                "schema": { "type": "string", "system": "summary" },
                "key": "summary",
                "operations": ["set"]
            }),
        );
        fields.insert(
            "priority".into(),
            json!({
                "name": "Priority",
                "required": false,
                "schema": { "type": "priority", "system": "priority" },
                "key": "priority",
                "operations": ["set"],
                "allowedValues": allowed
            }),
        );
        fields.insert(
            "labels".into(),
            json!({
                "name": "Labels",
                "required": false,
                "schema": { "type": "array", "items": "string", "system": "labels" },
                "key": "labels",
                "operations": ["set", "add", "remove"]
            }),
        );
        if issue.project_key == "HAL" || issue.project_key == "BRT" {
            let mut spec = if self.picker_approvers {
                json!({
                    "name": "Approvers",
                    "required": false,
                    "schema": {
                        "type": "array",
                        "items": "user",
                        "custom": "com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker",
                        "customId": 11300
                    },
                    "key": PICKER_APPROVERS_FIELD
                })
            } else {
                let second = self.second_approvers_field && issue.project_key == "HAL";
                let field_id = if second { SECOND_APPROVERS_FIELD } else { APPROVERS_FIELD };
                let custom_id = if second { 10062 } else { 10050 };
                json!({
                    "name": "Approvers",
                    "required": false,
                    "schema": {
                        "type": "array",
                        "items": "user",
                        "custom": "com.atlassian.servicedesk:sd-approvers",
                        "customId": custom_id
                    },
                    "key": field_id
                })
            };
            let field_id = spec["key"].as_str().unwrap_or_default().to_owned();
            if !self.omit_people_operations {
                let operations = json!(["set", "add", "remove"]);
                spec["operations"] = operations;
            }
            fields.insert(field_id, spec);
        }
        if issue.project_key == "HAL" || issue.project_key == "BRT" {
            // Request participants is a Service Management user-list custom
            // field. BRT's screen offers only set to exercise the client's
            // fallback when add/remove are not listed.
            let operations =
                if issue.project_key == "HAL" { json!(["set", "add", "remove"]) } else { json!(["set"]) };
            let field_id = self.request_participants_field();
            let custom_id = if self.picker_approvers { 10500 } else { 10061 };
            let mut spec = json!({
                "name": "Request participants",
                "required": false,
                "schema": {
                    "type": "array",
                    "items": "user",
                    "custom": "com.atlassian.servicedesk:sd-request-participants",
                    "customId": custom_id
                },
                "key": field_id
            });
            if !self.omit_people_operations {
                spec["operations"] = operations;
            }
            fields.insert(field_id.into(), spec);
        }
        if issue.project_key == "HAL" || issue.project_key == "BRT" {
            fields.insert(
                "customfield_10051".into(),
                json!({
                    "name": "Reviewer",
                    "required": false,
                    "schema": {
                        "type": "user",
                        "custom": "com.atlassian.jira.plugin.system.customfieldtypes:userpicker",
                        "customId": 10051
                    },
                    "key": "customfield_10051",
                    "operations": ["set"]
                }),
            );
        }
        if issue.project_key == "HAL" || issue.project_key == "BRT" {
            let mut reviewers = json!({
                "name": "Reviewers",
                "required": false,
                "schema": {
                    "type": "user",
                    "custom": "com.atlassian.jira.plugin.system.customfieldtypes:people",
                    "customId": 10079,
                    "configuration": { "isMulti": true }
                },
                "key": REVIEWERS_FIELD
            });
            if !self.omit_people_operations {
                reviewers["operations"] = json!(["set", "add", "remove"]);
            }
            fields.insert(REVIEWERS_FIELD.into(), reviewers);
            for field in GENERIC_EDITABLE_FIELDS {
                if self.hidden_fields.contains(field.id) {
                    continue;
                }
                let (schema_type, schema_items, schema_custom) = match field.kind {
                    GenericFieldKind::Text => {
                        ("string", None, "com.atlassian.jira.plugin.system.customfieldtypes:textfield")
                    }
                    GenericFieldKind::Number => {
                        ("number", None, "com.atlassian.jira.plugin.system.customfieldtypes:float")
                    }
                    GenericFieldKind::Url => {
                        ("string", None, "com.atlassian.jira.plugin.system.customfieldtypes:url")
                    }
                    GenericFieldKind::Date => {
                        ("date", None, "com.atlassian.jira.plugin.system.customfieldtypes:datepicker")
                    }
                    GenericFieldKind::DateTime => {
                        ("datetime", None, "com.atlassian.jira.plugin.system.customfieldtypes:datetime")
                    }
                    GenericFieldKind::Select(_) => {
                        ("option", None, "com.atlassian.jira.plugin.system.customfieldtypes:select")
                    }
                    GenericFieldKind::MultiSelect(_) => (
                        "array",
                        Some("option"),
                        "com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes",
                    ),
                    GenericFieldKind::Labels => {
                        ("array", Some("string"), "com.atlassian.jira.plugin.system.customfieldtypes:labels")
                    }
                };
                let mut schema = json!({ "type": schema_type, "custom": schema_custom });
                if let Some(items) = schema_items {
                    schema["items"] = json!(items);
                }
                let operations = match self.field_operation_overrides.get(field.id) {
                    Some(operations) => json!(operations),
                    None => match field.kind {
                        GenericFieldKind::MultiSelect(_) | GenericFieldKind::Labels => {
                            json!(["set", "add", "remove"])
                        }
                        _ => json!(["set"]),
                    },
                };
                let mut spec = json!({
                    "name": field.name,
                    "required": false,
                    "schema": schema,
                    "key": field.id,
                    "operations": operations
                });
                let options = select_options(field);
                if !options.is_empty() {
                    spec["allowedValues"] = Value::Array(
                        options
                            .iter()
                            // Id 200 is the archived Legacy option in the mock.
                            .filter(|(id, _)| *id != "200")
                            .map(|(id, value)| json!({ "self": format!("{}rest/api/3/customFieldOption/{id}", self.base_url), "id": id, "value": value }))
                            .collect(),
                    );
                }
                fields.insert(field.id.into(), spec);
            }
        }
        if let Some(project) = self.project(&issue.project_key).cloned() {
            let is_epic = self
                .issue_types
                .iter()
                .find(|issue_type| issue_type.id == issue.issue_type_id)
                .is_some_and(|issue_type| issue_type.name == "Epic");
            // Reporter is editable on Service Management projects and on the
            // software Space's normal issues, as on real Jira software
            // projects; INT's Epic screen omits it to exercise that path.
            if project.is_service_desk() || (project.key == "INT" && !is_epic) {
                fields.insert(
                    "reporter".into(),
                    json!({
                        "name": "Reporter",
                        "required": false,
                        "schema": { "type": "user", "system": "reporter" },
                        "key": "reporter",
                        "operations": ["set"]
                    }),
                );
            }
            let components = project_components(&project.key);
            if !components.is_empty() {
                fields.insert(
                    "components".into(),
                    json!({
                        "name": "Components",
                        "required": false,
                        "schema": { "type": "array", "items": "component", "system": "components" },
                        "key": "components",
                        "operations": ["set"],
                        "allowedValues": components
                            .iter()
                            .map(|(id, name)| json!({ "id": id, "name": name }))
                            .collect::<Vec<_>>()
                    }),
                );
            }
            let versions = project_versions(&project.key);
            if !versions.is_empty() {
                fields.insert(
                    "fixVersions".into(),
                    json!({
                        "name": "Fix versions",
                        "required": false,
                        "schema": { "type": "array", "items": "version", "system": "fixVersions" },
                        "key": "fixVersions",
                        "operations": ["set"],
                        "allowedValues": versions
                            .iter()
                            .map(|(id, name)| json!({ "id": id, "name": name }))
                            .collect::<Vec<_>>()
                    }),
                );
            }
            if !(project.key == "INT" && is_epic) {
                fields.insert(
                    "duedate".into(),
                    json!({
                        "name": "Due date",
                        "required": false,
                        "schema": { "type": "date", "system": "duedate" },
                        "key": "duedate",
                        "operations": ["set"]
                    }),
                );
            }
        }
        // Like most real Jira sites, resolution is normally transition-only and
        // absent from editmeta; INT-1 is the single fixture issue where the
        // edit screen includes it.
        if issue.key == "INT-1" {
            fields.insert(
                "resolution".into(),
                json!({
                    "name": "Resolution",
                    "required": false,
                    "schema": { "type": "resolution", "system": "resolution" },
                    "key": "resolution",
                    "operations": ["set"],
                    "allowedValues": self.resolutions.iter().map(ResolutionDef::json).collect::<Vec<_>>()
                }),
            );
        }
        for (field_id, values) in &self.field_allowed_values {
            if let Some(spec) = fields.get_mut(field_id) {
                spec["allowedValues"] =
                    Value::Array(values.iter().map(|(id, name)| json!({ "id": id, "name": name })).collect());
            }
        }
        fields
    }

    /// Looks up an issue by key or numeric id, like Jira's `{issueIdOrKey}`.
    pub(crate) fn issue(&self, id_or_key: &str) -> Option<&Issue> {
        let key = self.canonical_key(id_or_key);
        self.issues.get(&key)
    }

    /// Maps a numeric issue id to its key; keys pass through upper-cased.
    pub(crate) fn canonical_key(&self, id_or_key: &str) -> String {
        if !id_or_key.is_empty()
            && id_or_key.bytes().all(|b| b.is_ascii_digit())
            && let Some(issue) = self.issues.values().find(|i| i.id == id_or_key)
        {
            return issue.key.clone();
        }
        id_or_key.to_ascii_uppercase()
    }

    pub(crate) fn worklogs_sorted(&self) -> Vec<&Worklog> {
        let mut list: Vec<&Worklog> = self.worklogs.values().collect();
        list.sort_by(|a, b| (&a.start_date, &a.start_time, a.id).cmp(&(&b.start_date, &b.start_time, b.id)));
        list
    }

    // ---- rendering -----------------------------------------------------

    /// The issue type id, name and hierarchy level Jira reports for an issue.
    /// Each issue carries its own type; fixtures default service desk projects
    /// to Service Request and software ones to Task.
    pub(crate) fn issue_type(&self, issue: &Issue) -> (&str, &str, i32) {
        self.issue_types
            .iter()
            .find(|issue_type| issue_type.id == issue.issue_type_id)
            .map_or(("10001", "Service Request", 0), |issue_type| {
                (issue_type.id.as_str(), issue_type.name.as_str(), issue_type.hierarchy_level)
            })
    }

    pub(crate) fn user_json(&self, account_id: &str) -> Value {
        match self.user(account_id) {
            Some(user) => user.json(&self.base_url),
            None => json!({
                "accountId": account_id,
                "accountType": "atlassian",
                "displayName": account_id,
                "active": false,
                "avatarUrls": { "48x48": format!("{}/avatar/user/{account_id}?s=48", self.base_url) }
            }),
        }
    }

    pub(crate) fn issue_json(
        &self,
        issue: &Issue,
        fields: Option<&[String]>,
        expand_changelog: bool,
    ) -> Value {
        let base = &self.base_url;
        let project = self.project(&issue.project_key);
        let status = self.status_def(&issue.status_id).map(StatusDef::json).unwrap_or_else(|| {
            json!({
                "id": issue.status_id,
                "name": "Unknown",
                "statusCategory": status_category_json("new")
            })
        });
        let priority = issue
            .priority_id
            .as_deref()
            .and_then(|id| self.priority_def(id))
            .map(PriorityDef::json)
            .unwrap_or(Value::Null);
        let assignee = issue.assignee_id.as_deref().map(|id| self.user_json(id)).unwrap_or(Value::Null);
        let reporter = self.user_json(&issue.reporter_id);
        let resolution = issue
            .resolution
            .as_ref()
            .map(|(id, name)| json!({ "id": id, "name": name }))
            .unwrap_or(Value::Null);
        let description = issue.description.clone().unwrap_or(Value::Null);
        let is_service_desk = project.is_some_and(Project::is_service_desk);
        let project_json = match project {
            Some(project) => json!({
                "id": project.id,
                "key": project.key,
                "name": project.name,
                "avatarUrls": project.avatar_urls_json(base)
            }),
            None => json!({
                "id": "",
                "key": issue.project_key,
                "name": issue.project_key,
                "avatarUrls": { "48x48": "" }
            }),
        };
        let (type_id, type_name, type_level) = self.issue_type(issue);
        let issuetype = json!({
            "id": type_id,
            "name": type_name,
            "hierarchyLevel": type_level,
            "subtask": type_level < 0
        });
        let parent = match issue.parent_key.as_deref() {
            Some(parent_key) => self
                .issue(parent_key)
                .map(|parent| {
                    let (parent_type_id, parent_type_name, parent_type_level) = self.issue_type(parent);
                    let parent_project = self.project(&parent.project_key);
                    json!({
                        "id": parent.id,
                        "key": parent.key,
                        "self": format!("{base}/rest/api/3/issue/{}", parent.id),
                        "fields": {
                            "summary": parent.summary,
                            "status": self.status_def(&parent.status_id).map(StatusDef::json).unwrap_or(Value::Null),
                            "issuetype": {
                                "id": parent_type_id,
                                "name": parent_type_name,
                                "hierarchyLevel": parent_type_level
                            },
                            "project": parent_project.map(|project| json!({
                                "id": project.id,
                                "key": project.key,
                                "name": project.name
                            })).unwrap_or_else(|| json!({
                                "id": "",
                                "key": parent.project_key,
                                "name": parent.project_key
                            }))
                        }
                    })
                })
                .unwrap_or(Value::Null),
            None => Value::Null,
        };

        let mut all_fields = Map::new();
        all_fields.insert("summary".into(), json!(issue.summary));
        all_fields.insert("status".into(), status);
        all_fields.insert("priority".into(), priority);
        all_fields.insert("assignee".into(), assignee);
        all_fields.insert("reporter".into(), reporter);
        all_fields.insert("labels".into(), json!(issue.labels));
        all_fields.insert("resolution".into(), resolution);
        all_fields.insert(
            "components".into(),
            Value::Array(
                issue.components.iter().map(|(id, name)| json!({ "id": id, "name": name })).collect(),
            ),
        );
        all_fields.insert(
            "fixVersions".into(),
            Value::Array(
                issue.fix_versions.iter().map(|(id, name)| json!({ "id": id, "name": name })).collect(),
            ),
        );
        all_fields.insert("duedate".into(), issue.due_date.clone().map(Value::String).unwrap_or(Value::Null));
        all_fields.insert("created".into(), json!(jira_timestamp(issue.created)));
        all_fields.insert("updated".into(), json!(jira_timestamp(issue.updated)));
        all_fields.insert("description".into(), description);
        all_fields.insert("project".into(), project_json);
        all_fields.insert("issuetype".into(), issuetype);
        all_fields.insert("parent".into(), parent);
        if is_service_desk {
            all_fields.insert(
                ORGANIZATIONS_FIELD.into(),
                Value::Array(
                    issue.organizations.iter().map(|(id, name)| json!({ "id": id, "name": name })).collect(),
                ),
            );
            all_fields.insert(
                self.request_participants_field().into(),
                Value::Array(issue.participant_ids.iter().map(|id| self.user_json(id)).collect()),
            );
            let value = match issue.request_type_id.as_deref().and_then(|id| self.request_type(id)) {
                Some(request_type) => {
                    json!({ "requestType": { "id": request_type.id, "name": request_type.name } })
                }
                None => Value::Null,
            };
            all_fields.insert(REQUEST_TYPE_FIELD.into(), value);
        } else {
            // Like many real sites, a software-only field sits on 10010 with a
            // plain string value. Clients must not assume 10010 is the request type.
            all_fields.insert(EPIC_COLOUR_FIELD.into(), json!("ghx-label-10"));
        }
        for (field_id, multi) in self.editable_user_fields(&issue.project_key) {
            let account_ids = issue.custom_user_fields.get(field_id).cloned().unwrap_or_default();
            let value = if multi {
                Value::Array(account_ids.iter().map(|id| self.user_json(id)).collect())
            } else {
                account_ids.first().map(|id| self.user_json(id)).unwrap_or(Value::Null)
            };
            all_fields.insert(field_id.into(), value);
        }
        if self.second_approvers_field && !self.picker_approvers && issue.project_key == "HAL" {
            let account_ids =
                issue.custom_user_fields.get(SECOND_APPROVERS_FIELD).cloned().unwrap_or_default();
            all_fields.insert(
                SECOND_APPROVERS_FIELD.into(),
                Value::Array(account_ids.iter().map(|id| self.user_json(id)).collect()),
            );
        }
        for field_id in [
            BOOKING_REFERENCE_FIELD,
            OPPORTUNITY_VALUE_FIELD,
            IMPACT_FIELD,
            AUTHORIZED_FIELD,
            AFFECTED_URL_FIELD,
            PLANNED_START_FIELD,
            TARGET_DATE_FIELD,
            TAGS_FIELD,
            PRODUCT_CATEGORY_FIELD,
            SLA_FIELD,
            TEMPO_ACCOUNT_FIELD,
        ] {
            let value = issue.custom_fields.get(field_id).cloned().unwrap_or(Value::Null);
            all_fields.insert(field_id.into(), value);
        }

        // Issue attachment field shape:
        // https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-attachments/
        let issue_attachments: Vec<Value> = self
            .attachments
            .values()
            .filter(|attachment| attachment.issue_key == issue.key)
            .map(|attachment| {
                json!({
                    "id": attachment.id,
                    "self": format!("{base}/rest/api/3/attachment/{}", attachment.id),
                    "filename": attachment.filename,
                    "author": self.user_json(ME_ID),
                    "created": jira_timestamp(attachment.created),
                    "size": attachment.size,
                    "mimeType": attachment.mime_type,
                    "content": format!("{base}/rest/api/3/attachment/content/{}", attachment.id)
                })
            })
            .collect();
        all_fields.insert("attachment".into(), Value::Array(issue_attachments));
        if let Some(omitted) = self.omitted_issue_fields.get(&issue.key) {
            for field_id in omitted {
                all_fields.remove(field_id);
            }
        }
        if let Some(nulled) = self.nulled_issue_fields.get(&issue.key) {
            for field_id in nulled {
                all_fields.insert(field_id.clone(), Value::Null);
            }
        }

        let fields_json = match fields {
            Some(requested) if !requested.iter().any(|field| field == "*all" || field == "*navigable") => {
                let mut filtered = Map::new();
                for field in requested {
                    if let Some(value) = all_fields.get(field.as_str()) {
                        filtered.insert(field.clone(), value.clone());
                    }
                }
                Value::Object(filtered)
            }
            _ => Value::Object(all_fields),
        };

        let mut out = Map::new();
        out.insert("id".into(), json!(issue.id));
        out.insert("key".into(), json!(issue.key));
        out.insert("self".into(), json!(format!("{base}/rest/api/3/issue/{}", issue.id)));
        out.insert("fields".into(), fields_json);
        if expand_changelog {
            let histories = self.histories(&issue.key);
            let total = histories.len();
            out.insert(
                "changelog".into(),
                json!({ "startAt": 0, "maxResults": total, "total": total, "histories": histories }),
            );
        }
        Value::Object(out)
    }

    pub(crate) fn store_attachment(
        &mut self,
        key: &str,
        filename: String,
        mime_type: String,
        bytes: Vec<u8>,
    ) -> Option<Attachment> {
        let key_upper = key.to_ascii_uppercase();
        let issue = self.issues.get(&key_upper)?;
        let id = self.next_attachment_id;
        self.next_attachment_id += 1;
        let attachment = Attachment {
            id: id.to_string(),
            issue_key: issue.key.clone(),
            filename,
            mime_type,
            size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
            created: self.now,
            bytes,
            media_id: format!("00000000-0000-4000-8000-{id:012x}"),
        };
        self.attachments.insert(attachment.id.clone(), attachment.clone());
        if let Some(issue) = self.issues.get_mut(&key_upper) {
            issue.updated = self.now;
        }
        Some(attachment)
    }

    pub(crate) fn find_attachment_by_media(&self, media_id: &str) -> Option<&Attachment> {
        self.attachments.values().find(|attachment| attachment.media_id == media_id)
    }

    pub(crate) fn attachment_json(&self, attachment: &Attachment) -> Value {
        let base = &self.base_url;
        json!({
            "id": attachment.id,
            "self": format!("{base}/rest/api/3/attachment/{}", attachment.id),
            "filename": attachment.filename,
            "author": self.user_json(ME_ID),
            "created": jira_timestamp(attachment.created),
            "size": attachment.size,
            "mimeType": attachment.mime_type,
            "content": format!("{base}/rest/api/3/attachment/content/{}", attachment.id)
        })
    }

    pub(crate) fn histories(&self, key: &str) -> Vec<Value> {
        self.changelogs
            .get(&key.to_ascii_uppercase())
            .map(|entries| entries.iter().map(|entry| self.changelog_entry_json(entry)).collect())
            .unwrap_or_default()
    }

    pub(crate) fn changelog_entry_json(&self, entry: &ChangelogEntry) -> Value {
        json!({
            "id": entry.id,
            "author": self.user_json(&entry.author_id),
            "created": jira_timestamp(entry.created),
            "items": entry.items.iter().map(ChangeItem::json).collect::<Vec<_>>()
        })
    }

    pub(crate) fn comment_json(&self, issue: &Issue, comment: &Comment) -> Value {
        json!({
            "id": comment.id,
            "self": format!("{}/rest/api/3/issue/{}/comment/{}", self.base_url, issue.id, comment.id),
            "author": self.user_json(&comment.author_id),
            "updateAuthor": self.user_json(&comment.author_id),
            "body": comment.body,
            "created": jira_timestamp(comment.created),
            "updated": jira_timestamp(comment.updated),
            "jsdPublic": comment.public
        })
    }

    /// Shape returned by `POST /rest/servicedeskapi/request/{key}/comment`.
    pub(crate) fn jsm_comment_json(&self, comment: &Comment) -> Value {
        let author = self
            .user(&comment.author_id)
            .map(User::jsm_author_json)
            .unwrap_or_else(|| json!({ "accountId": comment.author_id }));
        json!({
            "id": comment.id,
            "body": comment.plain,
            "public": comment.public,
            "author": author,
            "created": {
                "iso8601": jira_timestamp(comment.created),
                "epochMillis": comment.created,
                "friendly": friendly_timestamp(comment.created)
            }
        })
    }

    pub(crate) fn worklog_json(&self, worklog: &Worklog) -> Value {
        let base = &self.base_url;
        let tempo = format!("{base}/tempo/4");
        json!({
            "self": format!("{tempo}/worklogs/{}", worklog.id),
            "tempoWorklogId": worklog.id,
            "issue": {
                "self": format!("{base}/rest/api/3/issue/{}", worklog.issue_id),
                "id": worklog.issue_id
            },
            "timeSpentSeconds": worklog.time_spent_seconds,
            "billableSeconds": worklog.time_spent_seconds,
            "startDate": worklog.start_date,
            "startTime": worklog.start_time,
            "description": worklog.description,
            "createdAt": tempo_datetime(worklog.created_at),
            "updatedAt": tempo_datetime(worklog.updated_at),
            "author": {
                "self": format!("{tempo}/users/{}", worklog.author_account_id),
                "accountId": worklog.author_account_id
            },
            "attributes": {
                "self": format!("{tempo}/worklogs/{}/attributes", worklog.id),
                "values": []
            }
        })
    }

    // ---- mutations -----------------------------------------------------

    /// Adds a comment at an explicit time. The issue's `updated` becomes `at`.
    pub(crate) fn add_comment_at(
        &mut self,
        key: &str,
        author_id: &str,
        body: Value,
        plain: String,
        public: bool,
        at: i64,
    ) -> Option<Comment> {
        let key = key.to_ascii_uppercase();
        if !self.issues.contains_key(&key) || !self.users.contains_key(author_id) {
            return None;
        }
        let id = self.next_comment_id.to_string();
        self.next_comment_id += 1;
        let comment =
            Comment { id, author_id: author_id.to_string(), body, plain, public, created: at, updated: at };
        self.comments.entry(key.clone()).or_default().push(comment.clone());
        if let Some(issue) = self.issues.get_mut(&key) {
            issue.updated = at;
        }
        Some(comment)
    }

    /// Appends a changelog entry and returns its id.
    pub(crate) fn push_changelog(
        &mut self,
        key: &str,
        author_id: &str,
        created: i64,
        items: Vec<ChangeItem>,
    ) -> String {
        let id = self.next_changelog_id.to_string();
        self.next_changelog_id += 1;
        let entry = ChangelogEntry { id: id.clone(), author_id: author_id.to_string(), created, items };
        self.changelogs.entry(key.to_ascii_uppercase()).or_default().push(entry);
        id
    }

    /// Applies a status id to an issue. Returns false when the issue or status
    /// is unknown. When `record`, a changelog entry by "me" is added.
    pub(crate) fn apply_status(&mut self, key: &str, status_id: &str, at: i64, record: bool) -> bool {
        let key_upper = key.to_ascii_uppercase();
        let Some(status) = self.status_def(status_id).or_else(|| self.status_by_name(status_id)) else {
            return false;
        };
        let new_status = (status.id.clone(), status.name.clone(), status.category.clone());
        let Some(old_id) = self.issues.get(&key_upper).map(|issue| issue.status_id.clone()) else {
            return false;
        };
        let old = self
            .status_def(&old_id)
            .map(|status| (status.id.clone(), status.name.clone()))
            .unwrap_or_else(|| (old_id, String::new()));
        let Some(issue) = self.issues.get_mut(&key_upper) else {
            return false;
        };
        issue.status_id = new_status.0.clone();
        if new_status.2 == "done" {
            if issue.resolution.is_none() {
                issue.resolution = Some(("1".into(), "Done".into()));
            }
        } else {
            issue.resolution = None;
        }
        issue.updated = at;
        if record {
            let item = ChangeItem {
                field: "status".into(),
                from: Some(old.0),
                from_string: Some(old.1),
                to: Some(new_status.0),
                to_string: Some(new_status.1),
            };
            self.push_changelog(&key_upper, ME_ID, at, vec![item]);
        }
        true
    }

    /// Parses a user-picker value: `{ "accountId": "..." }` for a single
    /// user, or an array of those for a multi-user field. Unknown users and
    /// malformed values are rejected, matching Jira's edit validation.
    fn parse_single_user(&self, raw: &Value, field: &str) -> Result<String, String> {
        // Jira's v3 user reference is `accountId`; some Atlassian automation
        // docs and community examples use `id`. Accept either, but never a
        // missing or unknown account.
        let account_id = raw.get("accountId").and_then(Value::as_str);
        let id = raw.get("id").and_then(Value::as_str);
        let chosen = match (account_id, id) {
            (Some(a), Some(i)) if a != i => {
                return Err(format!("{field} has conflicting user ids."));
            }
            (Some(a), _) => a,
            (None, Some(i)) => i,
            (None, None) => return Err(format!("{field} needs an accountId for each user.")),
        };
        if chosen.is_empty() {
            return Err(format!("{field} needs an accountId for each user."));
        }
        if !self.users.contains_key(chosen) {
            return Err(format!("User '{chosen}' does not exist."));
        }
        Ok(chosen.to_string())
    }

    fn parse_user_value(&self, raw: &Value, field: &str, multi: bool) -> Result<Vec<String>, String> {
        if raw.is_null() {
            return Ok(Vec::new());
        }
        if multi {
            let Some(items) = raw.as_array() else {
                return Err(format!("{field} must be a list of users."));
            };
            let mut ids = Vec::with_capacity(items.len());
            for item in items {
                let id = self.parse_single_user(item, field)?;
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
            Ok(ids)
        } else {
            Ok(vec![self.parse_single_user(raw, field)?])
        }
    }

    /// Applies `PUT /rest/api/3/issue/{key}` style field and update operations.
    /// Fields and update operations are checked against the same editmeta map
    /// served for the issue; unknown or off-screen fields fail with Jira's
    /// field error shape.
    pub(crate) fn update_issue_fields(&mut self, key: &str, body: &Value) -> Result<(), UpdateError> {
        let key_upper = key.to_ascii_uppercase();
        let now = self.now;
        let Some(issue) = self.issues.get(&key_upper).cloned() else {
            return Err("Issue does not exist or you do not have permission to see it.".into());
        };
        let mut current = issue;
        let meta = self.editmeta_fields(&current);
        let screen_error = |field: &str| {
            format!("Field '{field}' cannot be set. It is not on the appropriate screen, or unknown.")
        };
        let allows = |field: &str, operation: &str| {
            let Some(spec) = meta.get(field) else {
                return false;
            };
            spec.get("operations").and_then(Value::as_array).is_none_or(|operations| {
                operations.is_empty() || operations.iter().any(|value| value.as_str() == Some(operation))
            })
        };
        let mut field_errors: BTreeMap<String, String> = BTreeMap::new();
        if let Some(fields) = body.get("fields").and_then(Value::as_object) {
            for (field, raw) in fields {
                if !allows(field, "set") || (field == "reporter" && raw.is_null()) {
                    field_errors.insert(field.clone(), screen_error(field));
                }
            }
        }
        if let Some(updates) = body.get("update").and_then(Value::as_object) {
            for (field, operations) in updates {
                if !meta.contains_key(field) {
                    field_errors.insert(field.clone(), screen_error(field));
                    continue;
                }
                let Some(operations) = operations.as_array() else {
                    field_errors.insert(field.clone(), screen_error(field));
                    continue;
                };
                for operation in operations {
                    let Some(operation) = operation.as_object() else {
                        field_errors.insert(field.clone(), screen_error(field));
                        continue;
                    };
                    if operation.is_empty() {
                        field_errors.insert(field.clone(), screen_error(field));
                    }
                    for name in operation.keys() {
                        if !allows(field, name) {
                            field_errors.insert(field.clone(), screen_error(field));
                        }
                    }
                }
            }
        }
        if !field_errors.is_empty() {
            return Err(UpdateError::Fields(field_errors));
        }
        if let Some(updates) = body.get("update").and_then(Value::as_object) {
            let rejected: BTreeMap<String, String> = updates
                .keys()
                .filter(|field| self.reject_update_fields.contains(*field))
                .map(|field| (field.clone(), screen_error(field)))
                .collect();
            if !rejected.is_empty() {
                return Err(UpdateError::Fields(rejected));
            }
        }
        let reporter_id = current.reporter_id.clone();
        let approvers_field = self.approvers_field();
        let participants_field = self.request_participants_field();
        let second_approvers = self.second_approvers_field && !self.picker_approvers;
        let reporter_error = |field_id: &str| {
            UpdateError::Fields(BTreeMap::from([(
                field_id.to_string(),
                "Reporter was removed from request participants, due to a Jira Service Management API restriction"
                    .to_string(),
            )]))
        };
        let mut changes: Vec<ChangeItem> = Vec::new();

        if let Some(operations) = body.pointer("/update/labels").and_then(Value::as_array) {
            let original = current.labels.clone();
            for operation in operations {
                if let Some(add) = operation.get("add").and_then(Value::as_str) {
                    if !current.labels.iter().any(|label| label == add) {
                        current.labels.push(add.to_string());
                    }
                } else if let Some(remove) = operation.get("remove").and_then(Value::as_str) {
                    current.labels.retain(|label| label != remove);
                } else {
                    return Err("Unsupported labels update operation.".into());
                }
            }
            if current.labels != original {
                changes.push(ChangeItem {
                    field: "labels".into(),
                    from: Some(original.join(" ")),
                    from_string: Some(original.join(" ")),
                    to: Some(current.labels.join(" ")),
                    to_string: Some(current.labels.join(" ")),
                });
            }
        }

        if let Some(priority) = body.pointer("/fields/priority").filter(|value| !value.is_null()) {
            let name = priority.get("name").and_then(Value::as_str);
            let id = priority.get("id").and_then(Value::as_str);
            let Some(resolved) = self.priority_lookup(name, id).cloned() else {
                return Err("Priority does not exist.".into());
            };
            let old = current
                .priority_id
                .as_deref()
                .and_then(|priority_id| self.priority_def(priority_id))
                .cloned();
            if current.priority_id.as_deref() != Some(resolved.id.as_str()) {
                changes.push(ChangeItem {
                    field: "priority".into(),
                    from: old.as_ref().map(|p| p.id.clone()),
                    from_string: old.as_ref().map(|p| p.name.clone()),
                    to: Some(resolved.id.clone()),
                    to_string: Some(resolved.name.clone()),
                });
                current.priority_id = Some(resolved.id);
            }
        }

        if let Some(raw_resolution) = body.pointer("/fields/resolution") {
            let next = if raw_resolution.is_null() {
                None
            } else {
                let Some(found) = self.resolution_by_id_or_name(raw_resolution) else {
                    return Err("Resolution does not exist.".into());
                };
                Some((found.id, found.name))
            };
            if current.resolution != next {
                changes.push(ChangeItem {
                    field: "resolution".into(),
                    from: current.resolution.as_ref().map(|(id, _)| id.clone()),
                    from_string: current.resolution.as_ref().map(|(_, name)| name.clone()),
                    to: next.as_ref().map(|(id, _)| id.clone()),
                    to_string: next.as_ref().map(|(_, name)| name.clone()),
                });
                current.resolution = next;
            }
        }

        if let Some(raw_reporter) = body.pointer("/fields/reporter").filter(|value| !value.is_null()) {
            let Some(account_id) = raw_reporter.get("accountId").and_then(Value::as_str) else {
                return Err("Reporter needs an accountId.".into());
            };
            if !self.users.contains_key(account_id) {
                return Err(format!("User '{account_id}' does not exist.").into());
            }
            if current.reporter_id != account_id {
                let from_string = self.user(&current.reporter_id).map(|user| user.display_name.clone());
                let to_string = self.user(account_id).map(|user| user.display_name.clone());
                changes.push(ChangeItem {
                    field: "reporter".into(),
                    from: Some(current.reporter_id.clone()),
                    from_string,
                    to: Some(account_id.to_string()),
                    to_string,
                });
                current.reporter_id = account_id.to_string();
            }
        }

        let resolve_options = |raw: &Value, available: &[(String, String)], field: &str| {
            if raw.is_null() {
                return Ok(Vec::new());
            }
            let Some(items) = raw.as_array() else {
                return Err(format!("{field} must be a list."));
            };
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let id = item.get("id").and_then(Value::as_str);
                let name = item.get("name").and_then(Value::as_str);
                let found = available
                    .iter()
                    .find(|(candidate_id, candidate_name)| {
                        id.is_some_and(|id| id == candidate_id)
                            || name.is_some_and(|name| name.eq_ignore_ascii_case(candidate_name))
                    })
                    .ok_or_else(|| format!("{field} value does not exist."))?;
                if !out.contains(found) {
                    out.push(found.clone());
                }
            }
            Ok(out)
        };

        if let Some(raw_components) = body.pointer("/fields/components") {
            let available = project_components(&current.project_key);
            let next = resolve_options(raw_components, &available, "Component")?;
            if current.components != next {
                let names = |items: &[(String, String)]| {
                    items.iter().map(|(_, name)| name.as_str()).collect::<Vec<_>>().join(", ")
                };
                changes.push(ChangeItem {
                    field: "components".into(),
                    from: Some(
                        current.components.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>().join(","),
                    ),
                    from_string: Some(names(&current.components)),
                    to: Some(next.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>().join(",")),
                    to_string: Some(names(&next)),
                });
                current.components = next;
            }
        }

        if let Some(raw_versions) = body.pointer("/fields/fixVersions") {
            let available = project_versions(&current.project_key);
            let next = resolve_options(raw_versions, &available, "Fix version")?;
            if current.fix_versions != next {
                let names = |items: &[(String, String)]| {
                    items.iter().map(|(_, name)| name.as_str()).collect::<Vec<_>>().join(", ")
                };
                changes.push(ChangeItem {
                    field: "fixVersions".into(),
                    from: Some(
                        current.fix_versions.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>().join(","),
                    ),
                    from_string: Some(names(&current.fix_versions)),
                    to: Some(next.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>().join(",")),
                    to_string: Some(names(&next)),
                });
                current.fix_versions = next;
            }
        }

        if let Some(raw_due_date) = body.pointer("/fields/duedate") {
            let next = match raw_due_date {
                Value::Null => None,
                Value::String(value) => {
                    if crate::time::parse_date(value).is_none() {
                        return Err("Due date must be a valid date (YYYY-MM-DD).".into());
                    }
                    Some(value.trim().to_string())
                }
                _ => return Err("Due date must be a date string or null.".into()),
            };
            if current.due_date != next {
                changes.push(ChangeItem {
                    field: "duedate".into(),
                    from: current.due_date.clone(),
                    from_string: current.due_date.clone(),
                    to: next.clone(),
                    to_string: next.clone(),
                });
                current.due_date = next;
            }
        }

        if let Some(fields) = body.get("fields").and_then(Value::as_object) {
            for (field_id, raw) in fields {
                let Some(def) = generic_field_def(field_id) else {
                    continue;
                };
                let next = validate_generic_field(def, raw)
                    .map_err(|message| custom_field_error(field_id, message))?;
                let previous = current.custom_fields.get(field_id).cloned().unwrap_or(Value::Null);
                if previous != next {
                    changes.push(ChangeItem {
                        field: def.name.into(),
                        from: None,
                        from_string: generic_display_value(&previous),
                        to: None,
                        to_string: generic_display_value(&next),
                    });
                    if next.is_null() {
                        current.custom_fields.remove(field_id);
                    } else {
                        current.custom_fields.insert(field_id.clone(), next);
                    }
                }
            }
        }

        if let Some(updates) = body.get("update").and_then(Value::as_object) {
            for (field_id, raw_ops) in updates {
                let Some(def) = generic_field_def(field_id) else {
                    continue;
                };
                let Some(ops) = raw_ops.as_array() else {
                    return Err(custom_field_error(
                        field_id,
                        format!("{} update operations must be a list.", def.name),
                    ));
                };
                let previous = current.custom_fields.get(field_id).cloned().unwrap_or(Value::Null);
                let next = apply_generic_update(def, &previous, ops)
                    .map_err(|message| custom_field_error(field_id, message))?;
                if previous != next {
                    changes.push(ChangeItem {
                        field: def.name.into(),
                        from: None,
                        from_string: generic_display_value(&previous),
                        to: None,
                        to_string: generic_display_value(&next),
                    });
                    if next.is_null() {
                        current.custom_fields.remove(field_id);
                    } else {
                        current.custom_fields.insert(field_id.clone(), next);
                    }
                }
            }
        }

        if let Some(fields) = body.get("fields").and_then(Value::as_object) {
            for (field_id, raw) in fields {
                let multi = match field_id.as_str() {
                    id if id == approvers_field
                        || (second_approvers && id == SECOND_APPROVERS_FIELD)
                        || id == participants_field
                        || id == REVIEWERS_FIELD =>
                    {
                        true
                    }
                    REVIEWER_FIELD => false,
                    _ => continue,
                };
                let editable = field_id == participants_field
                    || (second_approvers && field_id == SECOND_APPROVERS_FIELD)
                    || self
                        .editable_user_fields(&current.project_key)
                        .iter()
                        .any(|(key, _)| *key == field_id.as_str());
                if !editable {
                    return Err(format!("Field '{field_id}' cannot be set on this issue.").into());
                }
                let field_name = if field_id == approvers_field
                    || (second_approvers && field_id == SECOND_APPROVERS_FIELD)
                {
                    "Approvers"
                } else if field_id == participants_field {
                    "Request participants"
                } else if field_id == REVIEWERS_FIELD {
                    "Reviewers"
                } else {
                    "Reviewer"
                };
                let account_ids = self.parse_user_value(raw, field_name, multi)?;
                let previous = if field_id == participants_field {
                    current.participant_ids.clone()
                } else {
                    current.custom_user_fields.get(field_id).cloned().unwrap_or_default()
                };
                if field_id == participants_field
                    && !previous.contains(&reporter_id)
                    && account_ids.contains(&reporter_id)
                {
                    return Err(reporter_error(field_id));
                }
                if previous != account_ids {
                    let names = |ids: &[String]| {
                        ids.iter()
                            .filter_map(|id| self.user(id).map(|user| user.display_name.clone()))
                            .collect::<Vec<_>>()
                            .join(", ")
                    };
                    let from_string = names(&previous);
                    let to_string = names(&account_ids);
                    changes.push(ChangeItem {
                        field: field_id.clone(),
                        from: Some(previous.join(",")),
                        from_string: Some(from_string),
                        to: Some(account_ids.join(",")),
                        to_string: Some(to_string),
                    });
                    if field_id == participants_field {
                        current.participant_ids = account_ids;
                    } else {
                        current.custom_user_fields.insert(field_id.clone(), account_ids);
                    }
                }
            }
        }

        if let Some(updates) = body.get("update").and_then(Value::as_object) {
            for (field_id, raw_ops) in updates {
                let multi = match field_id.as_str() {
                    id if id == approvers_field
                        || (second_approvers && id == SECOND_APPROVERS_FIELD)
                        || id == participants_field
                        || id == REVIEWERS_FIELD =>
                    {
                        true
                    }
                    REVIEWER_FIELD => false,
                    _ => continue,
                };
                let editable = field_id == participants_field
                    || (second_approvers && field_id == SECOND_APPROVERS_FIELD)
                    || self
                        .editable_user_fields(&current.project_key)
                        .iter()
                        .any(|(key, _)| *key == field_id.as_str());
                if !editable {
                    return Err(format!("Field '{field_id}' cannot be set on this issue.").into());
                }
                let field_name = if field_id == approvers_field
                    || (second_approvers && field_id == SECOND_APPROVERS_FIELD)
                {
                    "Approvers"
                } else if field_id == participants_field {
                    "Request participants"
                } else if field_id == REVIEWERS_FIELD {
                    "Reviewers"
                } else {
                    "Reviewer"
                };
                let Some(ops) = raw_ops.as_array() else {
                    return Err(UpdateError::from(format!("{field_name} update operations must be a list.")));
                };
                let previous = if field_id == participants_field {
                    current.participant_ids.clone()
                } else {
                    current.custom_user_fields.get(field_id).cloned().unwrap_or_default()
                };
                let mut next = previous.clone();
                for op in ops {
                    let Some(op) = op.as_object() else {
                        return Err(UpdateError::from(format!(
                            "{field_name} update operation is not valid."
                        )));
                    };
                    for (verb, value) in op {
                        match verb.as_str() {
                            "add" => {
                                let id = self.parse_single_user(value, field_name)?;
                                if !next.contains(&id) {
                                    next.push(id);
                                }
                            }
                            "remove" => {
                                let gone = self.parse_single_user(value, field_name)?;
                                next.retain(|id| *id != gone);
                            }
                            "set" => next = self.parse_user_value(value, field_name, multi)?,
                            _ => {
                                return Err(UpdateError::from(format!(
                                    "Unsupported operation for {field_name}."
                                )));
                            }
                        }
                    }
                }
                if field_id == participants_field
                    && !previous.contains(&reporter_id)
                    && next.contains(&reporter_id)
                {
                    return Err(reporter_error(field_id));
                }
                if previous != next {
                    let names = |ids: &[String]| {
                        ids.iter()
                            .filter_map(|id| self.user(id).map(|user| user.display_name.clone()))
                            .collect::<Vec<_>>()
                            .join(", ")
                    };
                    let from_string = names(&previous);
                    let to_string = names(&next);
                    changes.push(ChangeItem {
                        field: field_id.clone(),
                        from: Some(previous.join(",")),
                        from_string: Some(from_string),
                        to: Some(next.join(",")),
                        to_string: Some(to_string),
                    });
                    if field_id == participants_field {
                        current.participant_ids = next;
                    } else {
                        current.custom_user_fields.insert(field_id.clone(), next);
                    }
                }
            }
        }

        if let Some(labels) = body.pointer("/fields/labels").and_then(Value::as_array) {
            let new_labels: Vec<String> =
                labels.iter().filter_map(Value::as_str).map(ToString::to_string).collect();
            if new_labels != current.labels {
                changes.push(ChangeItem {
                    field: "labels".into(),
                    from: Some(current.labels.join(" ")),
                    from_string: Some(current.labels.join(" ")),
                    to: Some(new_labels.join(" ")),
                    to_string: Some(new_labels.join(" ")),
                });
                current.labels = new_labels;
            }
        }

        if let Some(summary) = body.pointer("/fields/summary").and_then(Value::as_str)
            && summary != current.summary
        {
            changes.push(ChangeItem {
                field: "summary".into(),
                from: Some(current.summary.clone()),
                from_string: Some(current.summary.clone()),
                to: Some(summary.to_string()),
                to_string: Some(summary.to_string()),
            });
            current.summary = summary.to_string();
        }

        // Components, fix versions, due date and reporter were applied above;
        // skip them in the custom user field loop.
        current.updated = now;
        self.issues.insert(key_upper.clone(), current);
        for change in changes {
            self.push_changelog(&key_upper, ME_ID, now, vec![change]);
        }
        Ok(())
    }

    /// Applies `PUT /rest/api/3/issue/{key}/assignee`.
    pub(crate) fn assign_issue(&mut self, key: &str, account_id: Option<&str>) -> Result<(), String> {
        let key_upper = key.to_ascii_uppercase();
        let now = self.now;
        let Some(issue) = self.issues.get(&key_upper).cloned() else {
            return Err("Issue does not exist or you do not have permission to see it.".into());
        };
        if let Some(account_id) = account_id
            && !self.users.contains_key(account_id)
        {
            return Err(format!("User '{account_id}' does not exist."));
        }
        if issue.assignee_id.as_deref() != account_id {
            let old = issue.assignee_id.as_deref().and_then(|id| self.user(id));
            let new = account_id.and_then(|id| self.user(id));
            let item = ChangeItem {
                field: "assignee".into(),
                from: old.map(|user| user.account_id.clone()),
                from_string: old.map(|user| user.display_name.clone()),
                to: new.map(|user| user.account_id.clone()),
                to_string: new.map(|user| user.display_name.clone()),
            };
            self.push_changelog(&key_upper, ME_ID, now, vec![item]);
        }
        if let Some(issue) = self.issues.get_mut(&key_upper) {
            issue.assignee_id = account_id.map(ToString::to_string);
            issue.updated = now;
        }
        Ok(())
    }

    /// Finds issues matching a parsed JQL query, ordered by the query's ORDER BY.
    pub(crate) fn matching_issues(&self, query: &Query) -> Vec<&Issue> {
        let mut matched: Vec<&Issue> =
            self.issues.values().filter(|issue| crate::jql::matches(self, issue, &query.clauses)).collect();
        crate::jql::sort_issues(self, &mut matched, &query.order);
        matched
    }

    /// Adds a Tempo worklog at the current mock time.
    pub(crate) fn create_worklog(&mut self, worklog: NewWorklog) -> Result<Worklog, String> {
        if !self.issue_ids.contains_key(&worklog.issue_id) {
            return Err(format!("Issue with id {} does not exist.", worklog.issue_id));
        }
        if worklog.time_spent_seconds == 0 {
            return Err("timeSpentSeconds must be greater than 0".into());
        }
        let id = self.next_worklog_id;
        self.next_worklog_id += 1;
        let now = self.now;
        let worklog = Worklog {
            id,
            issue_id: worklog.issue_id,
            author_account_id: worklog.author_account_id,
            start_date: worklog.start_date,
            start_time: worklog.start_time,
            time_spent_seconds: worklog.time_spent_seconds,
            description: worklog.description,
            created_at: now,
            updated_at: now,
        };
        self.worklogs.insert(id, worklog.clone());
        Ok(worklog)
    }
}

/// Validated input for creating or updating a Tempo worklog.
#[derive(Debug, Clone)]
pub(crate) struct NewWorklog {
    pub issue_id: u64,
    pub time_spent_seconds: u64,
    pub start_date: String,
    pub start_time: String,
    pub description: String,
    pub author_account_id: String,
}
