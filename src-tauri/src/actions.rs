//! Quick action presets and pots: storage, read-only lookups for the preset
//! editor, planning and running presets against Jira, and Undo.
//!
//! Every Jira write happens only from an explicit user action: running a
//! preset from the Send menu or a pot, or pressing Undo. Non-idempotent
//! writes (comments and transitions) are never retried on 5xx or network
//! errors; the client's `RetryPolicy::Never` enforces that.

use std::collections::BTreeMap;
use std::sync::PoisonError;
use std::sync::atomic::{AtomicU64, Ordering};

use quay_core::actions::{
    BuiltPlan, FieldWrite, NamedChoice, PersonFact, PlannedStep, QuickActionChange, QuickActionInput,
    QuickActionPlan, QuickActionPreset, QuickActions, StepOutcome, TicketFacts, TransitionWrite, WriteOp,
    default_quick_actions, migrate_quick_actions, plan_preset, validate_quick_actions,
};
use quay_core::{Issue, Priority, Status, UserRef};
use quay_jira::{JiraClient, JiraError};
use serde::Serialize;
use serde_json::{Map, Value, json};
use specta::Type;
use tauri::{AppHandle, State};

use crate::error::{CommandError, CommandResult};
use crate::state::{AppState, Connection, SETTINGS, TauriSink, jira_error};
use crate::sync::{SyncSink, now_ms};
use crate::ticket::{INTERNAL_NOTE_REFUSED, Ticket, TicketClient};

const KEY_QUICK_ACTIONS: &str = "quickActions";
const UNDO_TTL_MS: i64 = 10 * 60 * 1000;
const UNDO_CAP: usize = 32;

static NEXT_UNDO: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
struct UndoUserField {
    field_id: String,
    multi: bool,
    previous_account_ids: Vec<String>,
    written_account_ids: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct UndoEntry {
    key: String,
    comment_added: bool,
    previous_status: Option<String>,
    previous_assignee: Option<Option<String>>,
    previous_priority: Option<Priority>,
    /// `Some(None)` means the issue had no resolution before the run.
    previous_resolution: Option<Option<NamedChoice>>,
    added_labels: Vec<String>,
    user_fields: Vec<UndoUserField>,
}

impl UndoEntry {
    fn new(key: &str) -> Self {
        Self { key: key.to_owned(), ..Self::default() }
    }
}

/// Bounded, in-memory undo history for recent quick action runs.
#[derive(Debug, Default)]
pub struct UndoStore {
    entries: Vec<(String, i64, UndoEntry)>,
}

impl UndoStore {
    fn prune(&mut self, now: i64) {
        self.entries.retain(|(_, created, _)| now - *created <= UNDO_TTL_MS);
    }

    fn insert(&mut self, token: String, entry: UndoEntry, now: i64) {
        self.prune(now);
        while self.entries.len() >= UNDO_CAP {
            self.entries.remove(0);
        }
        self.entries.push((token, now, entry));
    }

