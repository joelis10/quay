//! Quick actions and pots: one named list of changes ("a preset") shared by
//! the Send menu and the pots overlay. Everything here is pure: the wire
//! model, validation, default presets and per-ticket planning. The commands
//! in `quay-app` supply the Jira facts and carry out the planned writes.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use specta::Type;

pub use crate::model::NamedChoice;

/// Current schema version for the stored preset list.
///
/// Version 2 added `showIn.actions`. Version 1 presets migrate with
/// `actions: true` unless they carry a Reply type change.
pub const QUICK_ACTIONS_VERSION: u32 = 2;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct QuickActions {
    pub version: u32,
    pub presets: Vec<QuickActionPreset>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct QuickActionPreset {
    pub id: String,
    pub name: String,
    pub changes: Vec<QuickActionChange>,
    pub show_in: ShowIn,
    pub spaces: SpaceScope,
}

fn default_actions() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ShowIn {
    #[serde(default)]
    pub send: bool,
    #[serde(default)]
    pub pots: bool,
    /// The ticket header's Actions menu: runs the preset with no comment.
    #[serde(default = "default_actions")]
    pub actions: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpaceScope {
    pub all: bool,
    #[serde(default)]
    pub keys: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ReplyType {
    ReplyToCustomer,
    InternalNote,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum AssigneeChoice {
    Me,
    Unassigned,
    Ask,
    #[serde(rename_all = "camelCase")]
    Person {
        account_id: String,
        display_name: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum UserFieldChoice {
    Me,
    Ask,
    SameAsAssignee,
    #[serde(rename_all = "camelCase")]
    Person {
        account_id: String,
        display_name: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum QuickActionChange {
    Status { status: String },
    Assignee { assignee: AssigneeChoice },
    UserField { field: String, value: UserFieldChoice },
    Priority { priority: String },
    Resolution { resolution: String },
    Label { label: String },
    ReplyType { reply: ReplyType },
}

impl QuickActionChange {
    /// Key used to reject duplicate field changes. Labels may repeat.
    #[must_use]
    pub fn field_key(&self) -> Option<String> {
        match self {
            Self::Status { .. } => Some("status".into()),
            Self::Assignee { .. } => Some("assignee".into()),
            Self::UserField { field, .. } => Some(format!("userField:{}", field.trim().to_lowercase())),
            Self::Priority { .. } => Some("priority".into()),
            Self::Resolution { .. } => Some("resolution".into()),
            Self::ReplyType { .. } => Some("replyType".into()),
            Self::Label { .. } => None,
        }
    }

    /// Field name shown in validation errors and asks.
    #[must_use]
    pub fn field_label(&self) -> &str {
        match self {
            Self::Status { .. } => "Status",
            Self::Assignee { .. } => "Assignee",
            Self::UserField { field, .. } => field,
            Self::Priority { .. } => "Priority",
            Self::Resolution { .. } => "Resolution",
            Self::Label { .. } => "Add label",
            Self::ReplyType { .. } => "Reply type",
        }
    }
}

impl QuickActionPreset {
    #[must_use]
    pub fn applies_to_space(&self, space_key: &str) -> bool {
        self.spaces.all || self.spaces.keys.iter().any(|key| key.eq_ignore_ascii_case(space_key.trim()))
    }
}

/// The presets a new install starts with. No people, so they resolve to the
/// connected user's site at run time.
#[must_use]
pub fn default_quick_actions() -> QuickActions {
    let all = SpaceScope { all: true, keys: Vec::new() };
    QuickActions {
        version: QUICK_ACTIONS_VERSION,
        presets: vec![
            QuickActionPreset {
                id: "send-and-wait".into(),
                name: "Send and wait for customer".into(),
                changes: vec![QuickActionChange::Status { status: "Waiting for customer".into() }],
                show_in: ShowIn { send: true, pots: false, actions: true },
                spaces: all.clone(),
            },
            QuickActionPreset {
                id: "ill-take-it".into(),
                name: "I'll take it".into(),
                changes: vec![
                    QuickActionChange::Assignee { assignee: AssigneeChoice::Me },
                    QuickActionChange::Status { status: "In progress".into() },
                ],
                show_in: ShowIn { send: false, pots: true, actions: true },
                spaces: all.clone(),
            },
            QuickActionPreset {
                id: "send-and-resolve".into(),
                name: "Send and resolve".into(),
                changes: vec![
                    QuickActionChange::Status { status: "Resolved".into() },
                    QuickActionChange::Resolution { resolution: "Done".into() },
                ],
                show_in: ShowIn { send: true, pots: false, actions: true },
                spaces: all,
            },
        ],
    }
}

fn non_empty(value: &str, what: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() { Err(format!("{what} is needed")) } else { Ok(trimmed.to_owned()) }
}

fn validate_change(change: &QuickActionChange) -> Result<QuickActionChange, String> {
    Ok(match change {
        QuickActionChange::Status { status } => {
            QuickActionChange::Status { status: non_empty(status, "A status")? }
        }
        QuickActionChange::Priority { priority } => {
            QuickActionChange::Priority { priority: non_empty(priority, "A priority")? }
        }
        QuickActionChange::Resolution { resolution } => {
            QuickActionChange::Resolution { resolution: non_empty(resolution, "A resolution")? }
        }
        QuickActionChange::Label { label } => {
            QuickActionChange::Label { label: non_empty(label, "A label")? }
        }
        QuickActionChange::ReplyType { reply } => QuickActionChange::ReplyType { reply: *reply },
        QuickActionChange::Assignee { assignee } => QuickActionChange::Assignee {
            assignee: match assignee {
                AssigneeChoice::Me => AssigneeChoice::Me,
                AssigneeChoice::Unassigned => AssigneeChoice::Unassigned,
                AssigneeChoice::Ask => AssigneeChoice::Ask,
                AssigneeChoice::Person { account_id, display_name } => AssigneeChoice::Person {
                    account_id: non_empty(account_id, "A person")?,
                    display_name: non_empty(display_name, "A person's name")?,
                },
            },
        },
        QuickActionChange::UserField { field, value } => QuickActionChange::UserField {
            field: non_empty(field, "A field")?,
            value: match value {
                UserFieldChoice::Me => UserFieldChoice::Me,
                UserFieldChoice::Ask => UserFieldChoice::Ask,
                UserFieldChoice::SameAsAssignee => UserFieldChoice::SameAsAssignee,
                UserFieldChoice::Person { account_id, display_name } => UserFieldChoice::Person {
                    account_id: non_empty(account_id, "A person")?,
                    display_name: non_empty(display_name, "A person's name")?,
                },
            },
        },
    })
}

/// Validates and normalises a preset list ready to store. Trims strings,
/// uppercases Space keys, clears keys when all Spaces is selected and checks
/// for duplicate fields (labels excepted).
pub fn validate_quick_actions(data: &QuickActions) -> Result<QuickActions, String> {
    if data.version > QUICK_ACTIONS_VERSION {
        return Err("This preset list was saved by a newer version of Quay".into());
    }
    let mut ids = BTreeSet::new();
    let mut presets = Vec::with_capacity(data.presets.len());
    for preset in &data.presets {
        let id = non_empty(&preset.id, "A preset id")?;
        if !ids.insert(id.clone()) {
            return Err(format!("Two presets share the id {id}"));
        }
        let name = non_empty(&preset.name, "Give the preset a name")?;
        if preset.changes.is_empty() {
            return Err(format!("Add at least one change to {name}"));
        }
        if !preset.show_in.send && !preset.show_in.pots && !preset.show_in.actions {
            return Err(format!("Choose where {name} shows: the Send menu, Pots, Actions, or more than one"));
        }
        let spaces = if preset.spaces.all {
            SpaceScope { all: true, keys: Vec::new() }
        } else {
            let mut keys = Vec::new();
            for key in &preset.spaces.keys {
                let key = key.trim().to_ascii_uppercase();
                if key.is_empty() {
                    continue;
                }
                if !keys.contains(&key) {
                    keys.push(key);
                }
            }
            if keys.is_empty() {
                return Err(format!("Pick at least one Space for {name}, or choose all Spaces"));
            }
            SpaceScope { all: false, keys }
        };
        let mut seen = BTreeSet::new();
        let mut changes = Vec::with_capacity(preset.changes.len());
        for change in &preset.changes {
            let change = validate_change(change)?;
            if let Some(key) = change.field_key()
                && !seen.insert(key)
            {
                return Err(format!("{} can only be changed once in {name}", change.field_label()));
            }
            changes.push(change);
        }
        presets.push(QuickActionPreset { id, name, changes, show_in: preset.show_in, spaces });
    }
    Ok(QuickActions { version: QUICK_ACTIONS_VERSION, presets })
}

/// Reads a stored preset list, upgrading version 1 documents: presets
/// without `showIn.actions` get `actions: true` unless they change Reply
/// type, which only makes sense from the Send menu.
pub fn migrate_quick_actions(mut value: serde_json::Value) -> Result<QuickActions, String> {
    let Some(object) = value.as_object_mut() else {
        return Err("Stored presets are unreadable".into());
    };
    let version = object.get("version").and_then(serde_json::Value::as_u64).unwrap_or(1);
    if version < u64::from(QUICK_ACTIONS_VERSION) {
        if let Some(presets) = object.get_mut("presets").and_then(serde_json::Value::as_array_mut) {
            for preset in presets {
                let has_reply_type =
                    preset.get("changes").and_then(serde_json::Value::as_array).is_some_and(|changes| {
                        changes.iter().any(|change| {
                            change.get("kind").and_then(serde_json::Value::as_str) == Some("replyType")
                        })
                    });
                if let Some(show_in) = preset.get_mut("showIn").and_then(serde_json::Value::as_object_mut) {
                    show_in.entry("actions".to_owned()).or_insert(serde_json::Value::Bool(!has_reply_type));
                }
            }
        }
        object.insert("version".into(), serde_json::Value::from(QUICK_ACTIONS_VERSION));
    }
    let data: QuickActions =
        serde_json::from_value(value).map_err(|error| format!("Stored presets are unreadable: {error}"))?;
    validate_quick_actions(&data)
}

// ---- Planning --------------------------------------------------------------

/// The site-wide custom fields that hold users (single or multi-user).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CustomUserField {
    pub id: String,
    pub name: String,
    /// Jira's untranslated field name, kept so presets can find a field by
    /// its English name on localised sites.
    pub untranslated_name: Option<String>,
    pub multi: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersonFact {
    pub account_id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransitionFieldFact {
    pub key: String,
    pub name: String,
    pub required: bool,
    pub has_default: bool,
    pub schema_type: String,
    pub schema_items: Option<String>,
    pub allowed_values: Vec<NamedChoice>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransitionFact {
    pub id: String,
    pub name: String,
    pub to_name: String,
    pub fields: Vec<TransitionFieldFact>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditableFieldFact {
    pub key: String,
    pub name: String,
    pub schema_type: String,
    pub schema_items: Option<String>,
    pub allowed_values: Vec<NamedChoice>,
}

/// Everything planning needs about one ticket, gathered by read-only GETs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TicketFacts {
    pub key: String,
    pub space_key: String,
    pub space_name: String,
    pub status_name: String,
    pub is_request: bool,
    pub me_account_id: String,
    pub me_display_name: String,
    pub current_assignee: Option<PersonFact>,
    pub current_priority: Option<String>,
    pub current_resolution: Option<String>,
    pub current_labels: Vec<String>,
    pub transitions: Vec<TransitionFact>,
    pub editable: Vec<EditableFieldFact>,
    pub user_fields: Vec<CustomUserField>,
    /// The ticket's editmeta key for the found Approvers field, resolved
    /// through the site's discovered ids. Quick actions use this exact field
    /// and never fall back to another user field with a similar name.
    pub approvers_field_key: Option<String>,
    pub resolutions: Vec<NamedChoice>,
}

impl TicketFacts {
    #[must_use]
    pub fn editable_field(&self, key: &str) -> Option<&EditableFieldFact> {
        self.editable.iter().find(|field| field.key == key)
    }

    #[must_use]
    pub fn priority_field(&self) -> Option<&EditableFieldFact> {
        self.editable.iter().find(|field| field.key == "priority")
    }

    #[must_use]
    pub fn resolution_editable(&self) -> bool {
        self.editable.iter().any(|field| field.key == "resolution")
    }

    #[must_use]
    pub fn user_field(&self, name: &str) -> Option<&CustomUserField> {
        let trimmed = name.trim();
        // "Approvers" resolves only to this ticket's discovered Approvers
        // field from editmeta, and only when it is multi-user. A single-user
        // picker that happens to share the name is never used for it.
        if trimmed.eq_ignore_ascii_case("Approvers") {
            let key = self.approvers_field_key.as_deref()?;
            return self.user_fields.iter().find(|field| field.id.eq_ignore_ascii_case(key) && field.multi);
        }
        if let Some(key) = self.approvers_field_key.as_deref()
            && let Some(target) =
                self.user_fields.iter().find(|field| field.id.eq_ignore_ascii_case(key) && field.multi)
            && (target.name.eq_ignore_ascii_case(trimmed)
                || target.untranslated_name.as_deref().is_some_and(|name| name.eq_ignore_ascii_case(trimmed)))
        {
            return Some(target);
        }
        self.user_fields.iter().find(|field| {
            field.name.eq_ignore_ascii_case(trimmed)
                || field
                    .untranslated_name
                    .as_deref()
                    .is_some_and(|untranslated| untranslated.eq_ignore_ascii_case(trimmed))
        })
    }
}

/// A person picked for an "Ask each time" change at run time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AskField {
    /// `assignee`, or the custom field's name.
    pub field: String,
    pub label: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum RequiredFieldKind {
    Option,
    User,
    Text,
    Resolution,
    Other,
}

/// One transition screen field the user must fill before the transition runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RequiredField {
    pub key: String,
    pub name: String,
    pub kind: RequiredFieldKind,
    pub multi: bool,
    pub options: Vec<NamedChoice>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum StepOutcome {
    Apply {
        summary: String,
    },
    Skip {
        reason: String,
    },
    Ask {
        field: String,
        label: String,
    },
    #[serde(rename_all = "camelCase")]
    NeedFields {
        #[serde(rename = "transitionId")]
        transition_id: String,
        status: String,
        fields: Vec<RequiredField>,
    },
    Blocked {
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PlannedStep {
    pub change: QuickActionChange,
    pub outcome: StepOutcome,
}

/// What the interface shows before running a preset: blocker for greying a
/// pot, people and transition fields to ask for, and per-change outcomes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct QuickActionPlan {
    pub ticket_key: String,
    pub preset_id: String,
    pub preset_name: String,
    pub blocked_reason: Option<String>,
    pub asks: Vec<AskField>,
    pub needs_fields: Vec<RequiredField>,
    pub steps: Vec<PlannedStep>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum FieldAnswer {
    Text {
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    Option {
        id: String,
        name: String,
    },
    #[serde(rename_all = "camelCase")]
    Resolution {
        id: String,
        name: String,
    },
    #[serde(rename_all = "camelCase")]
    User {
        account_ids: Vec<String>,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct QuickActionInput {
    #[serde(default)]
    pub comment: Option<String>,
    /// The reply as an ADF JSON document. When present it is sent instead of
    /// the plain-text `comment`.
    #[serde(default)]
    pub comment_adf: Option<String>,
    #[serde(default)]
    pub reply_type: Option<ReplyType>,
    /// True when chosen from the Send menu, where Reply type applies.
    #[serde(default)]
    pub from_send: bool,
    #[serde(default)]
    pub asks: BTreeMap<String, String>,
    #[serde(default)]
    pub fields: BTreeMap<String, FieldAnswer>,
    #[serde(default)]
    pub skip_missing_fields: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanPurpose {
    Preview,
    Run,
}

/// Structured writes the app carries out in order. Not part of the wire
/// contract; `QuickActionPlan` is the interface-facing view.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FieldWrite {
    Priority { id: String, name: String },
    Resolution { id: String, name: String },
    User { account_ids: Vec<String>, multi: bool },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransitionWrite {
    Resolution { id: String, name: String },
    Option { id: String, name: String },
    User { account_ids: Vec<String>, multi: bool },
    Text { text: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WriteOp {
    Comment { body: String, adf: Option<String>, public: bool },
    Fields { fields: BTreeMap<String, FieldWrite>, add_labels: Vec<String> },
    Assign { account_id: Option<String> },
    Transition { transition_id: String, fields: Vec<(String, TransitionWrite)> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuiltPlan {
    pub view: QuickActionPlan,
    pub writes: Vec<WriteOp>,
}

/// Finds the transition to a named status, preferring one with the fewest
/// required fields (so a screen-free path wins when there is one).
#[must_use]
pub fn transition_to<'a>(transitions: &'a [TransitionFact], target: &str) -> Option<&'a TransitionFact> {
    transitions.iter().filter(|transition| transition.to_name.eq_ignore_ascii_case(target.trim())).min_by_key(
        |transition| transition.fields.iter().filter(|field| field.required && !field.has_default).count(),
    )
}

fn find_choice<'a>(choices: &'a [NamedChoice], name: &str) -> Option<&'a NamedChoice> {
    let needle = name.trim();
    choices.iter().find(|choice| choice.name.eq_ignore_ascii_case(needle))
}

fn ask_value(input: &QuickActionInput, key: &str) -> Option<String> {
    input.asks.get(key).map(|value| value.trim().to_owned()).filter(|value| !value.is_empty())
}

fn add_ask(asks: &mut Vec<AskField>, field: &str, label: &str) {
    if !asks.iter().any(|ask| ask.field == field) {
        asks.push(AskField { field: field.to_owned(), label: label.to_owned() });
    }
}

fn skip_for_purpose(reason: String, purpose: PlanPurpose) -> StepOutcome {
    match purpose {
        PlanPurpose::Preview => StepOutcome::Blocked { reason },
        PlanPurpose::Run => StepOutcome::Skip { reason },
    }
}

#[derive(Debug, Clone)]
enum ResolvedAssignee {
    NotSet,
    UnresolvedAsk,
    Unassigned,
    Person(PersonFact),
}

impl ResolvedAssignee {
    fn effective_for_field<'a>(&'a self, facts: &'a TicketFacts) -> Option<Option<&'a PersonFact>> {
        match self {
            Self::NotSet => Some(facts.current_assignee.as_ref()),
            Self::UnresolvedAsk => None,
            Self::Unassigned => Some(None),
            Self::Person(person) => Some(Some(person)),
        }
    }
}

#[derive(Debug, Clone)]
enum StatusPlan {
    None,
    Skipped(String),
    Blocked(String),
    Planned {
        transition_id: String,
        target_name: String,
        writes: Vec<(String, TransitionWrite)>,
    },
    NeedsFields {
        transition_id: String,
        target_name: String,
        fields: Vec<RequiredField>,
        accepts_resolution: bool,
    },
    SkipNeedsFields {
        reason: String,
        accepts_resolution: bool,
    },
}

impl StatusPlan {
    fn accepts_resolution(&self) -> bool {
        matches!(
            self,
            Self::Planned { .. }
                | Self::NeedsFields { accepts_resolution: true, .. }
                | Self::SkipNeedsFields { accepts_resolution: true, .. }
        )
    }
}

fn classify_required_field(field: &TransitionFieldFact, facts: &TicketFacts) -> RequiredField {
    let items = field.schema_items.as_deref();
    let is_user = field.schema_type.eq_ignore_ascii_case("user")
        || (field.schema_type.eq_ignore_ascii_case("array")
            && items.is_some_and(|item| item.eq_ignore_ascii_case("user")));
    let (kind, options) = if field.schema_type.eq_ignore_ascii_case("resolution") {
        let options = if field.allowed_values.is_empty() {
            facts.resolutions.clone()
        } else {
            field.allowed_values.clone()
        };
        (RequiredFieldKind::Resolution, options)
    } else if is_user {
        (RequiredFieldKind::User, Vec::new())
    } else if field.schema_type.eq_ignore_ascii_case("option") {
        (RequiredFieldKind::Option, field.allowed_values.clone())
    } else if field.schema_type.eq_ignore_ascii_case("string")
        || field.schema_type.eq_ignore_ascii_case("textarea")
    {
        (RequiredFieldKind::Text, Vec::new())
    } else {
        (RequiredFieldKind::Other, Vec::new())
    };
    RequiredField {
        key: field.key.clone(),
        name: field.name.clone(),
        kind,
        multi: field.schema_type.eq_ignore_ascii_case("array"),
        options,
    }
}

fn answer_to_write(
    field: &TransitionFieldFact,
    required: &RequiredField,
    answer: &FieldAnswer,
) -> Option<TransitionWrite> {
    match (required.kind, answer) {
        (RequiredFieldKind::Text, FieldAnswer::Text { text }) => {
            let text = text.trim();
            if text.is_empty() { None } else { Some(TransitionWrite::Text { text: text.to_owned() }) }
        }
        (RequiredFieldKind::Option, FieldAnswer::Option { id, name }) => {
            if required.options.is_empty() {
                if id.trim().is_empty() && name.trim().is_empty() {
                    None
                } else {
                    Some(TransitionWrite::Option { id: id.trim().into(), name: name.trim().into() })
                }
            } else {
                let choice = required
                    .options
                    .iter()
                    .find(|option| option.id == id.trim() || option.name.eq_ignore_ascii_case(name.trim()))?;
                Some(TransitionWrite::Option { id: choice.id.clone(), name: choice.name.clone() })
            }
        }
        (RequiredFieldKind::Resolution, FieldAnswer::Resolution { id, name }) => {
            let choice =
                if required.options.is_empty() {
                    if id.trim().is_empty() && name.trim().is_empty() {
                        return None;
                    }
                    None
                } else {
                    Some(required.options.iter().find(|option| {
                        option.id == id.trim() || option.name.eq_ignore_ascii_case(name.trim())
                    })?)
                };
            match choice {
                Some(choice) => {
                    Some(TransitionWrite::Resolution { id: choice.id.clone(), name: choice.name.clone() })
                }
                None => Some(TransitionWrite::Resolution { id: id.trim().into(), name: name.trim().into() }),
            }
        }
        (RequiredFieldKind::User, FieldAnswer::User { account_ids }) => {
            let ids: Vec<String> =
                account_ids.iter().map(|id| id.trim().to_owned()).filter(|id| !id.is_empty()).collect();
            if ids.is_empty() {
                None
            } else if required.multi || field.schema_type.eq_ignore_ascii_case("user") {
                Some(TransitionWrite::User { account_ids: ids, multi: required.multi })
            } else {
                None
            }
        }
        _ => None,
    }
}

fn push_transition_write(writes: &mut Vec<(String, TransitionWrite)>, key: &str, value: TransitionWrite) {
    if let Some(existing) = writes.iter_mut().find(|(k, _)| k == key) {
        existing.1 = value;
    } else {
        writes.push((key.to_owned(), value));
    }
}

fn plan_status(
    preset: &QuickActionPreset,
    facts: &TicketFacts,
    input: &QuickActionInput,
    resolved_resolution: Option<&NamedChoice>,
    resolved_priority: Option<&NamedChoice>,
    resolved_assignee: &ResolvedAssignee,
) -> StatusPlan {
    let Some(target) = preset.changes.iter().find_map(|change| match change {
        QuickActionChange::Status { status } => Some(status.trim().to_owned()),
        _ => None,
    }) else {
        return StatusPlan::None;
    };
    if target.eq_ignore_ascii_case(facts.status_name.trim()) {
        return StatusPlan::Skipped(format!("Already {}", facts.status_name));
    }
    let Some(transition) = transition_to(&facts.transitions, &target) else {
        return StatusPlan::Blocked(format!("No {target} status in {}", facts.space_name));
    };
    let accepts_resolution = transition.fields.iter().any(|field| {
        field.key.eq_ignore_ascii_case("resolution") || field.schema_type.eq_ignore_ascii_case("resolution")
    });

    let mut writes: Vec<(String, TransitionWrite)> = Vec::new();
    let mut unmet: Vec<RequiredField> = Vec::new();

    for field in &transition.fields {
        let required = classify_required_field(field, facts);
        let is_required = field.required && !field.has_default && required.kind != RequiredFieldKind::Other;
        let is_required_other =
            field.required && !field.has_default && required.kind == RequiredFieldKind::Other;

        let resolution_like = required.kind == RequiredFieldKind::Resolution;
        let user_like = required.kind == RequiredFieldKind::User;
        let priority_like =
            field.key.eq_ignore_ascii_case("priority") || field.schema_type.eq_ignore_ascii_case("priority");

        let mut satisfied = false;

        // Values the preset already sets can satisfy the transition screen.
        if resolution_like {
            if let Some(choice) = resolved_resolution {
                push_transition_write(
                    &mut writes,
                    &field.key,
                    TransitionWrite::Resolution { id: choice.id.clone(), name: choice.name.clone() },
                );
                satisfied = true;
            } else if let Some(answer) = input.fields.get(&field.key)
                && let Some(write) = answer_to_write(field, &required, answer)
            {
                push_transition_write(&mut writes, &field.key, write);
                satisfied = true;
            }
        } else if priority_like {
            if let Some(priority) = resolved_priority {
                push_transition_write(
                    &mut writes,
                    &field.key,
                    TransitionWrite::Option { id: priority.id.clone(), name: priority.name.clone() },
                );
                satisfied = true;
            }
        } else if user_like {
            if let Some(QuickActionChange::UserField { field: preset_field, value }) =
                preset.changes.iter().find(|change| match change {
                    QuickActionChange::UserField { field: preset_field, .. } => {
                        preset_field.eq_ignore_ascii_case(&field.name)
                            || facts.user_field(preset_field).is_some_and(|meta| meta.id == field.key)
                    }
                    _ => false,
                })
            {
                let ids = match value {
                    UserFieldChoice::Me => Some(vec![facts.me_account_id.clone()]),
                    UserFieldChoice::Person { account_id, .. } => Some(vec![account_id.clone()]),
                    UserFieldChoice::Ask => ask_value(input, preset_field).map(|id| vec![id]),
                    UserFieldChoice::SameAsAssignee => match resolved_assignee.effective_for_field(facts) {
                        Some(Some(person)) => Some(vec![person.account_id.clone()]),
                        _ => None,
                    },
                };
                if let Some(account_ids) = ids {
                    push_transition_write(
                        &mut writes,
                        &field.key,
                        TransitionWrite::User { account_ids, multi: required.multi },
                    );
                    satisfied = true;
                } else if matches!(value, UserFieldChoice::Ask | UserFieldChoice::SameAsAssignee) {
                    // The matching ask is collected by the change's own step.
                    satisfied = true;
                }
            }
            if !satisfied
                && let Some(answer) = input.fields.get(&field.key)
                && let Some(write) = answer_to_write(field, &required, answer)
            {
                push_transition_write(&mut writes, &field.key, write);
                satisfied = true;
            }
        } else if let Some(answer) = input.fields.get(&field.key)
            && let Some(write) = answer_to_write(field, &required, answer)
        {
            push_transition_write(&mut writes, &field.key, write);
            satisfied = true;
        }

        if (is_required || is_required_other) && !satisfied {
            // Keep the answer form's unresolved fields in transition order.
            if let Some(existing) = unmet.iter_mut().find(|item| item.key == field.key) {
                *existing = required;
            } else {
                unmet.push(required);
            }
        }
    }

    // A resolution set by the preset also rides along on an optional screen
    // field, so Jira validators see it on the transition.
    if accepts_resolution && let Some(choice) = resolved_resolution {
        let key = transition
            .fields
            .iter()
            .find(|field| {
                field.key.eq_ignore_ascii_case("resolution")
                    || field.schema_type.eq_ignore_ascii_case("resolution")
            })
            .map_or("resolution", |field| field.key.as_str());
        push_transition_write(
            &mut writes,
            key,
            TransitionWrite::Resolution { id: choice.id.clone(), name: choice.name.clone() },
        );
    }

    if unmet.is_empty() {
        StatusPlan::Planned {
            transition_id: transition.id.clone(),
            target_name: transition.to_name.clone(),
            writes,
        }
    } else if input.skip_missing_fields {
        let names: Vec<&str> = unmet.iter().map(|field| field.name.as_str()).collect();
        StatusPlan::SkipNeedsFields {
            reason: format!("Needs {} in Jira", names.join(", ")),
            accepts_resolution,
        }
    } else {
        StatusPlan::NeedsFields {
            transition_id: transition.id.clone(),
            target_name: transition.to_name.clone(),
            fields: unmet,
            accepts_resolution,
        }
    }
}

fn resolution_choice(
    preset: &QuickActionPreset,
    facts: &TicketFacts,
) -> Option<(String, Option<NamedChoice>)> {
    let name = preset.changes.iter().find_map(|change| match change {
        QuickActionChange::Resolution { resolution } => Some(resolution.trim().to_owned()),
        _ => None,
    })?;
    let choice = find_choice(&facts.resolutions, &name).cloned();
    Some((name, choice))
}

fn priority_choice(preset: &QuickActionPreset, facts: &TicketFacts) -> Option<(String, Option<NamedChoice>)> {
    let name = preset.changes.iter().find_map(|change| match change {
        QuickActionChange::Priority { priority } => Some(priority.trim().to_owned()),
        _ => None,
    })?;
    let choice = facts
        .priority_field()
        .and_then(|field| find_choice(&field.allowed_values, &name))
        .map(|choice| NamedChoice { id: choice.id.clone(), name: choice.name.clone() });
    Some((name, choice))
}

fn resolve_assignee(
    choice: &AssigneeChoice,
    facts: &TicketFacts,
    input: &QuickActionInput,
) -> ResolvedAssignee {
    match choice {
        AssigneeChoice::Me => ResolvedAssignee::Person(PersonFact {
            account_id: facts.me_account_id.clone(),
            display_name: facts.me_display_name.clone(),
        }),
        AssigneeChoice::Unassigned => ResolvedAssignee::Unassigned,
        AssigneeChoice::Person { account_id, display_name } => ResolvedAssignee::Person(PersonFact {
            account_id: account_id.clone(),
            display_name: display_name.clone(),
        }),
        AssigneeChoice::Ask => match ask_value(input, "assignee") {
            Some(account_id) => {
                ResolvedAssignee::Person(PersonFact { account_id, display_name: String::new() })
            }
            None => ResolvedAssignee::UnresolvedAsk,
        },
    }
}

fn user_field_ids(
    choice: &UserFieldChoice,
    field_name: &str,
    facts: &TicketFacts,
    input: &QuickActionInput,
    resolved_assignee: &ResolvedAssignee,
) -> Result<Vec<String>, ()> {
    match choice {
        UserFieldChoice::Me => Ok(vec![facts.me_account_id.clone()]),
        UserFieldChoice::Person { account_id, .. } => Ok(vec![account_id.clone()]),
        UserFieldChoice::Ask => ask_value(input, field_name).map(|id| vec![id]).ok_or(()),
        UserFieldChoice::SameAsAssignee => match resolved_assignee.effective_for_field(facts) {
            Some(Some(person)) => Ok(vec![person.account_id.clone()]),
            Some(None) => Err(()),
            None => Err(()),
        },
    }
}

/// Plans a preset against a ticket. Preview keeps blockers and unmet asks
/// visible so pots can grey out; Run turns static blockers into skips and
/// produces the ordered writes.
#[must_use]
pub fn plan_preset(
    preset: &QuickActionPreset,
    facts: &TicketFacts,
    input: &QuickActionInput,
    purpose: PlanPurpose,
) -> BuiltPlan {
    let mut steps = Vec::new();
    let mut asks: Vec<AskField> = Vec::new();
    let mut needs_fields: Vec<RequiredField> = Vec::new();
    let mut blocked_reason: Option<String> = None;

    if !preset.applies_to_space(&facts.space_key) {
        let reason = format!("Not for {}", facts.space_name);
        let steps = preset
            .changes
            .iter()
            .map(|change| PlannedStep {
                change: change.clone(),
                outcome: skip_for_purpose(reason.clone(), purpose),
            })
            .collect();
        return BuiltPlan {
            view: QuickActionPlan {
                ticket_key: facts.key.clone(),
                preset_id: preset.id.clone(),
                preset_name: preset.name.clone(),
                blocked_reason: Some(reason),
                asks: Vec::new(),
                needs_fields: Vec::new(),
                steps,
            },
            writes: Vec::new(),
        };
    }

    let reply_change = preset.changes.iter().find_map(|change| match change {
        QuickActionChange::ReplyType { reply } => Some(*reply),
        _ => None,
    });
    let comment_text =
        input.comment.as_deref().map(str::trim).filter(|text| !text.is_empty()).map(ToOwned::to_owned);
    let comment_adf =
        input.comment_adf.as_deref().map(str::trim).filter(|text| !text.is_empty()).map(ToOwned::to_owned);
    let has_comment = comment_adf.is_some() || comment_text.is_some();
    let effective_reply = reply_change.or(input.reply_type).unwrap_or(ReplyType::ReplyToCustomer);

    let assignee_choice = preset.changes.iter().find_map(|change| match change {
        QuickActionChange::Assignee { assignee } => Some(assignee),
        _ => None,
    });
    let resolved_assignee =
        assignee_choice.map_or(ResolvedAssignee::NotSet, |choice| resolve_assignee(choice, facts, input));

    let resolution = resolution_choice(preset, facts);
    let resolved_resolution = resolution.as_ref().and_then(|(_, choice)| choice.as_ref());
    let priority = priority_choice(preset, facts);
    let resolved_priority = priority.as_ref().and_then(|(_, choice)| choice.as_ref());

    let status_plan =
        plan_status(preset, facts, input, resolved_resolution, resolved_priority, &resolved_assignee);

    let mut fields_writes: BTreeMap<String, FieldWrite> = BTreeMap::new();
    let mut add_labels: Vec<String> = Vec::new();
    let mut assign_write: Option<Option<String>> = None;
    let mut transition_write: Option<(String, Vec<(String, TransitionWrite)>)> = None;

    let record_blocker = |reason: String, blocked_reason: &mut Option<String>| {
        if blocked_reason.is_none() {
            *blocked_reason = Some(reason);
        }
    };

    for change in &preset.changes {
        let outcome = match change {
            QuickActionChange::Status { .. } => match &status_plan {
                StatusPlan::None => StepOutcome::Skip { reason: "No status change".into() },
                StatusPlan::Skipped(reason) => StepOutcome::Skip { reason: reason.clone() },
                StatusPlan::Blocked(reason) => {
                    record_blocker(reason.clone(), &mut blocked_reason);
                    skip_for_purpose(reason.clone(), purpose)
                }
                StatusPlan::Planned { target_name, writes, transition_id } => {
                    transition_write = Some((transition_id.clone(), writes.clone()));
                    StepOutcome::Apply { summary: format!("moved to {}", target_name.trim()) }
                }
                StatusPlan::NeedsFields { transition_id, target_name, fields, .. } => {
                    if needs_fields.is_empty() {
                        needs_fields = fields.clone();
                    }
                    StepOutcome::NeedFields {
                        transition_id: transition_id.clone(),
                        status: target_name.clone(),
                        fields: fields.clone(),
                    }
                }
                StatusPlan::SkipNeedsFields { reason, .. } => StepOutcome::Skip { reason: reason.clone() },
            },
            QuickActionChange::Assignee { .. } => match &resolved_assignee {
                ResolvedAssignee::UnresolvedAsk => {
                    add_ask(&mut asks, "assignee", "Assignee");
                    StepOutcome::Ask { field: "assignee".into(), label: "Assignee".into() }
                }
                ResolvedAssignee::Unassigned => {
                    let already = facts.current_assignee.is_none();
                    if already {
                        StepOutcome::Skip { reason: "Already unassigned".into() }
                    } else {
                        assign_write = Some(None);
                        StepOutcome::Apply { summary: "unassigned".into() }
                    }
                }
                ResolvedAssignee::Person(person) => {
                    let same = facts
                        .current_assignee
                        .as_ref()
                        .is_some_and(|current| current.account_id == person.account_id);
                    if same {
                        let reason = if person.display_name.is_empty() {
                            "Already assigned".to_owned()
                        } else {
                            format!("Already assigned to {}", person.display_name)
                        };
                        StepOutcome::Skip { reason }
                    } else {
                        assign_write = Some(Some(person.account_id.clone()));
                        let summary = if person.account_id == facts.me_account_id {
                            "assigned to you".to_owned()
                        } else if person.display_name.is_empty() {
                            "assigned".to_owned()
                        } else {
                            format!("assigned to {}", person.display_name)
                        };
                        StepOutcome::Apply { summary }
                    }
                }
                ResolvedAssignee::NotSet => StepOutcome::Skip { reason: "No assignee change".into() },
            },
            QuickActionChange::Priority { priority: target } => {
                let target = target.trim();
                let Some(field) = facts.priority_field() else {
                    let reason = format!("Priority isn't editable in {}", facts.space_name);
                    record_blocker(reason.clone(), &mut blocked_reason);
                    steps.push(PlannedStep {
                        change: change.clone(),
                        outcome: skip_for_purpose(reason, purpose),
                    });
                    continue;
                };
                let Some(choice) = find_choice(&field.allowed_values, target) else {
                    let reason = format!("No {target} priority in {}", facts.space_name);
                    record_blocker(reason.clone(), &mut blocked_reason);
                    steps.push(PlannedStep {
                        change: change.clone(),
                        outcome: skip_for_purpose(reason, purpose),
                    });
                    continue;
                };
                if facts
                    .current_priority
                    .as_deref()
                    .is_some_and(|current| current.eq_ignore_ascii_case(&choice.name))
                {
                    StepOutcome::Skip { reason: format!("Already {}", choice.name) }
                } else {
                    fields_writes.insert(
                        "priority".into(),
                        FieldWrite::Priority { id: choice.id.clone(), name: choice.name.clone() },
                    );
                    StepOutcome::Apply { summary: format!("set priority to {}", choice.name) }
                }
            }
            QuickActionChange::Resolution { resolution: target } => {
                let (target_name, choice) = resolution.as_ref().map_or_else(
                    || (target.trim().to_owned(), None),
                    |(name, choice)| (name.clone(), choice.clone()),
                );
                let Some(choice) = choice else {
                    let reason = format!("No {target_name} resolution in {}", facts.space_name);
                    record_blocker(reason.clone(), &mut blocked_reason);
                    steps.push(PlannedStep {
                        change: change.clone(),
                        outcome: skip_for_purpose(reason, purpose),
                    });
                    continue;
                };
                if facts
                    .current_resolution
                    .as_deref()
                    .is_some_and(|current| current.eq_ignore_ascii_case(&choice.name))
                {
                    StepOutcome::Skip { reason: format!("Already {}", choice.name) }
                } else if facts.resolution_editable() {
                    fields_writes.insert(
                        "resolution".into(),
                        FieldWrite::Resolution { id: choice.id.clone(), name: choice.name.clone() },
                    );
                    StepOutcome::Apply { summary: format!("set resolution to {}", choice.name) }
                } else if status_plan.accepts_resolution() {
                    match &status_plan {
                        StatusPlan::Planned { .. } | StatusPlan::NeedsFields { .. } => {
                            StepOutcome::Apply { summary: format!("set resolution to {}", choice.name) }
                        }
                        StatusPlan::SkipNeedsFields { .. } => {
                            StepOutcome::Skip { reason: "The status change needs more fields in Jira".into() }
                        }
                        _ => {
                            let reason = format!("Can't set resolution in {}", facts.space_name);
                            record_blocker(reason.clone(), &mut blocked_reason);
                            skip_for_purpose(reason, purpose)
                        }
                    }
                } else {
                    let reason = format!("Can't set resolution in {}", facts.space_name);
                    record_blocker(reason.clone(), &mut blocked_reason);
                    skip_for_purpose(reason, purpose)
                }
            }
            QuickActionChange::Label { label } => {
                let label = label.trim();
                let present = facts.current_labels.iter().any(|current| current == label)
                    || add_labels.iter().any(|added| added == label);
                if present {
                    StepOutcome::Skip { reason: format!("Label {label} is already there") }
                } else {
                    add_labels.push(label.to_owned());
                    StepOutcome::Apply { summary: format!("added label {label}") }
                }
            }
            QuickActionChange::UserField { field, value } => {
                let name = field.trim();
                let Some(meta) = facts.user_field(name) else {
                    let reason = format!("No {name} field in {}", facts.space_name);
                    record_blocker(reason.clone(), &mut blocked_reason);
                    steps.push(PlannedStep {
                        change: change.clone(),
                        outcome: skip_for_purpose(reason, purpose),
                    });
                    continue;
                };
                if !facts.editable.iter().any(|editable| editable.key == meta.id) {
                    let reason = format!("No {name} field in {}", facts.space_name);
                    record_blocker(reason.clone(), &mut blocked_reason);
                    steps.push(PlannedStep {
                        change: change.clone(),
                        outcome: skip_for_purpose(reason, purpose),
                    });
                    continue;
                }
                match user_field_ids(value, name, facts, input, &resolved_assignee) {
                    Ok(ids) => {
                        fields_writes.insert(
                            meta.id.clone(),
                            FieldWrite::User { account_ids: ids, multi: meta.multi },
                        );
                        let summary = match value {
                            UserFieldChoice::Me => {
                                format!("set {name} to {}", facts.me_display_name)
                            }
                            UserFieldChoice::Person { display_name, .. } => {
                                format!("set {name} to {}", display_name.trim())
                            }
                            UserFieldChoice::Ask => format!("set {name} to the person picked"),
                            UserFieldChoice::SameAsAssignee => format!("set {name} to the assignee"),
                        };
                        StepOutcome::Apply { summary }
                    }
                    Err(()) => match value {
                        UserFieldChoice::Ask => {
                            add_ask(&mut asks, name, name);
                            StepOutcome::Ask { field: name.into(), label: name.into() }
                        }
                        UserFieldChoice::SameAsAssignee => {
                            if matches!(resolved_assignee, ResolvedAssignee::UnresolvedAsk) {
                                add_ask(&mut asks, "assignee", "Assignee");
                                StepOutcome::Ask { field: "assignee".into(), label: "Assignee".into() }
                            } else {
                                StepOutcome::Skip { reason: "No assignee to copy".into() }
                            }
                        }
                        UserFieldChoice::Me | UserFieldChoice::Person { .. } => {
                            StepOutcome::Skip { reason: "No person to set".into() }
                        }
                    },
                }
            }
            QuickActionChange::ReplyType { .. } => {
                if !input.from_send {
                    StepOutcome::Skip { reason: "Only applies when sending a reply".into() }
                } else if !has_comment {
                    StepOutcome::Skip { reason: "Nothing to send".into() }
                } else if !facts.is_request {
                    StepOutcome::Skip { reason: "Comments are always public on this ticket".into() }
                } else {
                    let summary = match effective_reply {
                        ReplyType::ReplyToCustomer => "replied to the customer".to_owned(),
                        ReplyType::InternalNote => "added as an internal note".to_owned(),
                    };
                    StepOutcome::Apply { summary }
                }
            }
        };
        steps.push(PlannedStep { change: change.clone(), outcome });
    }

    let mut writes = Vec::new();
    if has_comment {
        writes.push(WriteOp::Comment {
            body: comment_text.unwrap_or_default(),
            adf: comment_adf,
            public: effective_reply == ReplyType::ReplyToCustomer,
        });
    }
    if !fields_writes.is_empty() || !add_labels.is_empty() {
        writes.push(WriteOp::Fields { fields: fields_writes, add_labels });
    }
    if let Some(account_id) = assign_write {
        writes.push(WriteOp::Assign { account_id });
    }
    if let Some((transition_id, fields)) = transition_write {
        writes.push(WriteOp::Transition { transition_id, fields });
    }

    BuiltPlan {
        view: QuickActionPlan {
            ticket_key: facts.key.clone(),
            preset_id: preset.id.clone(),
            preset_name: preset.name.clone(),
            blocked_reason,
            asks,
            needs_fields,
            steps,
        },
        writes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts() -> TicketFacts {
        TicketFacts {
            key: "HAL-1".into(),
            space_key: "HAL".into(),
            space_name: "Halden Logistics".into(),
            status_name: "Waiting for support".into(),
            is_request: true,
            me_account_id: "me-1".into(),
            me_display_name: "Alex Morgan".into(),
            current_assignee: Some(PersonFact {
                account_id: "me-1".into(),
                display_name: "Alex Morgan".into(),
            }),
            current_priority: Some("Medium".into()),
            current_resolution: None,
            current_labels: vec!["scanner".into()],
            transitions: vec![
                TransitionFact {
                    id: "t-progress".into(),
                    name: "Start progress".into(),
                    to_name: "In progress".into(),
                    fields: Vec::new(),
                },
                TransitionFact {
                    id: "t-resolve".into(),
                    name: "Resolve".into(),
                    to_name: "Resolved".into(),
                    fields: vec![TransitionFieldFact {
                        key: "resolution".into(),
                        name: "Resolution".into(),
                        required: true,
                        has_default: false,
                        schema_type: "resolution".into(),
                        schema_items: None,
                        allowed_values: Vec::new(),
                    }],
                },
            ],
            editable: vec![
                EditableFieldFact {
                    key: "priority".into(),
                    name: "Priority".into(),
                    schema_type: "priority".into(),
                    schema_items: None,
                    allowed_values: vec![
                        NamedChoice { id: "1".into(), name: "Highest".into() },
                        NamedChoice { id: "2".into(), name: "High".into() },
                        NamedChoice { id: "3".into(), name: "Medium".into() },
                        NamedChoice { id: "4".into(), name: "Low".into() },
                    ],
                },
                EditableFieldFact {
                    key: "customfield_10050".into(),
                    name: "Approvers".into(),
                    schema_type: "array".into(),
                    schema_items: Some("user".into()),
                    allowed_values: Vec::new(),
                },
            ],
            user_fields: vec![CustomUserField {
                id: "customfield_10050".into(),
                name: "Approvers".into(),
                untranslated_name: None,
                multi: true,
            }],
            approvers_field_key: Some("customfield_10050".into()),
            resolutions: vec![
                NamedChoice { id: "1".into(), name: "Done".into() },
                NamedChoice { id: "2".into(), name: "Duplicate".into() },
            ],
        }
    }

    fn preset(changes: Vec<QuickActionChange>) -> QuickActionPreset {
        QuickActionPreset {
            id: "p1".into(),
            name: "Test preset".into(),
            changes,
            show_in: ShowIn { send: true, pots: true, actions: true },
            spaces: SpaceScope { all: true, keys: Vec::new() },
        }
    }

    #[test]
    fn defaults_validate_and_have_one_pot() {
        let data = default_quick_actions();
        let checked = validate_quick_actions(&data).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(checked, data);
        assert_eq!(checked.presets.len(), 3);
        assert_eq!(checked.presets.iter().filter(|p| p.show_in.pots).count(), 1);
        assert!(checked.presets.iter().all(|p| p.show_in.actions));
        assert!(checked.presets.iter().all(|p| p.show_in.send || p.show_in.pots || p.show_in.actions));
    }

    #[test]
    fn validation_rejects_empty_duplicates_and_bad_scope() {
        let mut data = default_quick_actions();
        data.presets[0].name = "  ".into();
        assert!(validate_quick_actions(&data).is_err());

        let mut data = default_quick_actions();
        data.presets[0].changes.clear();
        assert!(validate_quick_actions(&data).is_err());

        let data = QuickActions {
            version: 1,
            presets: vec![preset(vec![
                QuickActionChange::Priority { priority: "High".into() },
                QuickActionChange::Priority { priority: "Low".into() },
            ])],
        };
        let err = validate_quick_actions(&data).err().unwrap_or_default();
        assert!(err.contains("Priority"), "{err}");

        let data = QuickActions {
            version: 1,
            presets: vec![preset(vec![
                QuickActionChange::Label { label: "a".into() },
                QuickActionChange::Label { label: "b".into() },
            ])],
        };
        assert!(validate_quick_actions(&data).is_ok());

        let mut p = preset(vec![QuickActionChange::Status { status: "In progress".into() }]);
        p.spaces = SpaceScope { all: false, keys: vec![" hal ".into(), "HAL".into(), "".into()] };
        let checked = validate_quick_actions(&QuickActions { version: 1, presets: vec![p] }).unwrap();
        assert_eq!(checked.version, QUICK_ACTIONS_VERSION);
        assert_eq!(checked.presets[0].spaces.keys, vec!["HAL"]);

        let mut p = preset(vec![QuickActionChange::Status { status: "In progress".into() }]);
        p.show_in = ShowIn { send: false, pots: false, actions: false };
        assert!(validate_quick_actions(&QuickActions { version: 1, presets: vec![p] }).is_err());
    }

    #[test]
    fn version_one_presets_migrate_actions_default_by_reply_type() {
        let stored = serde_json::json!({
            "version": 1,
            "presets": [
                {
                    "id": "wait",
                    "name": "Wait",
                    "changes": [{ "kind": "status", "status": "Waiting for customer" }],
                    "showIn": { "send": true, "pots": false },
                    "spaces": { "all": true, "keys": [] }
                },
                {
                    "id": "note",
                    "name": "Note",
                    "changes": [{ "kind": "replyType", "reply": "internalNote" }],
                    "showIn": { "send": true, "pots": false },
                    "spaces": { "all": true, "keys": [] }
                }
            ]
        });
        let migrated = migrate_quick_actions(stored).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(migrated.version, QUICK_ACTIONS_VERSION);
        assert!(migrated.presets[0].show_in.actions);
        assert!(migrated.presets[0].show_in.send);
        assert!(!migrated.presets[1].show_in.actions);
        assert!(migrated.presets[1].show_in.send);
    }

    #[test]
    fn planning_produces_no_writes_and_reports_skip_reasons() {
        let mut f = facts();
        f.current_assignee = None;
        let p = preset(vec![
            QuickActionChange::Status { status: "In progress".into() },
            QuickActionChange::Priority { priority: "Highest".into() },
            QuickActionChange::Label { label: "tier-2".into() },
            QuickActionChange::UserField {
                field: "Approvers".into(),
                value: UserFieldChoice::SameAsAssignee,
            },
            QuickActionChange::Assignee { assignee: AssigneeChoice::Me },
            QuickActionChange::Label { label: "tier-2".into() },
        ]);
        let built = plan_preset(&p, &f, &QuickActionInput::default(), PlanPurpose::Preview);
        assert!(built.view.blocked_reason.is_none());
        assert_eq!(built.view.needs_fields.len(), 0);
        let summaries: Vec<String> = built
            .view
            .steps
            .iter()
            .map(|step| match &step.outcome {
                StepOutcome::Apply { summary } => summary.clone(),
                StepOutcome::Skip { reason } => format!("skip:{reason}"),
                StepOutcome::Ask { field, .. } => format!("ask:{field}"),
                StepOutcome::NeedFields { .. } => "need".into(),
                StepOutcome::Blocked { reason } => format!("blocked:{reason}"),
            })
            .collect();
        assert_eq!(summaries[0], "moved to In progress");
        assert_eq!(summaries[1], "set priority to Highest");
        assert_eq!(summaries[2], "added label tier-2");
        assert_eq!(summaries[3], "set Approvers to the assignee");
        assert_eq!(summaries[4], "assigned to you");
        assert_eq!(summaries[5], "skip:Label tier-2 is already there");
        // Writes are in execution order: fields, assignee, transition last.
        assert!(matches!(built.writes.first(), Some(WriteOp::Fields { .. })));
        assert!(
            matches!(built.writes.get(1), Some(WriteOp::Assign { account_id: Some(id) }) if id == "me-1")
        );
        assert!(
            matches!(built.writes.last(), Some(WriteOp::Transition { transition_id, .. }) if transition_id == "t-progress")
        );
    }

    #[test]
    fn missing_status_and_fields_become_blockers_or_skips() {
        let p = preset(vec![QuickActionChange::Status { status: "Ready".into() }]);
        let built = plan_preset(&p, &facts(), &QuickActionInput::default(), PlanPurpose::Preview);
        assert_eq!(built.view.blocked_reason.as_deref(), Some("No Ready status in Halden Logistics"));
        assert!(built.writes.is_empty());
        assert!(matches!(built.view.steps[0].outcome, StepOutcome::Blocked { .. }));
        let run = plan_preset(&p, &facts(), &QuickActionInput::default(), PlanPurpose::Run);
        assert!(matches!(run.view.steps[0].outcome, StepOutcome::Skip { .. }));
        assert!(run.writes.is_empty());

        let p = preset(vec![QuickActionChange::UserField {
            field: "Approvers".into(),
            value: UserFieldChoice::Me,
        }]);
        let mut okapi = facts();
        okapi.space_key = "OKA".into();
        okapi.space_name = "Okapi Studio".into();
        okapi.editable.retain(|field| field.key != "customfield_10050");
        let built = plan_preset(&p, &okapi, &QuickActionInput::default(), PlanPurpose::Preview);
        assert_eq!(built.view.blocked_reason.as_deref(), Some("No Approvers field in Okapi Studio"));
        let run = plan_preset(&p, &okapi, &QuickActionInput::default(), PlanPurpose::Run);
        assert!(run.writes.is_empty());
        assert!(matches!(run.view.steps[0].outcome, StepOutcome::Skip { .. }));
    }

    #[test]
    fn approvers_quick_action_uses_the_exact_multi_field_from_editmeta() {
        let mut f = facts();
        f.user_fields = vec![
            CustomUserField {
                id: "customfield_999".into(),
                name: "Approvers".into(),
                untranslated_name: None,
                multi: false,
            },
            CustomUserField {
                id: "customfield_10050".into(),
                name: "Approvers".into(),
                untranslated_name: None,
                multi: true,
            },
            CustomUserField {
                id: "customfield_10062".into(),
                name: "Approvers".into(),
                untranslated_name: None,
                multi: true,
            },
        ];
        f.approvers_field_key = Some("customfield_10062".into());
        f.editable = vec![EditableFieldFact {
            key: "customfield_10062".into(),
            name: "Approvers".into(),
            schema_type: "array".into(),
            schema_items: Some("user".into()),
            allowed_values: Vec::new(),
        }];
        let p = preset(vec![QuickActionChange::UserField {
            field: "Approvers".into(),
            value: UserFieldChoice::Me,
        }]);
        let built = plan_preset(&p, &f, &QuickActionInput::default(), PlanPurpose::Run);
        assert!(built.view.blocked_reason.is_none(), "{:?}", built.view.blocked_reason);
        match &built.writes[0] {
            WriteOp::Fields { fields, .. } => {
                assert!(fields.contains_key("customfield_10062"));
                assert!(!fields.contains_key("customfield_999"));
                assert!(!fields.contains_key("customfield_10050"));
                assert!(matches!(
                    fields.get("customfield_10062"),
                    Some(FieldWrite::User { account_ids, multi })
                        if account_ids == &vec!["me-1".to_owned()] && *multi
                ));
            }
            other => panic!("unexpected write {other:?}"),
        }

        // A single-user field named Approvers is never used when the ticket
        // has no discovered Approvers key.
        f.approvers_field_key = None;
        let blocked = plan_preset(&p, &f, &QuickActionInput::default(), PlanPurpose::Run);
        assert!(blocked.writes.is_empty());
        assert!(matches!(blocked.view.steps[0].outcome, StepOutcome::Skip { .. }));
    }

    #[test]
    fn translated_approvers_name_resolves_through_discovery_and_untranslated_name() {
        let mut f = facts();
        f.user_fields = vec![CustomUserField {
            id: "customfield_11300".into(),
            name: "Genehmiger".into(),
            untranslated_name: Some("Approvers".into()),
            multi: true,
        }];
        f.approvers_field_key = Some("customfield_11300".into());
        f.editable = vec![EditableFieldFact {
            key: "customfield_11300".into(),
            name: "Genehmiger".into(),
            schema_type: "array".into(),
            schema_items: Some("user".into()),
            allowed_values: Vec::new(),
        }];
        for field in ["Approvers", "Genehmiger"] {
            let p = preset(vec![QuickActionChange::UserField {
                field: field.into(),
                value: UserFieldChoice::Me,
            }]);
            let built = plan_preset(&p, &f, &QuickActionInput::default(), PlanPurpose::Run);
            assert!(built.view.blocked_reason.is_none(), "{field}: {:?}", built.view.blocked_reason);
            match &built.writes[0] {
                WriteOp::Fields { fields, .. } => {
                    assert!(matches!(
                        fields.get("customfield_11300"),
                        Some(FieldWrite::User { account_ids, multi })
                            if account_ids == &vec!["me-1".to_owned()] && *multi
                    ));
                }
                other => panic!("unexpected write {other:?}"),
            }
        }
    }

    #[test]
    fn ask_each_time_and_same_as_assignee_are_resolved_from_input() {
        let p = preset(vec![
            QuickActionChange::Assignee { assignee: AssigneeChoice::Ask },
            QuickActionChange::UserField {
                field: "Approvers".into(),
                value: UserFieldChoice::SameAsAssignee,
            },
        ]);
        let preview = plan_preset(&p, &facts(), &QuickActionInput::default(), PlanPurpose::Preview);
        assert_eq!(preview.view.asks, vec![AskField { field: "assignee".into(), label: "Assignee".into() }]);
        assert!(matches!(preview.view.steps[0].outcome, StepOutcome::Ask { .. }));
        assert!(matches!(preview.view.steps[1].outcome, StepOutcome::Ask { .. }));

        let mut input = QuickActionInput::default();
        input.asks.insert("assignee".into(), "priya-2".into());
        let built = plan_preset(&p, &facts(), &input, PlanPurpose::Run);
        assert!(built.view.asks.is_empty());
        match &built.writes[0] {
            WriteOp::Fields { fields, .. } => match fields.get("customfield_10050") {
                Some(FieldWrite::User { account_ids, multi }) => {
                    assert_eq!(account_ids, &vec!["priya-2".to_owned()]);
                    assert!(*multi);
                }
                other => panic!("unexpected field write {other:?}"),
            },
            other => panic!("unexpected write {other:?}"),
        }
        assert!(matches!(&built.writes[1], WriteOp::Assign { account_id: Some(id) } if id == "priya-2"));
    }

    #[test]
    fn transition_fields_are_asked_or_skipped_or_answered() {
        let p = preset(vec![QuickActionChange::Status { status: "Resolved".into() }]);
        let preview = plan_preset(&p, &facts(), &QuickActionInput::default(), PlanPurpose::Preview);
        assert_eq!(preview.view.needs_fields.len(), 1);
        assert_eq!(preview.view.needs_fields[0].kind, RequiredFieldKind::Resolution);
        assert!(matches!(preview.view.steps[0].outcome, StepOutcome::NeedFields { .. }));

        let skip_input = QuickActionInput { skip_missing_fields: true, ..QuickActionInput::default() };
        let skipped = plan_preset(&p, &facts(), &skip_input, PlanPurpose::Run);
        assert_eq!(skipped.view.needs_fields.len(), 0);
        assert!(
            matches!(&skipped.view.steps[0].outcome, StepOutcome::Skip { reason } if reason.contains("Resolution"))
        );
        assert!(skipped.writes.is_empty());

        let mut input = QuickActionInput::default();
        input
            .fields
            .insert("resolution".into(), FieldAnswer::Resolution { id: "1".into(), name: "Done".into() });
        let answered = plan_preset(&p, &facts(), &input, PlanPurpose::Run);
        assert!(answered.view.needs_fields.is_empty());
        assert!(
            matches!(&answered.writes[0], WriteOp::Transition { transition_id, fields } if transition_id == "t-resolve" && fields[0].0 == "resolution")
        );
    }

    #[test]
    fn preset_resolution_satisfies_the_transition_without_a_put() {
        let p = preset(vec![
            QuickActionChange::Resolution { resolution: "Done".into() },
            QuickActionChange::Status { status: "Resolved".into() },
        ]);
        let built = plan_preset(&p, &facts(), &QuickActionInput::default(), PlanPurpose::Preview);
        assert!(built.view.blocked_reason.is_none());
        assert!(built.view.needs_fields.is_empty());
        assert!(matches!(built.view.steps[0].outcome, StepOutcome::Apply { .. }));
        assert!(matches!(built.view.steps[1].outcome, StepOutcome::Apply { .. }));
        assert_eq!(built.writes.len(), 1);
        match &built.writes[0] {
            WriteOp::Transition { transition_id, fields } => {
                assert_eq!(transition_id, "t-resolve");
                assert_eq!(
                    fields,
                    &vec![(
                        "resolution".to_owned(),
                        TransitionWrite::Resolution { id: "1".into(), name: "Done".into() }
                    )]
                );
            }
            other => panic!("unexpected write {other:?}"),
        }
    }

    #[test]
    fn scope_mismatch_blocks_everything_including_comments() {
        let mut p = preset(vec![QuickActionChange::Status { status: "In progress".into() }]);
        p.spaces = SpaceScope { all: false, keys: vec!["BRT".into()] };
        let input = QuickActionInput {
            comment: Some("Hello".into()),
            from_send: true,
            ..QuickActionInput::default()
        };
        let built = plan_preset(&p, &facts(), &input, PlanPurpose::Preview);
        assert_eq!(built.view.blocked_reason.as_deref(), Some("Not for Halden Logistics"));
        assert!(built.writes.is_empty());
        assert!(matches!(built.view.steps[0].outcome, StepOutcome::Blocked { .. }));
    }

    #[test]
    fn reply_type_only_applies_from_send_with_a_request_comment() {
        let p = preset(vec![
            QuickActionChange::ReplyType { reply: ReplyType::InternalNote },
            QuickActionChange::Status { status: "In progress".into() },
        ]);
        let pot = plan_preset(&p, &facts(), &QuickActionInput::default(), PlanPurpose::Preview);
        assert!(
            matches!(&pot.view.steps[0].outcome, StepOutcome::Skip { reason } if reason.contains("sending"))
        );

        let input = QuickActionInput {
            comment: Some("Working on it".into()),
            from_send: true,
            ..QuickActionInput::default()
        };
        let send = plan_preset(&p, &facts(), &input, PlanPurpose::Run);
        assert!(matches!(&send.view.steps[0].outcome, StepOutcome::Apply { .. }));
        assert_eq!(
            send.writes[0],
            WriteOp::Comment { body: "Working on it".into(), adf: None, public: false }
        );

        let mut plain = facts();
        plain.is_request = false;
        let plain_run = plan_preset(&p, &plain, &input, PlanPurpose::Run);
        assert!(
            matches!(&plain_run.view.steps[0].outcome, StepOutcome::Skip { reason } if reason.contains("public"))
        );
        assert_eq!(
            plain_run.writes[0],
            WriteOp::Comment { body: "Working on it".into(), adf: None, public: false }
        );
    }

    #[test]
    fn editable_resolution_writes_before_the_transition() {
        let mut f = facts();
        f.editable.push(EditableFieldFact {
            key: "resolution".into(),
            name: "Resolution".into(),
            schema_type: "resolution".into(),
            schema_items: None,
            allowed_values: Vec::new(),
        });
        let p = preset(vec![
            QuickActionChange::Status { status: "Resolved".into() },
            QuickActionChange::Resolution { resolution: "Duplicate".into() },
        ]);
        let built = plan_preset(&p, &f, &QuickActionInput::default(), PlanPurpose::Run);
        assert_eq!(built.writes.len(), 2);
        match &built.writes[0] {
            WriteOp::Fields { fields, .. } => {
                assert_eq!(
                    fields.get("resolution"),
                    Some(&FieldWrite::Resolution { id: "2".into(), name: "Duplicate".into() })
                );
            }
            other => panic!("unexpected write {other:?}"),
        }
        assert!(matches!(&built.writes[1], WriteOp::Transition { .. }));
    }
}