    fn take(&mut self, token: &str, key: &str, now: i64) -> Option<UndoEntry> {
        self.prune(now);
        let index = self
            .entries
            .iter()
            .position(|(stored, _, entry)| stored == token && entry.key.eq_ignore_ascii_case(key));
        index.map(|index| self.entries.remove(index).2)
    }
}

// ---- Wire results ----------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ChangeStatus {
    Applied,
    Skipped,
    Failed,
    NotRun,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ChangeResult {
    pub change: QuickActionChange,
    pub status: ChangeStatus,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CommentResult {
    pub added: bool,
    pub public: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct QuickActionResult {
    pub ticket_key: String,
    pub preset_id: String,
    pub preset_name: String,
    pub comment: Option<CommentResult>,
    pub steps: Vec<ChangeResult>,
    pub failed: Option<String>,
    pub undo_token: Option<String>,
    pub ticket: Option<Ticket>,
}

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UndoResult {
    pub ticket_key: String,
    pub restored: Vec<String>,
    pub skipped: Vec<String>,
    pub failed: Option<String>,
    pub comment_kept: bool,
    pub ticket: Option<Ticket>,
}

// ---- Storage ---------------------------------------------------------------

async fn load_quick_actions(state: &AppState) -> CommandResult<QuickActions> {
    let saved: Option<Value> = state.db(|store| store.get_kv(SETTINGS, KEY_QUICK_ACTIONS)).await?;
    match saved {
        Some(value) => {
            let stored_version = value.get("version").and_then(Value::as_u64).unwrap_or(1);
            let migrated = migrate_quick_actions(value).map_err(CommandError::Invalid)?;
            if stored_version < u64::from(quay_core::actions::QUICK_ACTIONS_VERSION) {
                let to_store = migrated.clone();
                state.db(move |store| store.set_kv(SETTINGS, KEY_QUICK_ACTIONS, &to_store)).await?;
            }
            Ok(migrated)
        }
        None => {
            let defaults = default_quick_actions();
            let to_store = defaults.clone();
            state.db(move |store| store.set_kv(SETTINGS, KEY_QUICK_ACTIONS, &to_store)).await?;
            Ok(defaults)
        }
    }
}

/// Every quick action preset. Seeds the defaults on first run.
#[tauri::command]
pub async fn quick_actions(state: State<'_, AppState>) -> CommandResult<QuickActions> {
    load_quick_actions(state.inner()).await
}

/// Validates and stores the presets, returning the normalised list.
#[tauri::command]
pub async fn save_quick_actions(
    state: State<'_, AppState>,
    data: QuickActions,
) -> CommandResult<QuickActions> {
    let checked = validate_quick_actions(&data).map_err(CommandError::Invalid)?;
    let to_store = checked.clone();
    state.db(move |store| store.set_kv(SETTINGS, KEY_QUICK_ACTIONS, &to_store)).await?;
    Ok(checked)
}

async fn find_preset(state: &AppState, preset_id: &str) -> CommandResult<QuickActionPreset> {
    let data = load_quick_actions(state).await?;
    data.presets
        .into_iter()
        .find(|preset| preset.id == preset_id)
        .ok_or_else(|| CommandError::Invalid("That preset no longer exists".into()))
}

// ---- Read-only lookups for the preset editor -------------------------------

/// Statuses from the user's account, deduped by name. With Space keys, only
/// statuses in those Spaces' workflows.
#[tauri::command]
pub async fn quick_action_statuses(
    state: State<'_, AppState>,
    space_keys: Vec<String>,
) -> CommandResult<Vec<Status>> {
    let (_, client) = state.live_session().await?;
    client.statuses(&space_keys).await.map_err(jira_error)
}

/// Active Atlassian people matching `query`, optionally narrowed to Spaces.
#[tauri::command]
pub async fn quick_action_people(
    state: State<'_, AppState>,
    query: String,
    space_keys: Vec<String>,
) -> CommandResult<Vec<UserRef>> {
    let (_, client) = state.live_session().await?;
    client.search_users(&query, &space_keys).await.map_err(jira_error)
}

/// Every priority in the user's account.
#[tauri::command]
pub async fn quick_action_priorities(state: State<'_, AppState>) -> CommandResult<Vec<Priority>> {
    let (_, client) = state.live_session().await?;
    client.all_priorities().await.map_err(jira_error)
}

/// Every resolution in the user's account.
#[tauri::command]
pub async fn quick_action_resolutions(state: State<'_, AppState>) -> CommandResult<Vec<NamedChoice>> {
    let (_, client) = state.live_session().await?;
    client.resolutions().await.map_err(jira_error)
}

/// User-type custom fields in the user's account (single and multi user).
#[tauri::command]
pub async fn quick_action_user_fields(
    state: State<'_, AppState>,
) -> CommandResult<Vec<quay_core::actions::CustomUserField>> {
    let (_, client) = state.live_session().await?;
    client.user_fields().await.map_err(jira_error)
}

// ---- Facts and planning ----------------------------------------------------

async fn gather_facts(ctx: &TicketClient, key: &str) -> CommandResult<(TicketFacts, Issue)> {
    let key = key.trim().to_ascii_uppercase();
    let connection: Connection = ctx.connection.clone();
    let client: JiraClient = ctx.client.clone();
    let issue = client
        .issue(&key)
        .await
        .map_err(jira_error)?
        .ok_or_else(|| CommandError::Invalid("The ticket no longer exists".into()))?;
    let transitions = client.transitions(&key).await.map_err(jira_error)?;
    let editmeta = client.editmeta(&key).await.map_err(jira_error)?;
    let approvers_ids = client.approvers_fields().await.map_err(jira_error)?;
    let approvers_field_key = crate::ticket::approvers_field_key_for(&editmeta, &approvers_ids);
    let user_fields = client.user_fields().await.map_err(jira_error)?;
    let resolutions = client.resolutions().await.map_err(jira_error)?;
    let spaces = ctx.db(|store| store.list_spaces()).await?;
    let space_key = issue.space_key.clone();
    let space = spaces.iter().find(|space| space.key.eq_ignore_ascii_case(&space_key));
    let space_name = space.map_or_else(|| space_key.clone(), |space| space.name.clone());
    let is_service_desk = space.is_some_and(|space| space.service_desk_id.is_some());
    let facts = TicketFacts {
        key: issue.key.clone(),
        space_key,
        space_name,
        status_name: issue.status.name.clone(),
        // Service Management tickets take public replies and internal notes
        // even when an older issue has no request type.
        is_request: is_service_desk || issue.request_type.is_some(),
        me_account_id: connection.account_id,
        me_display_name: connection.display_name,
        current_assignee: issue.assignee.as_ref().map(|user| PersonFact {
            account_id: user.account_id.clone(),
            display_name: user.display_name.clone(),
        }),
        current_priority: issue.priority.as_ref().map(|priority| priority.name.clone()),
        current_resolution: issue.resolution.clone(),
        current_labels: issue.labels.clone(),
        transitions: transitions
            .into_iter()
            .map(|transition| quay_core::actions::TransitionFact {
                id: transition.id,
                name: transition.name,
                to_name: transition.to.name,
                fields: transition
                    .fields
                    .into_iter()
                    .map(|field| quay_core::actions::TransitionFieldFact {
                        key: field.key,
                        name: field.name,
                        required: field.required,
                        has_default: field.has_default,
                        schema_type: field.schema_type,
                        schema_items: field.schema_items,
                        allowed_values: field.allowed_values,
                    })
                    .collect(),
            })
            .collect(),
        editable: editmeta
            .fields
            .into_iter()
            .map(|field| quay_core::actions::EditableFieldFact {
                key: field.key,
                name: field.name,
                schema_type: field.schema_type,
                schema_items: field.schema_items,
                allowed_values: field.allowed_values,
            })
            .collect(),
        user_fields,
        approvers_field_key,
        resolutions,
    };
    Ok((facts, issue))
}

/// Plans a preset against one ticket using reads only. No writes are sent.
#[tauri::command]
pub async fn plan_quick_action(
    state: State<'_, AppState>,
    key: String,
    preset_id: String,
) -> CommandResult<QuickActionPlan> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let preset = find_preset(state.inner(), &preset_id).await?;
    let (facts, _) = gather_facts(&ctx, &key).await?;
    let built =
        plan_preset(&preset, &facts, &QuickActionInput::default(), quay_core::actions::PlanPurpose::Preview);
    Ok(built.view)
}

// ---- Running ---------------------------------------------------------------

fn error_text(error: &CommandError) -> String {
    match error {
        CommandError::Invalid(message)
        | CommandError::Network(message)
        | CommandError::Auth(message)
        | CommandError::Storage(message)
        | CommandError::Keychain(message)
        | CommandError::Ai(message) => message.clone(),
        CommandError::NotConnected => "Not connected".into(),
    }
}

fn jira_text(error: JiraError) -> String {
    error_text(&jira_error(error))
}

fn previous_account_ids(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| item.get("accountId").and_then(Value::as_str).map(str::to_owned))
            .collect(),
        Some(Value::Object(_)) => value
            .and_then(|object| object.get("accountId"))
            .and_then(Value::as_str)
            .map(|id| vec![id.to_owned()])
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn previous_resolution(fields: &Map<String, Value>) -> Option<NamedChoice> {
    let value = fields.get("resolution")?;
    if value.is_null() {
        return None;
    }
    Some(NamedChoice {
        id: value.get("id").and_then(Value::as_str).unwrap_or_default().to_owned(),
        name: value.get("name").and_then(Value::as_str).unwrap_or_default().to_owned(),
    })
}

fn user_field_json(account_ids: &[String], multi: bool) -> Value {
    if multi {
        Value::Array(account_ids.iter().map(|id| json!({ "accountId": id })).collect())
    } else {
        account_ids.first().map_or(Value::Null, |id| json!({ "accountId": id }))
    }
}

fn field_value_json(value: &FieldWrite) -> Value {
    match value {
        FieldWrite::Priority { id, name } => {
            if id.trim().is_empty() {
                json!({ "name": name })
            } else {
                json!({ "id": id })
            }
        }
        FieldWrite::Resolution { id, name } => {
            if id.trim().is_empty() {
                json!({ "name": name })
            } else {
                json!({ "id": id })
            }
        }
        FieldWrite::User { account_ids, multi } => user_field_json(account_ids, *multi),
    }
}

fn transition_value_json(value: &TransitionWrite) -> Value {
    match value {
        TransitionWrite::Resolution { id, name } => {
            if id.trim().is_empty() {
                json!({ "name": name })
            } else {
                json!({ "id": id })
            }
        }
        TransitionWrite::Option { id, name } => {
            if id.trim().is_empty() {
                json!({ "value": name })
            } else {
                json!({ "id": id })
            }
        }
        TransitionWrite::User { account_ids, multi } => user_field_json(account_ids, *multi),
        TransitionWrite::Text { text } => Value::String(text.clone()),
    }
}

fn transition_fields_json(fields: &[(String, TransitionWrite)]) -> Map<String, Value> {
    let mut map = Map::new();
    for (key, value) in fields {
        map.insert(key.clone(), transition_value_json(value));
    }
    map
}

fn build_fields_body(fields: &BTreeMap<String, FieldWrite>, add_labels: &[String]) -> Value {
    let mut body = Map::new();
    if !fields.is_empty() {
        let mut values = Map::new();
        for (key, value) in fields {
            values.insert(key.clone(), field_value_json(value));
        }
        body.insert("fields".into(), Value::Object(values));
    }
    if !add_labels.is_empty() {
        let ops: Vec<Value> = add_labels.iter().map(|label| json!({ "add": label })).collect();
        body.insert("update".into(), json!({ "labels": ops }));
    }
    Value::Object(body)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum WriteState {
    Ok,
    Failed(String),
    NotRun,
}

struct RunExecution {
    comment: Option<CommentResult>,
    steps: Vec<ChangeResult>,
    failed: Option<String>,
    undo: Option<UndoEntry>,
    ticket: Option<Ticket>,
}

fn op_index<F: Fn(&WriteOp) -> bool>(writes: &[WriteOp], predicate: F) -> Option<usize> {
    writes.iter().position(predicate)
}

fn op_outcome(states: &[WriteState], index: Option<usize>, summary: &str) -> (ChangeStatus, String) {
    match index.and_then(|index| states.get(index)) {
        Some(WriteState::Ok) | None => (ChangeStatus::Applied, summary.to_owned()),
        Some(WriteState::Failed(message)) => (ChangeStatus::Failed, message.clone()),
        Some(WriteState::NotRun) => (ChangeStatus::NotRun, "Not reached".into()),
    }
}

fn plan_step_result(step: &PlannedStep, writes: &[WriteOp], states: &[WriteState]) -> ChangeResult {
    match &step.outcome {
        StepOutcome::Skip { reason } | StepOutcome::Blocked { reason } => ChangeResult {
            change: step.change.clone(),
            status: ChangeStatus::Skipped,
            message: reason.clone(),
        },
        StepOutcome::Ask { label, .. } => ChangeResult {
            change: step.change.clone(),
            status: ChangeStatus::NotRun,
            message: format!("Pick a person for {label}"),
        },
        StepOutcome::NeedFields { fields, .. } => ChangeResult {
            change: step.change.clone(),
            status: ChangeStatus::NotRun,
            message: format!(
                "Needs more fields in Jira: {}",
                fields.iter().map(|field| field.name.as_str()).collect::<Vec<_>>().join(", ")
            ),
        },
        StepOutcome::Apply { summary } => {
            let comment_index = op_index(writes, |op| matches!(op, WriteOp::Comment { .. }));
            let fields_index = op_index(writes, |op| matches!(op, WriteOp::Fields { .. }));
            let assign_index = op_index(writes, |op| matches!(op, WriteOp::Assign { .. }));
            let transition_index = op_index(writes, |op| matches!(op, WriteOp::Transition { .. }));
            let resolution_index = writes
                .iter()
                .position(|op| match op {
                    WriteOp::Fields { fields, .. } => fields.contains_key("resolution"),
                    _ => false,
                })
                .or_else(|| {
                    writes.iter().position(|op| match op {
                        WriteOp::Transition { fields, .. } => fields
                            .iter()
                            .any(|(_, value)| matches!(value, TransitionWrite::Resolution { .. })),
                        _ => false,
                    })
                });
            let (status, message) = match &step.change {
                QuickActionChange::ReplyType { .. } => match comment_index.and_then(|i| states.get(i)) {
                    Some(WriteState::Ok) | None => (ChangeStatus::Applied, summary.clone()),
                    Some(WriteState::Failed(_)) => (ChangeStatus::NotRun, "The reply wasn't sent".into()),
                    Some(WriteState::NotRun) => (ChangeStatus::NotRun, "The reply wasn't sent".into()),
                },
                QuickActionChange::Status { .. } => op_outcome(states, transition_index, summary),
                QuickActionChange::Assignee { .. } => op_outcome(states, assign_index, summary),
                QuickActionChange::Priority { .. }
                | QuickActionChange::Label { .. }
                | QuickActionChange::UserField { .. } => op_outcome(states, fields_index, summary),
                QuickActionChange::Resolution { .. } => op_outcome(states, resolution_index, summary),
            };
            ChangeResult { change: step.change.clone(), status, message }
        }
    }
}

/// Field ids for Service Management Request participants and Approvers on
/// this site. Quick actions touching these fields take the same per-ticket
/// lock and one-shot PUT path as sidebar people edits.
async fn people_field_ids(client: &JiraClient) -> Vec<String> {
    let mut ids = Vec::new();
    if let Ok(mut fields) = client.request_participants_fields().await {
        ids.append(&mut fields);
    }
    if let Ok(mut fields) = client.approvers_fields().await {
        ids.append(&mut fields);
    }
    ids
}

async fn execute_run(
    ctx: &TicketClient,
    facts: &TicketFacts,
    issue: &Issue,
    plan: &BuiltPlan,
    sink: &dyn SyncSink,
) -> CommandResult<RunExecution> {
    let client = ctx.client.clone();
    let key = issue.key.clone();
    let people_ids = people_field_ids(&client).await;
    let touches_people = plan.writes.iter().any(|op| {
        matches!(op, WriteOp::Fields { fields, .. }
            if fields.keys().any(|field| people_ids.contains(field)))
    });
    let _guard = if touches_people { Some(ctx.lock_writes(&key).await) } else { None };

    // Previous values for Undo, fetched before any write.
    let mut extra_fields: Vec<String> = Vec::new();
    for op in &plan.writes {
        match op {
            WriteOp::Fields { fields, .. } => {
                for field in fields.keys() {
                    if field != "priority" && !extra_fields.contains(field) {
                        extra_fields.push(field.clone());
                    }
                }
            }
            WriteOp::Transition { .. } if !extra_fields.iter().any(|field| field == "resolution") => {
                extra_fields.push("resolution".into());
            }
            _ => {}
        }
    }
    let raw_fields = if extra_fields.is_empty() {
        Map::new()
    } else {
        client.issue_field_values(&key, &extra_fields).await.map_err(jira_error)?
    };
    let previous_res = previous_resolution(&raw_fields);

    let mut undo = UndoEntry::new(&key);
    let mut states: Vec<WriteState> = vec![WriteState::NotRun; plan.writes.len()];
    let mut comment: Option<CommentResult> = None;
    let mut failed: Option<String> = None;

    for (index, op) in plan.writes.iter().enumerate() {
        match op {
            WriteOp::Comment { body, adf, public } => {
                // A cached "Service Management" is trusted. Anything else is
                // confirmed with Jira before an internal note, which is refused
                // rather than sent where Jira would make it public.
                let service_desk = facts.is_request
                    || (!*public && ctx.space_is_service_desk(&issue.space_key, true).await.unwrap_or(false));
                let prepared = match adf {
                    Some(raw) => match quay_jira::adf::parse_document(raw) {
                        Ok(doc) if quay_jira::adf::to_text(&doc).trim().is_empty() => {
                            Some(Err("Write something first".to_owned()))
                        }
                        Ok(doc) => Some(Ok(doc)),
                        Err(message) => Some(Err(message)),
                    },
                    None => None,
                };
                let result: Result<(), String> = match prepared {
                    _ if !*public && !service_desk => Err(INTERNAL_NOTE_REFUSED.to_owned()),
                    Some(Ok(doc)) => {
                        let sent = if service_desk {
                            client.add_request_comment_adf(&key, &doc, *public).await
                        } else {
                            client.add_issue_comment(&key, &doc).await
                        };
                        sent.map_err(|error| format!("Couldn't send the reply: {}", jira_text(error)))
                    }
                    Some(Err(message)) => Err(format!("Couldn't send the reply: {message}")),
                    None => {
                        let sent = if service_desk && issue.request_type.is_some() {
                            client.add_request_comment(&key, body, *public).await
                        } else if service_desk {
                            // Service Management issue without a request type:
                            // the request comment endpoint returns 404, so use
                            // the platform endpoint with the visibility property.
                            let adf = quay_jira::adf::from_plain_text(body);
                            client.add_request_comment_adf(&key, &adf, *public).await
                        } else {
                            let adf = quay_jira::adf::from_plain_text(body);
                            client.add_issue_comment(&key, &adf).await
                        };
                        sent.map_err(|error| format!("Couldn't send the reply: {}", jira_text(error)))
                    }
                };
                match result {
                    Ok(()) => {
                        undo.comment_added = true;
                        states[index] = WriteState::Ok;
                        comment = Some(CommentResult { added: true, public: *public, error: None });
                    }
                    Err(message) => {
                        states[index] = WriteState::Failed(message.clone());
                        comment = Some(CommentResult {
                            added: false,
                            public: *public,
                            error: Some(message.clone()),
                        });
                        failed = Some(message);
                        break;
                    }
                }
            }
            WriteOp::Fields { fields, add_labels } => {
                let body = build_fields_body(fields, add_labels);
                let writes_people = fields.keys().any(|field| people_ids.contains(field));
                let result = if writes_people {
                    client.update_issue_fields_once(&key, &body).await
                } else {
                    client.update_issue_fields(&key, &body).await
                };
                match result {
                    Ok(()) => {
                        states[index] = WriteState::Ok;
                        if fields.contains_key("priority")
                            && let Some(priority) = &issue.priority
                        {
                            undo.previous_priority = Some(priority.clone());
                        }
                        if fields.contains_key("resolution") {
                            undo.previous_resolution = Some(previous_res.clone());
                        }
                        for label in add_labels {
                            undo.added_labels.push(label.clone());
                        }
                        for (field_id, write) in fields {
                            if field_id == "priority" || field_id == "resolution" {
                                continue;
                            }
                            let FieldWrite::User { account_ids, multi } = write else {
                                continue;
                            };
                            let prev_ids = previous_account_ids(raw_fields.get(field_id));
                            undo.user_fields.push(UndoUserField {
                                field_id: field_id.clone(),
                                multi: *multi,
                                previous_account_ids: prev_ids,
                                written_account_ids: account_ids.clone(),
                            });
                        }
                    }
                    Err(error) => {
                        let message = format!("Couldn't update the fields: {}", jira_text(error));
                        states[index] = WriteState::Failed(message.clone());
                        failed = Some(message);
                        break;
                    }
                }
            }
            WriteOp::Assign { account_id } => match client.assign_issue(&key, account_id.as_deref()).await {
                Ok(()) => {
                    states[index] = WriteState::Ok;
                    undo.previous_assignee =
                        Some(issue.assignee.as_ref().map(|user| user.account_id.clone()));
                }
                Err(error) => {
                    let message = format!("Couldn't change the assignee: {}", jira_text(error));
                    states[index] = WriteState::Failed(message.clone());
                    failed = Some(message);
                    break;
                }
            },
            WriteOp::Transition { transition_id, fields } => {
                let result = if fields.is_empty() {
                    client.transition_issue(&key, transition_id).await
                } else {
                    let fields_json = transition_fields_json(fields);
                    client
                        .transition_issue_with_fields(&key, transition_id, &Value::Object(fields_json))
                        .await
                };
                match result {
                    Ok(()) => {
                        states[index] = WriteState::Ok;
                        undo.previous_status = Some(issue.status.name.clone());
                        let wrote_resolution = fields
                            .iter()
                            .any(|(_, value)| matches!(value, TransitionWrite::Resolution { .. }));
                        if undo.previous_resolution.is_none()
                            && (wrote_resolution || issue.resolution.is_some())
                        {
                            undo.previous_resolution = Some(previous_res.clone());
                        }
                    }
                    Err(error) => {
                        let message = format!("Couldn't change the status: {}", jira_text(error));
                        states[index] = WriteState::Failed(message.clone());
                        failed = Some(message);
                        break;
                    }
                }
            }
        }
    }

    let steps: Vec<ChangeResult> =
        plan.view.steps.iter().map(|step| plan_step_result(step, &plan.writes, &states)).collect();

    let any_ok = states.iter().any(|state| matches!(state, WriteState::Ok));
    let ticket = if any_ok { ctx.require_refresh(&key, sink).await.ok() } else { None };

    Ok(RunExecution { comment, steps, failed, undo: any_ok.then_some(undo), ticket })
}

fn next_undo_token() -> String {
    format!("undo-{}-{}", now_ms(), NEXT_UNDO.fetch_add(1, Ordering::Relaxed))
}

/// WRITES TO JIRA. Runs a quick action preset on a ticket: optional comment
/// first, then fields, assignee and the transition last. Stops at the first
/// failed write and returns what was applied, skipped or failed.
#[tauri::command]
pub async fn run_quick_action(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    preset_id: String,
    input: QuickActionInput,
) -> CommandResult<QuickActionResult> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let preset = find_preset(state.inner(), &preset_id).await?;
    let (facts, issue) = gather_facts(&ctx, &key).await?;
    let plan = plan_preset(&preset, &facts, &input, quay_core::actions::PlanPurpose::Run);
    if let Some(ask) = plan.view.asks.first() {
        return Err(CommandError::Invalid(format!("Pick a person for {}", ask.label)));
    }
    if !plan.view.needs_fields.is_empty() {
        let names: Vec<&str> = plan.view.needs_fields.iter().map(|field| field.name.as_str()).collect();
        return Err(CommandError::Invalid(format!("More fields are needed in Jira: {}", names.join(", "))));
    }
    let sink = TauriSink::new(app, state.status.clone());
    let execution = execute_run(&ctx, &facts, &issue, &plan, &sink).await?;
    let undo_token = execution.undo.map(|undo| {
        let token = next_undo_token();
        state.undo.lock().unwrap_or_else(PoisonError::into_inner).insert(token.clone(), undo, now_ms());
        token
    });
    Ok(QuickActionResult {
        ticket_key: facts.key,
        preset_id: preset.id,
        preset_name: preset.name,
        comment: execution.comment,
        steps: execution.steps,
        failed: execution.failed,
        undo_token,
        ticket: execution.ticket,
    })
}

// ---- Undo ------------------------------------------------------------------

async fn execute_undo(
    ctx: &TicketClient,
    entry: UndoEntry,
    sink: &dyn SyncSink,
) -> CommandResult<UndoResult> {
    let client = ctx.client.clone();
    let key = entry.key.clone();
    let touches_people = !entry.user_fields.is_empty();
    let _guard = if touches_people { Some(ctx.lock_writes(&key).await) } else { None };
    let current = client
        .issue(&key)
        .await
        .map_err(jira_error)?
        .ok_or_else(|| CommandError::Invalid("The ticket no longer exists".into()))?;
    let mut restored: Vec<String> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    let mut failed: Option<String> = None;
    let mut wrote = false;

    // Fields first: priority, resolution, labels and custom user fields.
    let mut body = Map::new();
    if let Some(priority) = &entry.previous_priority {
        let value = if priority.id.trim().is_empty() {
            json!({ "name": priority.name })
        } else {
            json!({ "id": priority.id })
        };
        body.entry("fields").or_insert_with(|| json!({}));
        if let Some(fields) = body.get_mut("fields").and_then(Value::as_object_mut) {
            fields.insert("priority".into(), value);
        }
    }
    if let Some(previous) = &entry.previous_resolution {
        let value = match previous {
            Some(resolution) => {
                if resolution.id.trim().is_empty() {
                    json!({ "name": resolution.name })
                } else {
                    json!({ "id": resolution.id })
                }
            }
            None => Value::Null,
        };
        body.entry("fields").or_insert_with(|| json!({}));
        if let Some(fields) = body.get_mut("fields").and_then(Value::as_object_mut) {
            fields.insert("resolution".into(), value);
        }
    }
    if !entry.added_labels.is_empty() {
        let ops: Vec<Value> = entry.added_labels.iter().map(|label| json!({ "remove": label })).collect();
        body.insert("update".into(), json!({ "labels": ops }));
    }
    if !body.is_empty() {
        let body = Value::Object(body);
        let result = if touches_people {
            client.update_issue_fields_once(&key, &body).await
        } else {
            client.update_issue_fields(&key, &body).await
        };
        match result {
            Ok(()) => {
                wrote = true;
                if entry.previous_priority.is_some() {
                    restored.push("priority".into());
                }
                if entry.previous_resolution.is_some() {
                    restored.push("resolution".into());
                }
                if !entry.added_labels.is_empty() {
                    restored.push("labels".into());
                }
            }
            Err(error) => {
                failed = Some(format!("Couldn't restore the fields: {}", jira_text(error)));
            }
        }
    }

    if failed.is_none() && !entry.user_fields.is_empty() {
        let meta = match client.editmeta(&key).await {
            Ok(meta) => Some(meta),
            Err(error) => {
                failed = Some(format!("Couldn't restore the fields: {}", jira_text(error)));
                None
            }
        };
        let mut restored_fields = false;
        if let Some(meta) = meta {
            for field in &entry.user_fields {
                // Inverse of the run: remove only what it added and add back
                // only what it removed, preserving concurrent edits.
                let added_by_run: Vec<String> = field
                    .written_account_ids
                    .iter()
                    .filter(|id| !field.previous_account_ids.contains(id))
                    .cloned()
                    .collect();
                let removed_by_run: Vec<String> = field
                    .previous_account_ids
                    .iter()
                    .filter(|id| !field.written_account_ids.contains(id))
                    .cloned()
                    .collect();
                if added_by_run.is_empty() && removed_by_run.is_empty() {
                    continue;
                }
                let Some(meta_field) =
                    meta.fields.iter().find(|candidate| candidate.key.eq_ignore_ascii_case(&field.field_id))
                else {
                    failed = Some(format!(
                        "Couldn't restore the fields: {} can't be changed on this ticket.",
                        field.field_id
                    ));
                    break;
                };
                match ctx
                    .apply_people_field_change(&key, meta_field, &removed_by_run, &added_by_run, field.multi)
                    .await
                {
                    Ok(()) => restored_fields = true,
                    Err(error) => {
                        failed = Some(format!("Couldn't restore the fields: {}", error_text(&error)));
                        break;
                    }
                }
            }
        }
        if failed.is_none() && restored_fields {
            wrote = true;
            restored.push("fields".into());
        }
    }

    if failed.is_none()
        && let Some(previous) = &entry.previous_assignee
    {
        match client.assign_issue(&key, previous.as_deref()).await {
            Ok(()) => {
                wrote = true;
                restored.push("assignee".into());
            }
            Err(error) => {
                failed = Some(format!("Couldn't restore the assignee: {}", jira_text(error)));
            }
        }
    }

    if failed.is_none()
        && let Some(previous_status) = &entry.previous_status
        && !current.status.name.eq_ignore_ascii_case(previous_status)
    {
        let transitions = client.transitions(&key).await.map_err(jira_error)?;
        let target =
            transitions.iter().find(|transition| transition.to.name.eq_ignore_ascii_case(previous_status));
        match target {
            Some(transition) => {
                let mut fields = Map::new();
                if transition.fields.iter().any(|field| {
                    field.key.eq_ignore_ascii_case("resolution")
                        || field.schema_type.eq_ignore_ascii_case("resolution")
                }) && let Some(Some(resolution)) = &entry.previous_resolution
                {
                    let value = if resolution.id.trim().is_empty() {
                        json!({ "name": resolution.name })
                    } else {
                        json!({ "id": resolution.id })
                    };
                    fields.insert("resolution".into(), value);
                }
                let result = if fields.is_empty() {
                    client.transition_issue(&key, &transition.id).await
                } else {
                    client.transition_issue_with_fields(&key, &transition.id, &Value::Object(fields)).await
                };
                match result {
                    Ok(()) => {
                        wrote = true;
                        restored.push("status".into());
                    }
                    Err(error) => {
                        failed = Some(format!("Couldn't move the status back: {}", jira_text(error)));
                    }
                }
            }
            None => skipped.push(format!(
                "No transition back to {previous_status}, so the status stayed at {}",
                current.status.name
            )),
        }
    }

    let ticket = if wrote { ctx.require_refresh(&key, sink).await.ok() } else { None };
    Ok(UndoResult { ticket_key: key, restored, skipped, failed, comment_kept: entry.comment_added, ticket })
}

/// WRITES TO JIRA. Restores the fields, assignee and labels a preset run
/// changed, and moves the status back only when a transition exists.
/// Comments are never deleted; `comment_kept` tells the interface to say so.
#[tauri::command]
pub async fn undo_quick_action(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    undo_token: String,
) -> CommandResult<UndoResult> {
    let ctx = TicketClient::from_state(state.inner()).await?;
    let entry = state
        .undo
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take(&undo_token, key.trim(), now_ms())
        .ok_or_else(|| CommandError::Invalid("That undo is no longer available".into()))?;
    let sink = TauriSink::new(app, state.status.clone());
    execute_undo(&ctx, entry, &sink).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    use quay_core::actions::{
        AssigneeChoice, PlanPurpose, QuickActionChange, QuickActionInput, QuickActionPreset,
        RequiredFieldKind, ShowIn, SpaceScope, UserFieldChoice,
    };
    use quay_mock::{Failure, Fixtures, JIRA_EMAIL, JIRA_TOKEN, MockServer};
    use quay_store::Store;
    use secrecy::SecretString;
    use serde_json::Value;

    use crate::sync::CacheChanged;

    #[derive(Default)]
    struct Recorder {
        changes: StdMutex<Vec<CacheChanged>>,
    }

    impl SyncSink for Recorder {
        fn status(&self, _: &crate::sync::SyncStatus) {}

        fn changed(&self, change: CacheChanged) {
            self.changes.lock().unwrap_or_else(PoisonError::into_inner).push(change);
        }
    }

    impl Recorder {
        fn take(&self) -> Vec<CacheChanged> {
            std::mem::take(&mut *self.changes.lock().unwrap_or_else(PoisonError::into_inner))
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
        let count_query = crate::state::count_query(&["Open".to_owned()]);
        let ctx = TicketClient {
            store,
            client,
            connection,
            count_query,
            write_locks: crate::ticket::TicketWriteLocks::default(),
        };
        Harness { server, ctx, rec: Recorder::default() }
    }

    async fn setup() -> Harness {
        setup_with(Fixtures::standard(now_ms())).await
    }

    fn preset(id: &str, changes: Vec<QuickActionChange>) -> QuickActionPreset {
        QuickActionPreset {
            id: id.to_owned(),
            name: format!("Preset {id}"),
            changes,
            show_in: ShowIn { send: true, pots: true, actions: true },
            spaces: SpaceScope { all: true, keys: Vec::new() },
        }
    }

    fn person(account_id: &str, display_name: &str) -> AssigneeChoice {
        AssigneeChoice::Person { account_id: account_id.to_owned(), display_name: display_name.to_owned() }
    }

    async fn prepare(
        h: &Harness,
        key: &str,
        preset: &QuickActionPreset,
        input: &QuickActionInput,
        purpose: PlanPurpose,
    ) -> (TicketFacts, Issue, BuiltPlan) {
        let (facts, issue) = gather_facts(&h.ctx, key).await.unwrap();
        let built = plan_preset(preset, &facts, input, purpose);
        (facts, issue, built)
    }

    async fn run_built(h: &Harness, facts: &TicketFacts, issue: &Issue, built: &BuiltPlan) -> RunExecution {
        execute_run(&h.ctx, facts, issue, built, &h.rec).await.unwrap()
    }

    fn write_requests(requests: &[quay_mock::RecordedRequest]) -> Vec<&quay_mock::RecordedRequest> {
        requests.iter().filter(|r| r.method == "POST" || r.method == "PUT" || r.method == "DELETE").collect()
    }

    fn body(request: &quay_mock::RecordedRequest) -> Value {
        serde_json::from_str(&request.body).unwrap()
    }

    #[tokio::test]
    async fn planning_a_preset_sends_no_write() {
        let h = setup().await;
        let preset = preset(
            "plan",
            vec![
                QuickActionChange::Priority { priority: "Highest".into() },
                QuickActionChange::Label { label: "tier-2".into() },
                QuickActionChange::Assignee { assignee: AssigneeChoice::Me },
                QuickActionChange::Status { status: "In progress".into() },
            ],
        );
        let (_, _, built) =
            prepare(&h, "HAL-1", &preset, &QuickActionInput::default(), PlanPurpose::Preview).await;
        assert!(!built.writes.is_empty());
        let requests = h.server.state().requests();
        assert!(!requests.is_empty());
        assert!(requests.iter().all(|r| r.method == "GET"), "planning wrote: {requests:?}");
        assert!(requests.iter().any(|r| r.path.ends_with("/transitions")));
        assert!(requests.iter().any(|r| r.path.ends_with("/editmeta")));
    }

    #[tokio::test]
    async fn preset_run_writes_in_order_and_undo_restores_without_deleting_the_reply() {
        let h = setup().await;
        let preset = preset(
            "all",
            vec![
                QuickActionChange::ReplyType { reply: quay_core::actions::ReplyType::InternalNote },
                QuickActionChange::Priority { priority: "Highest".into() },
                QuickActionChange::UserField {
                    field: "Approvers".into(),
                    value: UserFieldChoice::Person {
                        account_id: "aisha-0005".into(),
                        display_name: "Aisha Khan".into(),
                    },
                },
                QuickActionChange::Label { label: "tier-2".into() },
                QuickActionChange::Assignee { assignee: person("priya-0002", "Priya Nair") },
                QuickActionChange::Status { status: "In progress".into() },
            ],
        );
        let input = QuickActionInput {
            comment: Some("On it".into()),
            from_send: true,
            ..QuickActionInput::default()
        };
        let (facts, issue, built) = prepare(&h, "HAL-1", &preset, &input, PlanPurpose::Run).await;
        assert!(built.view.asks.is_empty());
        assert!(built.view.needs_fields.is_empty());
        h.server.state().clear_requests();
        h.rec.take();
        let execution = run_built(&h, &facts, &issue, &built).await;

        let request_log = h.server.state().requests();
        let writes = write_requests(&request_log);
        assert_eq!(writes.len(), 4, "{writes:?}");
        assert_eq!(writes[0].method, "POST");
        assert_eq!(writes[0].path, "/rest/servicedeskapi/request/HAL-1/comment");
        assert_eq!(body(writes[0]), json!({ "body": "On it", "public": false }));
        assert_eq!(writes[1].method, "PUT");
        assert_eq!(writes[1].path, "/rest/api/3/issue/HAL-1");
        assert_eq!(
            body(writes[1]),
            json!({
                "fields": {
                    "priority": { "id": "1" },
                    "customfield_10050": [{ "accountId": "aisha-0005" }]
                },
                "update": { "labels": [{ "add": "tier-2" }] }
            })
        );
        assert_eq!(writes[2].method, "PUT");
        assert_eq!(writes[2].path, "/rest/api/3/issue/HAL-1/assignee");
        assert_eq!(body(writes[2]), json!({ "accountId": "priya-0002" }));
        assert_eq!(writes[3].method, "POST");
        assert_eq!(writes[3].path, "/rest/api/3/issue/HAL-1/transitions");
        assert_eq!(body(writes[3]), json!({ "transition": { "id": "3" } }));

        assert_eq!(execution.comment.as_ref().map(|c| (c.added, c.public)), Some((true, false)));
        assert!(execution.failed.is_none());
        assert!(execution.steps.iter().all(|step| step.status == ChangeStatus::Applied));
        assert!(execution.ticket.is_some());
        assert!(h.rec.take().iter().any(|change| change.keys == ["HAL-1"]));
        let updated = h.ctx.client.issue("HAL-1").await.unwrap().unwrap();
        assert_eq!(updated.status.name, "In progress");
        assert_eq!(updated.priority.as_ref().map(|p| p.name.as_str()), Some("Highest"));
        assert_eq!(updated.assignee.as_ref().map(|u| u.account_id.as_str()), Some("priya-0002"));
        assert!(updated.labels.contains(&"tier-2".to_owned()));
        let custom = h.ctx.client.issue_field_values("HAL-1", &["customfield_10050".into()]).await.unwrap();
        assert_eq!(custom["customfield_10050"][0]["accountId"], "aisha-0005");
        let undo = execution.undo.expect("undo recorded");

        h.server.state().clear_requests();
        h.rec.take();
        let result = execute_undo(&h.ctx, undo, &h.rec).await.unwrap();
        let request_log = h.server.state().requests();
        let writes = write_requests(&request_log);
        assert_eq!(writes.len(), 4, "{writes:?}");
        assert_eq!(writes[0].method, "PUT");
        assert_eq!(writes[0].path, "/rest/api/3/issue/HAL-1");
        assert_eq!(
            body(writes[0]),
            json!({
                "fields": {
                    "priority": { "id": "2" }
                },
                "update": { "labels": [{ "remove": "tier-2" }] }
            })
        );
        assert_eq!(writes[1].method, "PUT");
        assert_eq!(writes[1].path, "/rest/api/3/issue/HAL-1");
        assert_eq!(
            body(writes[1]),
            json!({ "update": { "customfield_10050": [
                { "remove": { "accountId": "aisha-0005" } }
            ] } })
        );
        assert_eq!(writes[2].method, "PUT");
        assert_eq!(writes[2].path, "/rest/api/3/issue/HAL-1/assignee");
        assert_eq!(body(writes[2]), json!({ "accountId": "me-0001" }));
        assert_eq!(writes[3].method, "POST");
        assert_eq!(writes[3].path, "/rest/api/3/issue/HAL-1/transitions");
        assert_eq!(body(writes[3]), json!({ "transition": { "id": "1" } }));
        assert!(request_log.iter().all(|r| r.method != "DELETE"), "comments are never deleted");
        assert!(result.restored.contains(&"priority".to_owned()));
        assert!(result.restored.contains(&"labels".to_owned()));
        assert!(result.restored.contains(&"fields".to_owned()));
        assert!(result.restored.contains(&"assignee".to_owned()));
        assert!(result.restored.contains(&"status".to_owned()));
        assert!(result.comment_kept);
        assert!(result.failed.is_none());
        assert!(h.rec.take().iter().any(|change| change.keys == ["HAL-1"]));

        let restored = h.ctx.client.issue("HAL-1").await.unwrap().unwrap();
        assert_eq!(restored.status.name, "Waiting for support");
        assert_eq!(restored.assignee.as_ref().map(|u| u.account_id.as_str()), Some("me-0001"));
        assert_eq!(restored.priority.as_ref().map(|p| p.name.as_str()), Some("High"));
        assert!(!restored.labels.contains(&"tier-2".to_owned()));
        let comments = h.ctx.client.comments(&restored.id).await.unwrap();
        assert!(comments.iter().any(|comment| comment.body_text.contains("On it")));
        h.server.stop().await;
    }

    #[tokio::test]
    async fn preset_run_sends_adf_comments_and_rejects_invalid_ones() {
        let h = setup().await;
        let reply = preset(
            "reply",
            vec![QuickActionChange::ReplyType { reply: quay_core::actions::ReplyType::ReplyToCustomer }],
        );
        let adf = json!({
            "type": "doc",
            "version": 1,
            "content": [{
                "type": "paragraph",
                "content": [{
                    "type": "text",
                    "text": "Hello",
                    "marks": [{ "type": "strong" }]
                }]
            }]
        });
        let input = QuickActionInput {
            comment_adf: Some(adf.to_string()),
            from_send: true,
            ..QuickActionInput::default()
        };
        let (facts, issue, built) = prepare(&h, "HAL-1", &reply, &input, PlanPurpose::Run).await;
        h.server.state().clear_requests();
        let execution = run_built(&h, &facts, &issue, &built).await;
        let request_log = h.server.state().requests();
        let writes = write_requests(&request_log);
        assert_eq!(writes.len(), 1, "{writes:?}");
        assert_eq!(writes[0].path, "/rest/api/3/issue/HAL-1/comment");
        assert_eq!(
            body(writes[0]),
            json!({
                "body": adf,
                "properties": [{ "key": "sd.public.comment", "value": { "internal": false } }],
            })
        );
        assert_eq!(execution.comment.as_ref().map(|c| (c.added, c.public)), Some((true, true)));

        let bad = QuickActionInput {
            comment_adf: Some(r#"{"type":"doc","version":1,"content":[{"type":"script"}]}"#.to_owned()),
            from_send: true,
            ..QuickActionInput::default()
        };
        let (facts, issue, built) = prepare(&h, "HAL-1", &reply, &bad, PlanPurpose::Run).await;
        h.server.state().clear_requests();
        let failed = run_built(&h, &facts, &issue, &built).await;
        assert!(write_requests(&h.server.state().requests()).is_empty());
        assert_eq!(failed.comment.as_ref().map(|c| c.added), Some(false));
        assert!(failed.failed.as_deref().is_some_and(
            |message| message.contains("Couldn't send the reply") && message.contains("unsupported")
        ));
        h.server.stop().await;
    }

    #[tokio::test]
    async fn skips_unreachable_changes_with_reasons_and_skips_when_space_cannot() {
        let h = setup().await;
        let missing_status = preset(
            "missing-status",
            vec![QuickActionChange::Status { status: "Waiting for third-party vendor response".into() }],
        );
        let (_, _, preview) =
            prepare(&h, "HAL-1", &missing_status, &QuickActionInput::default(), PlanPurpose::Preview).await;
        assert_eq!(
            preview.view.blocked_reason.as_deref(),
            Some("No Waiting for third-party vendor response status in Halden Logistics")
        );
        assert!(preview.writes.is_empty());

        let approvers = preset(
            "approvers",
            vec![QuickActionChange::UserField { field: "Approvers".into(), value: UserFieldChoice::Me }],
        );
        let (facts, issue, preview) =
            prepare(&h, "OKA-1", &approvers, &QuickActionInput::default(), PlanPurpose::Preview).await;
        assert_eq!(preview.view.blocked_reason.as_deref(), Some("No Approvers field in Okapi Studio"));
        assert!(preview.writes.is_empty());
        let (_, _, run_plan) =
            prepare(&h, "OKA-1", &approvers, &QuickActionInput::default(), PlanPurpose::Run).await;
        h.server.state().clear_requests();
        let execution = run_built(&h, &facts, &issue, &run_plan).await;
        assert_eq!(execution.steps.len(), 1);
        assert_eq!(execution.steps[0].status, ChangeStatus::Skipped);
        assert_eq!(execution.steps[0].message, "No Approvers field in Okapi Studio");
        assert!(write_requests(&h.server.state().requests()).is_empty());
        assert!(execution.undo.is_none());

        // Transition needing Resolution: Ask policy reports the field; Skip skips it.
        let resolve = preset("resolve", vec![QuickActionChange::Status { status: "Resolved".into() }]);
        let (facts, issue, preview) =
            prepare(&h, "HAL-1", &resolve, &QuickActionInput::default(), PlanPurpose::Preview).await;
        assert_eq!(preview.view.blocked_reason, None);
        assert_eq!(preview.view.needs_fields.len(), 1);
        assert_eq!(preview.view.needs_fields[0].key, "resolution");
        assert_eq!(preview.view.needs_fields[0].kind, RequiredFieldKind::Resolution);
        assert_eq!(preview.view.needs_fields[0].options.len(), 4);
        assert!(matches!(preview.view.steps[0].outcome, StepOutcome::NeedFields { .. }));

        let skip_input = QuickActionInput { skip_missing_fields: true, ..QuickActionInput::default() };
        let (_, _, skip_plan) = prepare(&h, "HAL-1", &resolve, &skip_input, PlanPurpose::Run).await;
        assert_eq!(skip_plan.view.needs_fields.len(), 0);
        assert!(matches!(
            &skip_plan.view.steps[0].outcome,
            StepOutcome::Skip { reason } if reason.contains("Resolution")
        ));
        assert!(skip_plan.writes.is_empty());
        h.server.state().clear_requests();
        let skipped = run_built(&h, &facts, &issue, &skip_plan).await;
        assert!(write_requests(&h.server.state().requests()).is_empty());
        assert_eq!(skipped.steps[0].status, ChangeStatus::Skipped);

        // Supplying the resolution field in the Ask form runs the transition.
        let mut answer = QuickActionInput::default();
        answer.fields.insert(
            "resolution".into(),
            quay_core::actions::FieldAnswer::Resolution { id: "2".into(), name: "Duplicate".into() },
        );
        let (_, _, answered) = prepare(&h, "HAL-1", &resolve, &answer, PlanPurpose::Run).await;
        assert!(answered.view.needs_fields.is_empty());
        h.server.state().clear_requests();
        let ran = run_built(&h, &facts, &issue, &answered).await;
        let request_log = h.server.state().requests();
        let writes = write_requests(&request_log);
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0].path, "/rest/api/3/issue/HAL-1/transitions");
        assert_eq!(
            body(writes[0]),
            json!({ "transition": { "id": "6" }, "fields": { "resolution": { "id": "2" } } })
        );
        assert_eq!(ran.steps[0].status, ChangeStatus::Applied);
        let updated = h.ctx.client.issue("HAL-1").await.unwrap().unwrap();
        assert_eq!(updated.status.name, "Resolved");
        assert_eq!(updated.resolution.as_deref(), Some("Duplicate"));
        h.server.stop().await;
    }

    #[tokio::test]
    async fn ask_each_time_reports_and_resolves_people() {
        let h = setup().await;
        let ask = preset(
            "ask",
            vec![
                QuickActionChange::Assignee { assignee: AssigneeChoice::Ask },
                QuickActionChange::Status { status: "In progress".into() },
            ],
        );
        let (_, _, preview) =
            prepare(&h, "HAL-1", &ask, &QuickActionInput::default(), PlanPurpose::Preview).await;
        assert_eq!(preview.view.asks.len(), 1);
        assert_eq!(preview.view.asks[0].label, "Assignee");
        assert!(matches!(preview.view.steps[0].outcome, StepOutcome::Ask { .. }));

        let mut input = QuickActionInput::default();
        input.asks.insert("assignee".into(), "priya-0002".into());
        let (facts, issue, built) = prepare(&h, "HAL-1", &ask, &input, PlanPurpose::Run).await;
        h.server.state().clear_requests();
        let execution = run_built(&h, &facts, &issue, &built).await;
        let request_log = h.server.state().requests();
        let writes = write_requests(&request_log);
        assert_eq!(writes.len(), 2);
        assert_eq!(writes[0].path, "/rest/api/3/issue/HAL-1/assignee");
        assert_eq!(body(writes[0]), json!({ "accountId": "priya-0002" }));
        assert_eq!(writes[1].path, "/rest/api/3/issue/HAL-1/transitions");
        assert!(execution.failed.is_none());
        h.server.stop().await;
    }

    #[tokio::test]
    async fn quick_action_participants_undo_uses_inverse_operations_on_the_picker_site() {
        let h = setup_with(Fixtures::picker_approvers(now_ms())).await;
        // HAL-2's reporter is not in this participant list, avoiding JSM's
        // reporter-participant restriction while exercising inverse Undo.
        h.ctx
            .client
            .update_issue_fields_once(
                "HAL-2",
                &json!({ "fields": { "customfield_10500": [
                    { "accountId": "john-0003" }
                ] } }),
            )
            .await
            .unwrap();
        let (facts, issue) = gather_facts(&h.ctx, "HAL-2").await.unwrap();
        assert_eq!(
            facts.user_fields.iter().find(|f| f.name == "Request participants").map(|f| f.id.as_str()),
            Some("customfield_10500")
        );
        let preset = preset(
            "welcome",
            vec![QuickActionChange::UserField {
                field: "Request participants".into(),
                value: UserFieldChoice::Person {
                    account_id: "aisha-0005".into(),
                    display_name: "Aisha Khan".into(),
                },
            }],
        );
        let built = plan_preset(&preset, &facts, &QuickActionInput::default(), PlanPurpose::Run);
        h.server.state().clear_requests();
        let execution = run_built(&h, &facts, &issue, &built).await;
        assert!(execution.failed.is_none(), "{:?}", execution.failed);
        let undo = execution.undo.expect("undo recorded");
        h.server.state().clear_requests();
        let undone = execute_undo(&h.ctx, undo, &h.rec).await.unwrap();
        assert!(undone.failed.is_none(), "{:?}", undone.failed);
        let requests = h.server.state().requests();
        let writes = write_requests(&requests);
        assert_eq!(writes.len(), 1);
        assert_eq!(
            body(writes[0]),
            json!({ "update": { "customfield_10500": [
                { "add": { "accountId": "john-0003" } },
                { "remove": { "accountId": "aisha-0005" } }
            ] } })
        );
        let restored = h.ctx.client.issue("HAL-2").await.unwrap().unwrap();
        assert_eq!(
            restored.request_participants.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["john-0003"]
        );
        h.server.stop().await;
    }

    #[tokio::test]
    async fn quick_action_people_fields_are_not_retried_on_a_server_error() {
        let h = setup().await;
        let preset = preset(
            "approve",
            vec![QuickActionChange::UserField {
                field: "Approvers".into(),
                value: UserFieldChoice::Person {
                    account_id: "aisha-0005".into(),
                    display_name: "Aisha Khan".into(),
                },
            }],
        );
        let (facts, issue, built) =
            prepare(&h, "HAL-1", &preset, &QuickActionInput::default(), PlanPurpose::Run).await;
        h.server.state().clear_requests();
        h.server.state().fail_next_on("PUT", "/rest/api/3/issue/HAL-1", Failure::ServerError, 1);
        let failed = run_built(&h, &facts, &issue, &built).await;
        let puts = h
            .server
            .state()
            .requests()
            .into_iter()
            .filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1")
            .count();
        assert_eq!(puts, 1, "a people field write must not retry on a 500");
        assert!(failed.failed.is_some());
        assert!(failed.undo.is_none());

        let h = setup().await;
        let (facts, issue, built) =
            prepare(&h, "HAL-1", &preset, &QuickActionInput::default(), PlanPurpose::Run).await;
        h.server.state().clear_requests();
        let execution = run_built(&h, &facts, &issue, &built).await;
        assert!(execution.failed.is_none(), "{:?}", execution.failed);
        let requests = h.server.state().requests();
        let writes = write_requests(&requests);
        assert_eq!(writes.len(), 1);
        assert_eq!(
            body(writes[0]),
            json!({ "fields": { "customfield_10050": [{ "accountId": "aisha-0005" }] } })
        );
        let undo = execution.undo.expect("undo recorded");
        h.server.state().clear_requests();
        h.server.state().fail_next_on("PUT", "/rest/api/3/issue/HAL-1", Failure::ServerError, 1);
        let undone = execute_undo(&h.ctx, undo, &h.rec).await.unwrap();
        let puts = h
            .server
            .state()
            .requests()
            .into_iter()
            .filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1")
            .count();
        assert_eq!(puts, 1, "undoing a people field must not retry on a 500");
        assert!(undone.failed.as_deref().unwrap_or("").contains("Couldn't restore the fields"));
        h.server.stop().await;
    }

    #[tokio::test]
    async fn quick_actions_use_the_discovered_picker_approvers_field() {
        let h = setup_with(Fixtures::picker_approvers(now_ms())).await;
        let (facts, issue) = gather_facts(&h.ctx, "HAL-7").await.unwrap();
        assert_eq!(
            facts.user_fields.iter().find(|f| f.name == "Approvers").map(|f| f.id.as_str()),
            Some("customfield_11300")
        );
        let preset = preset(
            "approve",
            vec![QuickActionChange::UserField {
                field: "Approvers".into(),
                value: UserFieldChoice::Person {
                    account_id: "aisha-0005".into(),
                    display_name: "Aisha Khan".into(),
                },
            }],
        );
        let built = plan_preset(&preset, &facts, &QuickActionInput::default(), PlanPurpose::Run);
        h.server.state().clear_requests();
        let execution = run_built(&h, &facts, &issue, &built).await;
        assert!(execution.failed.is_none(), "{:?}", execution.failed);
        let requests = h.server.state().requests();
        let writes = write_requests(&requests);
        assert_eq!(writes.len(), 1, "{requests:?}");
        assert_eq!(
            body(writes[0]),
            json!({ "fields": { "customfield_11300": [{ "accountId": "aisha-0005" }] } })
        );
        let updated = h.ctx.client.issue("HAL-7").await.unwrap().unwrap();
        assert_eq!(
            updated.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["aisha-0005"]
        );

        // Undo restores the previous approver through the same field.
        let undo = execution.undo.expect("undo recorded");
        h.server.state().clear_requests();
        let undone = execute_undo(&h.ctx, undo, &h.rec).await.unwrap();
        assert!(undone.failed.is_none(), "{:?}", undone.failed);
        let requests = h.server.state().requests();
        let writes = write_requests(&requests);
        assert_eq!(writes.len(), 1, "{requests:?}");
        assert_eq!(
            body(writes[0]),
            json!({ "update": { "customfield_11300": [
                { "add": { "accountId": "priya-0002" } },
                { "remove": { "accountId": "aisha-0005" } }
            ] } })
        );
        let restored = h.ctx.client.issue("HAL-7").await.unwrap().unwrap();
        assert_eq!(
            restored.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["priya-0002"]
        );
        h.server.stop().await;
    }

    #[tokio::test]
    async fn quick_action_approvers_uses_the_editmeta_duplicate_not_the_first_field() {
        let h = setup().await;
        h.server.state().use_second_approvers_field();
        let (facts, issue) = gather_facts(&h.ctx, "HAL-1").await.unwrap();
        assert_eq!(facts.approvers_field_key.as_deref(), Some("customfield_10062"));
        let preset = preset(
            "approve",
            vec![QuickActionChange::UserField {
                field: "Approvers".into(),
                value: UserFieldChoice::Person {
                    account_id: "aisha-0005".into(),
                    display_name: "Aisha Khan".into(),
                },
            }],
        );
        let built = plan_preset(&preset, &facts, &QuickActionInput::default(), PlanPurpose::Run);
        h.server.state().clear_requests();
        let execution = run_built(&h, &facts, &issue, &built).await;
        assert!(execution.failed.is_none(), "{:?}", execution.failed);
        let requests = h.server.state().requests();
        let writes = write_requests(&requests);
        assert_eq!(writes.len(), 1);
        assert_eq!(
            body(writes[0]),
            json!({ "fields": { "customfield_10062": [{ "accountId": "aisha-0005" }] } })
        );
        let updated = h
            .ctx
            .client
            .issue_with_attachments_for_fields("HAL-1", Some("customfield_10062"), None)
            .await
            .unwrap()
            .unwrap()
            .issue;
        assert_eq!(
            updated.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["aisha-0005"]
        );
        h.server.stop().await;
    }

    #[tokio::test]
    async fn quick_action_undo_uses_inverse_people_operations_and_keeps_concurrent_changes() {
        let h = setup_with(Fixtures::picker_approvers(now_ms())).await;
        let preset = preset(
            "approve",
            vec![QuickActionChange::UserField {
                field: "Approvers".into(),
                value: UserFieldChoice::Person {
                    account_id: "aisha-0005".into(),
                    display_name: "Aisha Khan".into(),
                },
            }],
        );
        let (facts, issue, built) =
            prepare(&h, "HAL-7", &preset, &QuickActionInput::default(), PlanPurpose::Run).await;
        h.server.state().clear_requests();
        let execution = run_built(&h, &facts, &issue, &built).await;
        assert!(execution.failed.is_none(), "{:?}", execution.failed);
        // Someone else adds John after the preset replaced the list.
        h.ctx
            .client
            .update_issue_fields_once(
                "HAL-7",
                &json!({ "fields": { "customfield_11300": [
                    { "accountId": "aisha-0005" },
                    { "accountId": "john-0003" }
                ] } }),
            )
            .await
            .unwrap();
        let undo = execution.undo.expect("undo recorded");
        h.server.state().clear_requests();
        let undone = execute_undo(&h.ctx, undo, &h.rec).await.unwrap();
        assert!(undone.failed.is_none(), "{:?}", undone.failed);
        let requests = h.server.state().requests();
        let writes = write_requests(&requests);
        assert_eq!(writes.len(), 1);
        assert_eq!(
            body(writes[0]),
            json!({ "update": { "customfield_11300": [
                { "add": { "accountId": "priya-0002" } },
                { "remove": { "accountId": "aisha-0005" } }
            ] } })
        );
        let restored = h.ctx.client.issue("HAL-7").await.unwrap().unwrap();
        assert_eq!(
            restored.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["john-0003", "priya-0002"],
            "concurrent addition stays and the previous approver is restored"
        );

        // If the field was absent at snapshot time, Undo still removes only
        // what the run added instead of writing a stale empty list.
        let h = setup_with(Fixtures::picker_approvers(now_ms())).await;
        h.server.state().omit_issue_field("HAL-7", "customfield_11300");
        let (facts, issue, built) =
            prepare(&h, "HAL-7", &preset, &QuickActionInput::default(), PlanPurpose::Run).await;
        let execution = run_built(&h, &facts, &issue, &built).await;
        assert!(execution.failed.is_none(), "{:?}", execution.failed);
        let undo = execution.undo.expect("undo recorded");
        h.server.state().clear_issue_field_overrides("HAL-7");
        // A concurrent edit adds Priya after the run set Aisha.
        h.ctx
            .client
            .update_issue_fields_once(
                "HAL-7",
                &json!({ "fields": { "customfield_11300": [
                    { "accountId": "aisha-0005" },
                    { "accountId": "priya-0002" }
                ] } }),
            )
            .await
            .unwrap();
        h.server.state().clear_requests();
        let undone = execute_undo(&h.ctx, undo, &h.rec).await.unwrap();
        assert!(undone.failed.is_none(), "{:?}", undone.failed);
        let requests = h.server.state().requests();
        let writes = write_requests(&requests);
        assert_eq!(writes.len(), 1);
        assert_eq!(
            body(writes[0]),
            json!({ "update": { "customfield_11300": [
                { "remove": { "accountId": "aisha-0005" } }
            ] } })
        );
        let restored = h.ctx.client.issue("HAL-7").await.unwrap().unwrap();
        assert_eq!(
            restored.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["priya-0002"]
        );
        h.server.stop().await;
    }

    #[tokio::test]
    async fn quick_action_undo_falls_back_to_a_fresh_set_and_refuses_unreadable_fields() {
        let preset = preset(
            "approve",
            vec![QuickActionChange::UserField {
                field: "Approvers".into(),
                value: UserFieldChoice::Person {
                    account_id: "aisha-0005".into(),
                    display_name: "Aisha Khan".into(),
                },
            }],
        );

        // A generic 400 on the inverse update falls back once to reading the
        // field fresh and setting its full restored list.
        let h = setup_with(Fixtures::picker_approvers(now_ms())).await;
        let (facts, issue, built) =
            prepare(&h, "HAL-7", &preset, &QuickActionInput::default(), PlanPurpose::Run).await;
        let execution = run_built(&h, &facts, &issue, &built).await;
        let undo = execution.undo.expect("undo recorded");
        h.server.state().clear_requests();
        h.server.state().reject_update_operations("customfield_11300");
        let undone = execute_undo(&h.ctx, undo, &h.rec).await.unwrap();
        assert!(undone.failed.is_none(), "{:?}", undone.failed);
        let puts: Vec<_> = h
            .server
            .state()
            .requests()
            .into_iter()
            .filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-7")
            .collect();
        assert_eq!(puts.len(), 2, "{puts:?}");
        assert_eq!(
            body(&puts[0]),
            json!({ "update": { "customfield_11300": [
                { "add": { "accountId": "priya-0002" } },
                { "remove": { "accountId": "aisha-0005" } }
            ] } })
        );
        assert_eq!(
            body(&puts[1]),
            json!({ "fields": { "customfield_11300": [{ "accountId": "priya-0002" }] } })
        );
        let restored = h.ctx.client.issue("HAL-7").await.unwrap().unwrap();
        assert_eq!(
            restored.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
            ["priya-0002"]
        );
        h.server.stop().await;

        // If the fresh read omits the field on a set-only screen, Undo refuses
        // instead of wiping/overwriting people.
        let h = setup_with(Fixtures::picker_approvers(now_ms())).await;
        let (facts, issue, built) =
            prepare(&h, "HAL-7", &preset, &QuickActionInput::default(), PlanPurpose::Run).await;
        let execution = run_built(&h, &facts, &issue, &built).await;
        let undo = execution.undo.expect("undo recorded");
        h.server.state().omit_people_field_operations();
        h.server.state().omit_issue_field("HAL-7", "customfield_11300");
        h.server.state().clear_requests();
        let failed = execute_undo(&h.ctx, undo, &h.rec).await.unwrap();
        assert_eq!(
            failed.failed.as_deref(),
            Some("Couldn't restore the fields: Couldn't read the current Approvers, so nothing was changed.")
        );
        assert!(failed.restored.is_empty());
        assert!(
            !h.server.state().requests().iter().any(|r| r.method == "PUT"),
            "no set write may be attempted when the fresh read is missing"
        );
        h.server.stop().await;
    }

    #[tokio::test]
    async fn failures_stop_immediately_and_non_idempotent_writes_are_not_retried() {
        // Comment failure stops before any field, assignee or transition write.
        let h = setup().await;
        let wait = preset(
            "wait",
            vec![
                QuickActionChange::Priority { priority: "High".into() },
                QuickActionChange::Status { status: "In progress".into() },
            ],
        );
        let input = QuickActionInput {
            comment: Some("Hello".into()),
            from_send: true,
            ..QuickActionInput::default()
        };
        let (facts, issue, built) = prepare(&h, "HAL-1", &wait, &input, PlanPurpose::Run).await;
        h.server.state().clear_requests();
        h.server.state().fail_next_on("POST", "/comment", Failure::ServerError, 5);
        let failed_comment = run_built(&h, &facts, &issue, &built).await;
        let request_log = h.server.state().requests();
        let comment_attempts = request_log
            .iter()
            .filter(|r| r.method == "POST" && r.path == "/rest/servicedeskapi/request/HAL-1/comment")
            .count();
        assert_eq!(comment_attempts, 1, "comment must not retry on a 500");
        let writes = write_requests(&request_log);
        assert_eq!(writes.len(), 1, "nothing after a failed comment: {writes:?}");
        let comment = failed_comment.comment.expect("comment result");
        assert!(!comment.added);
        assert!(comment.error.as_deref().unwrap_or("").contains("Internal server error"));
        assert!(failed_comment.failed.as_deref().unwrap_or("").contains("Couldn't send the reply"));
        assert!(failed_comment.undo.is_none());
        assert!(failed_comment.ticket.is_none());
        assert!(failed_comment.steps.iter().all(|step| step.status != ChangeStatus::Applied));
        let unchanged = h.ctx.client.issue("HAL-1").await.unwrap().unwrap();
        assert_eq!(unchanged.status.name, "Waiting for support");
        assert_eq!(unchanged.priority.as_ref().map(|p| p.name.as_str()), Some("High"));
        h.server.stop().await;

        // Transition failure: fields and assignee already applied, transition sent once.
        let h = setup().await;
        let preset = preset(
            "ascend",
            vec![
                QuickActionChange::Priority { priority: "Highest".into() },
                QuickActionChange::Assignee { assignee: person("priya-0002", "Priya Nair") },
                QuickActionChange::Status { status: "In progress".into() },
            ],
        );
        let (facts, issue, built) =
            prepare(&h, "HAL-1", &preset, &QuickActionInput::default(), PlanPurpose::Run).await;
        h.server.state().clear_requests();
        h.server.state().fail_next_on("POST", "/transitions", Failure::ServerError, 5);
        let execution = run_built(&h, &facts, &issue, &built).await;
        let request_log = h.server.state().requests();
        let writes = write_requests(&request_log);
        assert_eq!(writes.len(), 3, "{writes:?}");
        assert_eq!(writes[0].path, "/rest/api/3/issue/HAL-1");
        assert_eq!(writes[1].path, "/rest/api/3/issue/HAL-1/assignee");
        assert_eq!(writes[2].path, "/rest/api/3/issue/HAL-1/transitions");
        let transition_attempts =
            request_log.iter().filter(|r| r.method == "POST" && r.path.ends_with("/transitions")).count();
        assert_eq!(transition_attempts, 1, "transition must not retry on a 500");
        assert!(execution.failed.as_deref().unwrap_or("").contains("Couldn't change the status"));
        let statuses: Vec<ChangeStatus> = execution.steps.iter().map(|step| step.status).collect();
        assert_eq!(statuses, [ChangeStatus::Applied, ChangeStatus::Applied, ChangeStatus::Failed]);
        let undo = execution.undo.expect("undo for the writes that did apply");
        let partially = h.ctx.client.issue("HAL-1").await.unwrap().unwrap();
        assert_eq!(partially.status.name, "Waiting for support");
        assert_eq!(partially.priority.as_ref().map(|p| p.name.as_str()), Some("Highest"));
        assert_eq!(partially.assignee.as_ref().map(|u| u.account_id.as_str()), Some("priya-0002"));
        // Undo restores only what succeeded, and does not try to move the status.
        h.server.state().clear_requests();
        let undo_result = execute_undo(&h.ctx, undo, &h.rec).await.unwrap();
        let request_log = h.server.state().requests();
        let writes = write_requests(&request_log);
        assert_eq!(writes.len(), 2, "{writes:?}");
        assert_eq!(writes[0].path, "/rest/api/3/issue/HAL-1");
        assert_eq!(writes[1].path, "/rest/api/3/issue/HAL-1/assignee");
        assert!(!undo_result.restored.contains(&"status".to_owned()));
        h.server.stop().await;
    }

    #[tokio::test]
    async fn older_service_desk_ticket_without_request_type_sends_internal_note_via_platform_property() {
        let h = setup().await;
        let note = preset(
            "old-note",
            vec![QuickActionChange::ReplyType { reply: quay_core::actions::ReplyType::InternalNote }],
        );
        let input = QuickActionInput {
            comment: Some("Old ticket note".into()),
            from_send: true,
            ..QuickActionInput::default()
        };
        let (facts, issue, built) = prepare(&h, "HAL-12", &note, &input, PlanPurpose::Run).await;
        assert!(facts.is_request);
        assert!(issue.request_type.is_none());
        assert!(built.view.blocked_reason.is_none(), "{:?}", built.view.blocked_reason);
        h.server.state().clear_requests();
        let execution = run_built(&h, &facts, &issue, &built).await;
        assert!(execution.failed.is_none(), "{:?}", execution.failed);
        let request_log = h.server.state().requests();
        let writes = write_requests(&request_log);
        assert_eq!(writes.len(), 1, "{writes:?}");
        assert_eq!(writes[0].path, "/rest/api/3/issue/HAL-12/comment");
        let payload = body(writes[0]);
        assert_eq!(
            payload["properties"],
            json!([{ "key": "sd.public.comment", "value": { "internal": true } }])
        );
        assert_eq!(payload["body"], quay_jira::adf::from_plain_text("Old ticket note"));
        assert_eq!(execution.comment.as_ref().map(|c| (c.added, c.public)), Some((true, false)));
        h.server.stop().await;
    }

    #[tokio::test]
    async fn quick_action_internal_note_never_posts_where_it_would_be_public() {
        let note = preset(
            "note",
            vec![QuickActionChange::ReplyType { reply: quay_core::actions::ReplyType::InternalNote }],
        );
        let input = QuickActionInput {
            comment: Some("Private".into()),
            from_send: true,
            ..QuickActionInput::default()
        };

        // A stale Spaces cache says HAL isn't Service Management: Jira is asked,
        // and the note goes out internal.
        let h = setup().await;
        h.ctx
            .db(|s| {
                let mut spaces = s.list_spaces()?;
                for space in &mut spaces {
                    if space.key == "HAL" {
                        space.service_desk_id = None;
                    }
                }
                s.upsert_spaces(&spaces)?;
                Ok(())
            })
            .await
            .unwrap();
        let (facts, issue, built) = prepare(&h, "HAL-12", &note, &input, PlanPurpose::Run).await;
        assert!(!facts.is_request);
        h.server.state().clear_requests();
        let execution = run_built(&h, &facts, &issue, &built).await;
        assert!(execution.failed.is_none(), "{:?}", execution.failed);
        let request_log = h.server.state().requests();
        let writes = write_requests(&request_log);
        assert_eq!(writes.len(), 1, "{writes:?}");
        assert_eq!(writes[0].path, "/rest/api/3/issue/HAL-12/comment");
        assert_eq!(
            body(writes[0])["properties"],
            json!([{ "key": "sd.public.comment", "value": { "internal": true } }])
        );
        h.server.stop().await;

        // Not Service Management at all: refused, nothing written.
        let h = setup().await;
        let (facts, issue, built) = prepare(&h, "INT-1", &note, &input, PlanPurpose::Run).await;
        h.server.state().clear_requests();
        let execution = run_built(&h, &facts, &issue, &built).await;
        assert!(write_requests(&h.server.state().requests()).is_empty());
        let comment = execution.comment.expect("comment result");
        assert!(!comment.added);
        assert!(execution.failed.as_deref().unwrap_or("").contains(crate::ticket::INTERNAL_NOTE_REFUSED));
        h.server.stop().await;
    }

    #[tokio::test]
    async fn undo_says_when_there_is_no_transition_back() {
        let h = setup().await;
        let take = preset(
            "take",
            vec![
                QuickActionChange::Assignee { assignee: AssigneeChoice::Me },
                QuickActionChange::Status { status: "In progress".into() },
            ],
        );
        let (facts, issue, built) =
            prepare(&h, "HAL-1", &take, &QuickActionInput::default(), PlanPurpose::Run).await;
        h.server.state().clear_requests();
        let execution = run_built(&h, &facts, &issue, &built).await;
        assert!(execution.failed.is_none());
        let request_log = h.server.state().requests();
        let writes = write_requests(&request_log);
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0].path, "/rest/api/3/issue/HAL-1/transitions");
        let undo = execution.undo.expect("undo recorded");

        h.server.state().block_transition("HAL-1", "Waiting for support");
        h.server.state().clear_requests();
        let result = execute_undo(&h.ctx, undo, &h.rec).await.unwrap();
        assert_eq!(
            result.skipped,
            ["No transition back to Waiting for support, so the status stayed at In progress"]
        );
        assert!(write_requests(&h.server.state().requests()).is_empty());
        let unchanged = h.ctx.client.issue("HAL-1").await.unwrap().unwrap();
        assert_eq!(unchanged.status.name, "In progress");
        assert!(!result.comment_kept);
        h.server.stop().await;
    }

    #[tokio::test]
    async fn resolution_on_an_editable_project_is_written_before_the_transition() {
        let h = setup().await;
        let preset = preset(
            "int-resolve",
            vec![
                QuickActionChange::Resolution { resolution: "Done".into() },
                QuickActionChange::Status { status: "Resolved".into() },
            ],
        );
        let (facts, issue, built) =
            prepare(&h, "INT-1", &preset, &QuickActionInput::default(), PlanPurpose::Run).await;
        assert!(built.view.needs_fields.is_empty(), "{:?}", built.view);
        h.server.state().clear_requests();
        let execution = run_built(&h, &facts, &issue, &built).await;
        assert!(execution.failed.is_none(), "{:?}", execution.failed);
        let request_log = h.server.state().requests();
        let writes = write_requests(&request_log);
        assert_eq!(writes.len(), 2, "{writes:?}");
        assert_eq!(writes[0].method, "PUT");
        assert_eq!(writes[0].path, "/rest/api/3/issue/INT-1");
        assert_eq!(body(writes[0]), json!({ "fields": { "resolution": { "id": "1" } } }));
        assert_eq!(writes[1].method, "POST");
        assert_eq!(writes[1].path, "/rest/api/3/issue/INT-1/transitions");
        assert_eq!(
            body(writes[1]),
            json!({ "transition": { "id": "6" }, "fields": { "resolution": { "id": "1" } } })
        );
        let updated = h.ctx.client.issue("INT-1").await.unwrap().unwrap();
        assert_eq!(updated.status.name, "Resolved");
        assert_eq!(updated.resolution.as_deref(), Some("Done"));
        h.server.stop().await;
    }
}
