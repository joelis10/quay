//! Notification settings, the event matrix, override rules and evaluation.
//!
//! Everything here is pure: the sync layer works out what changed, and
//! [`evaluate`] decides whether the user should be notified, with sound, or
//! muted. The OS-specific delivery lives in `quay-platform`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::filter::{ClientMatcher, Party};
use crate::model::{Comment, Issue, Millis, Priority, UserRef};

const DAY_MS: i64 = 86_400_000;
const MINUTE_MS: i64 = 60_000;

/// Every kind of change that can notify. The order is the matrix row order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum NotificationEvent {
    ClientReplied,
    ColleagueReplied,
    InternalNote,
    Mentioned,
    AssignedToMe,
    StatusChanged,
    PriorityRaised,
    SlaDueIn30Min,
    NewTicket,
    /// Internal coalesced notification for a busy sync pass.
    Summary,
}

impl NotificationEvent {
    /// Matrix rows in display order.
    #[must_use]
    pub const fn rows() -> &'static [Self] {
        &[
            Self::ClientReplied,
            Self::ColleagueReplied,
            Self::InternalNote,
            Self::Mentioned,
            Self::AssignedToMe,
            Self::StatusChanged,
            Self::PriorityRaised,
            Self::SlaDueIn30Min,
            Self::NewTicket,
        ]
    }

    /// Short British label for the matrix and rules.
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::ClientReplied => "Client replied",
            Self::ColleagueReplied => "Colleague replied",
            Self::InternalNote => "Internal note",
            Self::Mentioned => "Mentioned",
            Self::AssignedToMe => "Assigned to me",
            Self::StatusChanged => "Status changed",
            Self::PriorityRaised => "Priority raised",
            Self::SlaDueIn30Min => "SLA due in 30 min",
            Self::NewTicket => "New ticket",
            Self::Summary => "Summary",
        }
    }
}

/// Where the ticket sits for the signed-in user.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TicketGroup {
    AssignedToMe,
    Watching,
    FollowedSpaces,
}

impl TicketGroup {
    #[must_use]
    pub const fn columns() -> &'static [Self] {
        &[Self::AssignedToMe, Self::Watching, Self::FollowedSpaces]
    }

    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::AssignedToMe => "Assigned to me",
            Self::Watching => "Watching",
            Self::FollowedSpaces => "Followed Spaces",
        }
    }
}

/// Whether a cell makes sense for an event. Some rows only apply to one group.
#[must_use]
pub fn applicable(event: NotificationEvent, group: TicketGroup) -> bool {
    match event {
        NotificationEvent::AssignedToMe => group == TicketGroup::AssignedToMe,
        NotificationEvent::NewTicket => group == TicketGroup::FollowedSpaces,
        NotificationEvent::Summary => false,
        _ => true,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GroupToggles {
    pub assigned: bool,
    pub watching: bool,
    pub followed: bool,
}

impl GroupToggles {
    #[must_use]
    pub const fn new(assigned: bool, watching: bool, followed: bool) -> Self {
        Self { assigned, watching, followed }
    }

    #[must_use]
    pub const fn get(self, group: TicketGroup) -> bool {
        match group {
            TicketGroup::AssignedToMe => self.assigned,
            TicketGroup::Watching => self.watching,
            TicketGroup::FollowedSpaces => self.followed,
        }
    }

    pub fn set(&mut self, group: TicketGroup, enabled: bool) {
        match group {
            TicketGroup::AssignedToMe => self.assigned = enabled,
            TicketGroup::Watching => self.watching = enabled,
            TicketGroup::FollowedSpaces => self.followed = enabled,
        }
    }
}

/// One row of switches per event, over the three ticket groups.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationMatrix {
    pub client_replied: GroupToggles,
    pub colleague_replied: GroupToggles,
    pub internal_note: GroupToggles,
    pub mentioned: GroupToggles,
    pub assigned_to_me: GroupToggles,
    pub status_changed: GroupToggles,
    pub priority_raised: GroupToggles,
    pub sla_due_in_30_min: GroupToggles,
    pub new_ticket: GroupToggles,
}

impl NotificationMatrix {
    #[must_use]
    pub const fn defaults() -> Self {
        Self {
            client_replied: GroupToggles::new(true, true, false),
            colleague_replied: GroupToggles::new(true, false, false),
            internal_note: GroupToggles::new(false, false, false),
            mentioned: GroupToggles::new(true, true, true),
            assigned_to_me: GroupToggles::new(false, false, false),
            status_changed: GroupToggles::new(false, false, false),
            priority_raised: GroupToggles::new(true, true, false),
            sla_due_in_30_min: GroupToggles::new(true, true, false),
            new_ticket: GroupToggles::new(false, false, true),
        }
    }

    #[must_use]
    pub const fn row(&self, event: NotificationEvent) -> Option<&GroupToggles> {
        match event {
            NotificationEvent::ClientReplied => Some(&self.client_replied),
            NotificationEvent::ColleagueReplied => Some(&self.colleague_replied),
            NotificationEvent::InternalNote => Some(&self.internal_note),
            NotificationEvent::Mentioned => Some(&self.mentioned),
            NotificationEvent::AssignedToMe => Some(&self.assigned_to_me),
            NotificationEvent::StatusChanged => Some(&self.status_changed),
            NotificationEvent::PriorityRaised => Some(&self.priority_raised),
            NotificationEvent::SlaDueIn30Min => Some(&self.sla_due_in_30_min),
            NotificationEvent::NewTicket => Some(&self.new_ticket),
            NotificationEvent::Summary => None,
        }
    }

    #[must_use]
    pub fn row_mut(&mut self, event: NotificationEvent) -> Option<&mut GroupToggles> {
        match event {
            NotificationEvent::ClientReplied => Some(&mut self.client_replied),
            NotificationEvent::ColleagueReplied => Some(&mut self.colleague_replied),
            NotificationEvent::InternalNote => Some(&mut self.internal_note),
            NotificationEvent::Mentioned => Some(&mut self.mentioned),
            NotificationEvent::AssignedToMe => Some(&mut self.assigned_to_me),
            NotificationEvent::StatusChanged => Some(&mut self.status_changed),
            NotificationEvent::PriorityRaised => Some(&mut self.priority_raised),
            NotificationEvent::SlaDueIn30Min => Some(&mut self.sla_due_in_30_min),
            NotificationEvent::NewTicket => Some(&mut self.new_ticket),
            NotificationEvent::Summary => None,
        }
    }

    #[must_use]
    pub fn get(&self, event: NotificationEvent, group: TicketGroup) -> bool {
        applicable(event, group) && self.row(event).is_some_and(|row| row.get(group))
    }

    pub fn set(&mut self, event: NotificationEvent, group: TicketGroup, enabled: bool) {
        if applicable(event, group)
            && let Some(row) = self.row_mut(event)
        {
            row.set(group, enabled);
        }
    }
}

/// What a matching override rule does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum RuleAction {
    Notify,
    NotifyWithSound,
    Mute,
}

/// How long Do not disturb lasts once turned on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DndDuration {
    OneHour,
    UntilTomorrow,
    UntilTurnedOff,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DndSettings {
    pub enabled: bool,
    pub duration: DndDuration,
    /// Epoch milliseconds when this DND period ends. `None` means until turned
    /// off by hand.
    pub until: Option<Millis>,
}

impl Default for DndSettings {
    fn default() -> Self {
        Self { enabled: false, duration: DndDuration::OneHour, until: None }
    }
}

impl DndSettings {
    /// Whether DND is currently on. An expired period counts as off.
    #[must_use]
    pub fn active(&self, now: Millis) -> bool {
        self.enabled && self.until.is_none_or(|until| now < until)
    }
}

/// Days and time window when notifications stay quiet unless a rule breaks
/// through. Days use 0 = Monday through 6 = Sunday, minutes are from midnight.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct QuietHours {
    pub enabled: bool,
    pub days: Vec<u8>,
    pub start_minute: u16,
    pub end_minute: u16,
}

impl Default for QuietHours {
    fn default() -> Self {
        Self { enabled: false, days: vec![0, 1, 2, 3, 4], start_minute: 18 * 60, end_minute: 9 * 60 }
    }
}

/// Local weekday (0 = Monday) and minute of the day.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalTime {
    pub weekday: u8,
    pub minute: u16,
}

impl LocalTime {
    /// Converts epoch milliseconds at a UTC offset in minutes east of UTC.
    #[must_use]
    pub fn from_millis_with_offset(now: Millis, offset_minutes: i32) -> Self {
        let local = now + i64::from(offset_minutes) * MINUTE_MS;
        let days = local.div_euclid(DAY_MS);
        let minute_of_day = (local.rem_euclid(DAY_MS) / MINUTE_MS) as u16;
        let weekday = (days + 3).rem_euclid(7) as u8;
        Self { weekday, minute: minute_of_day }
    }

    /// Convenience for tests and UTC calculation.
    #[must_use]
    pub fn from_utc_millis(now: Millis) -> Self {
        Self::from_millis_with_offset(now, 0)
    }
}

impl QuietHours {
    #[must_use]
    pub fn is_quiet(&self, local: LocalTime) -> bool {
        if !self.enabled || self.days.is_empty() {
            return false;
        }
        let weekday = local.weekday % 7;
        let minute = local.minute.min(1439);
        let selected = |day: u8| self.days.contains(&day);
        let start = self.start_minute.min(1440);
        let end = self.end_minute.min(1440);
        if start == end {
            return selected(weekday);
        }
        if start < end {
            return selected(weekday) && minute >= start && minute < end;
        }
        // Overnight window: e.g. 18:00 to 09:00. The early hours belong to
        // the previous day's selection.
        let previous = (weekday + 6) % 7;
        (selected(weekday) && minute >= start) || (selected(previous) && minute < end)
    }
}

/// Conditions of an override rule. Every set condition must match.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RuleConditions {
    /// Any one of these words appears in the title (case-insensitive).
    #[serde(default)]
    pub title_contains: Vec<String>,
    /// Space key or Space/client name.
    #[serde(default)]
    pub client: Option<String>,
    /// Reporter's email domain, with or without a leading `@`.
    #[serde(default)]
    pub reporter_domain: Option<String>,
    /// Priority name, e.g. `Highest`.
    #[serde(default)]
    pub priority: Option<String>,
}

impl RuleConditions {
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.title_contains.is_empty()
            && self.client.is_none()
            && self.reporter_domain.is_none()
            && self.priority.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationRule {
    pub id: String,
    pub enabled: bool,
    pub conditions: RuleConditions,
    pub action: RuleAction,
    /// Lets a Notify action through Do not disturb and quiet hours.
    #[serde(default)]
    pub ignore_dnd: bool,
}

/// Everything Settings › Notifications stores.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSettings {
    #[serde(default = "version_one")]
    pub version: u32,
    pub master_enabled: bool,
    pub dnd: DndSettings,
    pub quiet_hours: QuietHours,
    pub matrix: NotificationMatrix,
    #[serde(default)]
    pub rules: Vec<NotificationRule>,
}

const fn version_one() -> u32 {
    1
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            version: 1,
            master_enabled: true,
            dnd: DndSettings::default(),
            quiet_hours: QuietHours::default(),
            matrix: NotificationMatrix::defaults(),
            rules: default_notification_rules(),
        }
    }
}

/// Starting rules: an urgent breakthrough, a client rule and an automated mute.
#[must_use]
pub fn default_notification_rules() -> Vec<NotificationRule> {
    vec![
        NotificationRule {
            id: "rule-urgent".into(),
            enabled: true,
            conditions: RuleConditions { title_contains: vec!["URGENT".into()], ..Default::default() },
            action: RuleAction::NotifyWithSound,
            ignore_dnd: true,
        },
        NotificationRule {
            id: "rule-client".into(),
            enabled: true,
            conditions: RuleConditions { client: Some("Halden Logistics".into()), ..Default::default() },
            action: RuleAction::Notify,
            ignore_dnd: false,
        },
        NotificationRule {
            id: "rule-reporter".into(),
            enabled: true,
            conditions: RuleConditions {
                reporter_domain: Some("marlowfinch.example".into()),
                priority: Some("Highest".into()),
                ..Default::default()
            },
            action: RuleAction::NotifyWithSound,
            ignore_dnd: false,
        },
        NotificationRule {
            id: "rule-automated".into(),
            enabled: true,
            conditions: RuleConditions {
                title_contains: vec!["[Automated]".into(), "newsletter".into()],
                ..Default::default()
            },
            action: RuleAction::Mute,
            ignore_dnd: false,
        },
    ]
}

/// Removes empty fields and rejects rules with nothing to match on.
pub fn validate_notification_settings(
    mut settings: NotificationSettings,
) -> Result<NotificationSettings, String> {
    settings.version = 1;
    settings.quiet_hours.start_minute = settings.quiet_hours.start_minute.min(1440);
    settings.quiet_hours.end_minute = settings.quiet_hours.end_minute.min(1440);
    settings.quiet_hours.days.retain(|day| *day < 7);
    settings.quiet_hours.days.sort_unstable();
    settings.quiet_hours.days.dedup();
    if settings.rules.len() > 200 {
        return Err("Too many notification rules".into());
    }
    for (index, rule) in settings.rules.iter_mut().enumerate() {
        rule.id = rule.id.trim().to_owned();
        if rule.id.is_empty() {
            rule.id = format!("rule-{}", index + 1);
        }
        rule.conditions.title_contains = std::mem::take(&mut rule.conditions.title_contains)
            .into_iter()
            .map(|word| word.trim().to_owned())
            .filter(|word| !word.is_empty())
            .collect();
        rule.conditions.client = clean_opt(rule.conditions.client.take());
        rule.conditions.reporter_domain = clean_opt(rule.conditions.reporter_domain.take())
            .map(|domain| domain.trim_start_matches('@').to_ascii_lowercase());
        rule.conditions.priority = clean_opt(rule.conditions.priority.take());
        if rule.conditions.is_empty() {
            return Err(format!("Rule {} needs at least one condition", index + 1));
        }
    }
    Ok(settings)
}

fn clean_opt(value: Option<String>) -> Option<String> {
    value.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty())
}

/// One changed thing that could notify.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationCandidate {
    pub event: NotificationEvent,
    pub issue_key: String,
    pub issue_summary: String,
    pub space_key: String,
    pub space_name: String,
    pub reporter_domain: Option<String>,
    pub priority: Option<String>,
    pub group: TicketGroup,
    pub actor_account_id: Option<String>,
    pub actor_name: String,
    pub actor_avatar_url: Option<String>,
    /// Verb phrase shown after the actor, such as `replied`.
    pub text: String,
    /// Comment snippet or field change detail for the desktop notification.
    pub body: Option<String>,
    pub at: Millis,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum MuteReason {
    Master,
    Rule,
    Matrix,
    Dnd,
    QuietHours,
}

impl MuteReason {
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Master => "Master switch off",
            Self::Rule => "Rule mute",
            Self::Matrix => "Event matrix off",
            Self::Dnd => "Do not disturb",
            Self::QuietHours => "Quiet hours",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NotificationDecision {
    pub deliver: bool,
    pub sound: bool,
    pub bypassed_dnd: bool,
    pub mute_reason: Option<MuteReason>,
}

impl NotificationDecision {
    const fn muted(reason: MuteReason) -> Self {
        Self { deliver: false, sound: false, bypassed_dnd: false, mute_reason: Some(reason) }
    }

    const fn notify(sound: bool, bypassed_dnd: bool) -> Self {
        Self { deliver: true, sound, bypassed_dnd, mute_reason: None }
    }
}

/// Whether a rule matches the candidate. Disabled rules never match.
#[must_use]
pub fn rule_matches(rule: &NotificationRule, candidate: &NotificationCandidate) -> bool {
    if !rule.enabled {
        return false;
    }
    let conditions = &rule.conditions;
    if conditions.is_empty() {
        return false;
    }
    if !conditions.title_contains.is_empty() {
        let title = candidate.issue_summary.to_lowercase();
        let any = conditions
            .title_contains
            .iter()
            .any(|word| !word.trim().is_empty() && title.contains(&word.trim().to_lowercase()));
        if !any {
            return false;
        }
    }
    if let Some(client) = &conditions.client {
        let needle = client.trim().to_lowercase();
        if !candidate.space_key.to_lowercase().contains(&needle)
            && !candidate.space_name.to_lowercase().contains(&needle)
        {
            return false;
        }
    }
    if let Some(domain) = &conditions.reporter_domain {
        let needle = domain.trim().trim_start_matches('@').to_lowercase();
        let matches = candidate.reporter_domain.as_deref().is_some_and(|actual| {
            let actual = actual.trim().trim_start_matches('@').to_lowercase();
            actual == needle || actual.ends_with(&format!(".{needle}"))
        });
        if !matches {
            return false;
        }
    }
    if let Some(priority) = &conditions.priority {
        let matches = candidate
            .priority
            .as_deref()
            .is_some_and(|actual| actual.trim().eq_ignore_ascii_case(priority.trim()));
        if !matches {
            return false;
        }
    }
    true
}

/// Applies settings to one event in the documented order: master switch,
/// rules first-match-wins, matrix cell, then DND and quiet hours.
#[must_use]
pub fn evaluate(
    settings: &NotificationSettings,
    candidate: &NotificationCandidate,
    now: Millis,
    local: LocalTime,
) -> NotificationDecision {
    if !settings.master_enabled {
        return NotificationDecision::muted(MuteReason::Master);
    }

    let matched = settings.rules.iter().find(|rule| rule_matches(rule, candidate));
    if let Some(rule) = matched {
        if rule.action == RuleAction::Mute {
            return NotificationDecision::muted(MuteReason::Rule);
        }
        let sound = rule.action == RuleAction::NotifyWithSound;
        if !rule.ignore_dnd {
            if settings.dnd.active(now) {
                return NotificationDecision::muted(MuteReason::Dnd);
            }
            if settings.quiet_hours.is_quiet(local) {
                return NotificationDecision::muted(MuteReason::QuietHours);
            }
        }
        return NotificationDecision::notify(
            sound,
            rule.ignore_dnd && (settings.dnd.active(now) || settings.quiet_hours.is_quiet(local)),
        );
    }

    if !settings.matrix.get(candidate.event, candidate.group) {
        return NotificationDecision::muted(MuteReason::Matrix);
    }
    if settings.dnd.active(now) {
        return NotificationDecision::muted(MuteReason::Dnd);
    }
    if settings.quiet_hours.is_quiet(local) {
        return NotificationDecision::muted(MuteReason::QuietHours);
    }
    NotificationDecision::notify(false, false)
}

/// True when an ADF document contains a mention node for `account_id`.
#[must_use]
pub fn adf_mentions(adf: &str, account_id: &str) -> bool {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(adf) else {
        return false;
    };
    value_mentions(&value, account_id, 0)
}

fn value_mentions(value: &serde_json::Value, account_id: &str, depth: usize) -> bool {
    if depth > 64 {
        return false;
    }
    if value.get("type").and_then(serde_json::Value::as_str) == Some("mention")
        && value.pointer("/attrs/id").and_then(serde_json::Value::as_str) == Some(account_id)
    {
        return true;
    }
    value
        .get("content")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|children| children.iter().any(|child| value_mentions(child, account_id, depth + 1)))
}

/// Higher means more urgent. Unknown names rank below everything known.
#[must_use]
pub fn priority_rank(name: &str) -> u8 {
    match name.trim().to_ascii_lowercase().as_str() {
        "highest" | "blocker" | "critical" => 5,
        "high" | "major" => 4,
        "medium" | "normal" => 3,
        "low" | "minor" => 2,
        "lowest" | "trivial" => 1,
        _ => 0,
    }
}

/// Whether the priority moved up to a more urgent value.
#[must_use]
pub fn priority_raised(previous: Option<&Priority>, current: Option<&Priority>) -> bool {
    let before = previous.map_or(0, |p| priority_rank(&p.name));
    let after = current.map_or(0, |p| priority_rank(&p.name));
    after > before
}

/// Who is the "me" party for a user.
#[must_use]
pub fn party_of(user: &UserRef, me: &str, clients: &ClientMatcher) -> Party {
    clients.party(user, me)
}

/// Determines the notification event for a new comment, or `None` when it is
/// the user's own comment. Mentions win over public/internal classification.
#[must_use]
pub fn comment_event(comment: &Comment, me: &str, clients: &ClientMatcher) -> Option<NotificationEvent> {
    if comment.author.account_id == me {
        return None;
    }
    if adf_mentions(&comment.body_adf, me) {
        return Some(NotificationEvent::Mentioned);
    }
    if !comment.public {
        return Some(NotificationEvent::InternalNote);
    }
    match clients.party(&comment.author, me) {
        Party::Client => Some(NotificationEvent::ClientReplied),
        Party::Team | Party::Me => Some(NotificationEvent::ColleagueReplied),
    }
}

/// Extracts the domain after `@`, in lower case.
#[must_use]
pub fn email_domain(email: Option<&str>) -> Option<String> {
    email?.rsplit_once('@').map(|(_, domain)| domain.trim().to_ascii_lowercase()).filter(|d| !d.is_empty())
}

/// Ticket group from the information sync has. Watchers aren't synced yet.
#[must_use]
pub fn ticket_group(issue: &Issue, me: &str, watched: Option<&[String]>) -> TicketGroup {
    if issue.assignee.as_ref().is_some_and(|a| a.account_id == me) {
        return TicketGroup::AssignedToMe;
    }
    if watched.is_some_and(|ids| ids.iter().any(|id| id == &issue.id || id == &issue.key)) {
        return TicketGroup::Watching;
    }
    TicketGroup::FollowedSpaces
}

/// A stored notification history row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationRecord {
    pub id: i64,
    pub event: NotificationEvent,
    pub ticket_key: String,
    pub ticket_summary: String,
    pub space_key: String,
    pub actor_account_id: Option<String>,
    pub actor_name: String,
    pub actor_avatar_url: Option<String>,
    pub text: String,
    pub body: Option<String>,
    pub created: Millis,
    pub read: bool,
    pub delivered: bool,
    pub sound: bool,
    pub muted_reason: Option<MuteReason>,
}

/// Fields inserted for a new notification. The store assigns the id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewNotification {
    pub event: NotificationEvent,
    pub ticket_key: String,
    pub ticket_summary: String,
    pub space_key: String,
    pub actor_account_id: Option<String>,
    pub actor_name: String,
    pub actor_avatar_url: Option<String>,
    pub text: String,
    pub body: Option<String>,
    pub created: Millis,
    pub delivered: bool,
    pub sound: bool,
    pub muted_reason: Option<MuteReason>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationCounts {
    pub unread: u32,
    pub muted_today: u32,
}

/// Decides how many candidates survive coalescing. Helper for tests and the
/// sync service: more than three events on one ticket become one, and more
/// than five delivered events in one sync become a single summary.
#[must_use]
pub fn coalesce_groups(keys: &[String]) -> CoalescePlan {
    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    for key in keys {
        *counts.entry(key.as_str()).or_default() += 1;
    }
    let repeated: Vec<String> =
        counts.iter().filter(|(_, count)| **count > 3).map(|(key, _)| (*key).to_owned()).collect();
    let summary = keys.len() > 5;
    CoalescePlan { repeated_tickets: repeated, summary }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoalescePlan {
    pub repeated_tickets: Vec<String>,
    pub summary: bool,
}

impl CoalescePlan {
    #[must_use]
    pub fn unused(&self) -> usize {
        self.repeated_tickets.len() + usize::from(self.summary)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{AccountKind, Status, StatusCategory};
    use serde_json::json;

    fn priority(name: &str) -> Priority {
        Priority { id: name.to_lowercase(), name: name.into() }
    }

    fn candidate(event: NotificationEvent, group: TicketGroup) -> NotificationCandidate {
        NotificationCandidate {
            event,
            issue_key: "HAL-1".into(),
            issue_summary: "URGENT: Pallet scanner sync failing".into(),
            space_key: "HAL".into(),
            space_name: "Halden Logistics".into(),
            reporter_domain: Some("marlowfinch.example".into()),
            priority: Some("Highest".into()),
            group,
            actor_account_id: Some("cust-0001".into()),
            actor_name: "Mark Ellis".into(),
            actor_avatar_url: None,
            text: "replied".into(),
            body: Some("Still broken".into()),
            at: 1,
        }
    }

    fn settings_no_rules() -> NotificationSettings {
        NotificationSettings { rules: Vec::new(), ..NotificationSettings::default() }
    }

    const NOON: LocalTime = LocalTime { weekday: 2, minute: 12 * 60 };

    #[test]
    fn defaults_match_the_design_matrix() {
        let m = NotificationMatrix::defaults();
        assert!(m.get(NotificationEvent::ClientReplied, TicketGroup::AssignedToMe));
        assert!(m.get(NotificationEvent::ClientReplied, TicketGroup::Watching));
        assert!(!m.get(NotificationEvent::ClientReplied, TicketGroup::FollowedSpaces));
        assert!(m.get(NotificationEvent::ColleagueReplied, TicketGroup::AssignedToMe));
        assert!(!m.get(NotificationEvent::ColleagueReplied, TicketGroup::Watching));
        assert!(!m.get(NotificationEvent::InternalNote, TicketGroup::AssignedToMe));
        assert!(m.get(NotificationEvent::Mentioned, TicketGroup::FollowedSpaces));
        assert!(!m.get(NotificationEvent::AssignedToMe, TicketGroup::Watching));
        assert!(!m.get(NotificationEvent::NewTicket, TicketGroup::AssignedToMe));
        assert!(m.get(NotificationEvent::NewTicket, TicketGroup::FollowedSpaces));
        assert!(m.get(NotificationEvent::PriorityRaised, TicketGroup::Watching));
        assert!(m.get(NotificationEvent::SlaDueIn30Min, TicketGroup::AssignedToMe));
        assert!(!applicable(NotificationEvent::AssignedToMe, TicketGroup::Watching));
        assert!(!applicable(NotificationEvent::NewTicket, TicketGroup::AssignedToMe));
        assert!(!applicable(NotificationEvent::Summary, TicketGroup::AssignedToMe));
    }

    #[test]
    fn master_switch_mutes_everything() {
        let mut s = settings_no_rules();
        s.master_enabled = false;
        s.rules.push(NotificationRule {
            id: "urgent".into(),
            enabled: true,
            conditions: RuleConditions { title_contains: vec!["urgent".into()], ..Default::default() },
            action: RuleAction::NotifyWithSound,
            ignore_dnd: true,
        });
        let d =
            evaluate(&s, &candidate(NotificationEvent::ClientReplied, TicketGroup::AssignedToMe), 100, NOON);
        assert!(!d.deliver);
        assert_eq!(d.mute_reason, Some(MuteReason::Master));
    }

    #[test]
    fn matrix_cell_decides_without_a_rule() {
        let s = settings_no_rules();
        let allowed =
            evaluate(&s, &candidate(NotificationEvent::ClientReplied, TicketGroup::AssignedToMe), 100, NOON);
        assert!(allowed.deliver);
        assert!(!allowed.sound);
        let muted = evaluate(
            &s,
            &candidate(NotificationEvent::ClientReplied, TicketGroup::FollowedSpaces),
            100,
            NOON,
        );
        assert!(!muted.deliver);
        assert_eq!(muted.mute_reason, Some(MuteReason::Matrix));
    }

    #[test]
    fn rule_conditions_match_title_client_domain_and_priority() {
        let c = candidate(NotificationEvent::ClientReplied, TicketGroup::AssignedToMe);
        let mut rule = NotificationRule {
            id: "r".into(),
            enabled: true,
            conditions: RuleConditions {
                title_contains: vec!["outage".into(), "urgent".into()],
                ..Default::default()
            },
            action: RuleAction::Notify,
            ignore_dnd: false,
        };
        assert!(rule_matches(&rule, &c));
        rule.conditions.title_contains = vec!["P1".into()];
        assert!(!rule_matches(&rule, &c));

        let mut rule = NotificationRule {
            id: "r".into(),
            enabled: true,
            conditions: RuleConditions { client: Some("halden".into()), ..Default::default() },
            action: RuleAction::Notify,
            ignore_dnd: false,
        };
        assert!(rule_matches(&rule, &c));
        rule.conditions.client = Some("BRT".into());
        assert!(!rule_matches(&rule, &c));

        let mut rule = NotificationRule {
            id: "r".into(),
            enabled: true,
            conditions: RuleConditions {
                reporter_domain: Some("@marlowfinch.example".into()),
                ..Default::default()
            },
            action: RuleAction::Notify,
            ignore_dnd: false,
        };
        assert!(rule_matches(&rule, &c));
        rule.conditions.reporter_domain = Some("marlowfinch.example".into());
        assert!(rule_matches(&rule, &c));
        rule.conditions.reporter_domain = Some("other.example".into());
        assert!(!rule_matches(&rule, &c));

        let mut rule = NotificationRule {
            id: "r".into(),
            enabled: true,
            conditions: RuleConditions { priority: Some("highest".into()), ..Default::default() },
            action: RuleAction::Notify,
            ignore_dnd: false,
        };
        assert!(rule_matches(&rule, &c));
        rule.conditions.priority = Some("Low".into());
        assert!(!rule_matches(&rule, &c));

        rule.enabled = false;
        assert!(!rule_matches(&rule, &c));
    }

    #[test]
    fn first_matching_rule_wins_and_mute_stops() {
        let mut s = settings_no_rules();
        s.rules = vec![
            NotificationRule {
                id: "mute".into(),
                enabled: true,
                conditions: RuleConditions { title_contains: vec!["urgent".into()], ..Default::default() },
                action: RuleAction::Mute,
                ignore_dnd: true,
            },
            NotificationRule {
                id: "notify".into(),
                enabled: true,
                conditions: RuleConditions { client: Some("HAL".into()), ..Default::default() },
                action: RuleAction::NotifyWithSound,
                ignore_dnd: true,
            },
        ];
        let muted = evaluate(
            &s,
            &candidate(NotificationEvent::ClientReplied, TicketGroup::FollowedSpaces),
            100,
            NOON,
        );
        assert!(!muted.deliver);
        assert_eq!(muted.mute_reason, Some(MuteReason::Rule));

        // Disabling the first rule lets the second one match.
        s.rules[0].enabled = false;
        let d = evaluate(
            &s,
            &candidate(NotificationEvent::ClientReplied, TicketGroup::FollowedSpaces),
            100,
            NOON,
        );
        assert!(d.deliver);
        assert!(d.sound);
    }

    #[test]
    fn dnd_suppresses_normal_notifications_until_expiry() {
        let mut s = settings_no_rules();
        s.dnd = DndSettings { enabled: true, duration: DndDuration::OneHour, until: Some(1000) };
        assert!(s.dnd.active(999));
        assert!(!s.dnd.active(1000));
        let d =
            evaluate(&s, &candidate(NotificationEvent::ClientReplied, TicketGroup::AssignedToMe), 500, NOON);
        assert!(!d.deliver);
        assert_eq!(d.mute_reason, Some(MuteReason::Dnd));
        let after =
            evaluate(&s, &candidate(NotificationEvent::ClientReplied, TicketGroup::AssignedToMe), 1000, NOON);
        assert!(after.deliver);
    }

    #[test]
    fn dnd_until_turned_off_stays_active() {
        let s = DndSettings { enabled: true, duration: DndDuration::UntilTurnedOff, until: None };
        assert!(s.active(1));
        assert!(s.active(i64::MAX));
        assert!(!DndSettings { enabled: false, ..s }.active(1));
    }

    #[test]
    fn quiet_hours_weekday_and_overnight_windows() {
        // Mon-Fri 18:00 to 09:00.
        let q = QuietHours {
            enabled: true,
            days: vec![0, 1, 2, 3, 4],
            start_minute: 18 * 60,
            end_minute: 9 * 60,
        };
        let mon_noon = LocalTime { weekday: 0, minute: 12 * 60 };
        let mon_evening = LocalTime { weekday: 0, minute: 18 * 60 };
        let tue_early = LocalTime { weekday: 1, minute: 8 * 60 };
        let tue_morning = LocalTime { weekday: 1, minute: 9 * 60 };
        let sat_early = LocalTime { weekday: 5, minute: 8 * 60 };
        let sat_evening = LocalTime { weekday: 5, minute: 20 * 60 };
        assert!(!q.is_quiet(mon_noon));
        assert!(q.is_quiet(mon_evening));
        assert!(q.is_quiet(tue_early));
        assert!(!q.is_quiet(tue_morning));
        // Friday night leads into Saturday morning; Saturday night stays out.
        assert!(q.is_quiet(sat_early));
        assert!(!q.is_quiet(sat_evening));

        let all_day = QuietHours { enabled: true, days: vec![5, 6], start_minute: 0, end_minute: 0 };
        assert!(all_day.is_quiet(sat_early));
        assert!(!all_day.is_quiet(mon_noon));
    }

    #[test]
    fn quiet_hours_need_the_switch_and_days() {
        let mut q =
            QuietHours { enabled: false, days: vec![0, 1, 2, 3, 4, 5, 6], start_minute: 0, end_minute: 0 };
        assert!(!q.is_quiet(LocalTime { weekday: 2, minute: 600 }));
        q.enabled = true;
        assert!(q.is_quiet(LocalTime { weekday: 2, minute: 600 }));
        q.days.clear();
        assert!(!q.is_quiet(LocalTime { weekday: 2, minute: 600 }));
    }

    #[test]
    fn rules_can_break_through_dnd_and_quiet_hours() {
        let mut s = settings_no_rules();
        s.dnd = DndSettings { enabled: true, duration: DndDuration::UntilTurnedOff, until: None };
        s.quiet_hours =
            QuietHours { enabled: true, days: vec![0, 1, 2, 3, 4, 5, 6], start_minute: 0, end_minute: 0 };
        s.matrix.set(NotificationEvent::ClientReplied, TicketGroup::AssignedToMe, false);

        s.rules = vec![NotificationRule {
            id: "urgent".into(),
            enabled: true,
            conditions: RuleConditions { title_contains: vec!["URGENT".into()], ..Default::default() },
            action: RuleAction::NotifyWithSound,
            ignore_dnd: true,
        }];
        let d =
            evaluate(&s, &candidate(NotificationEvent::ClientReplied, TicketGroup::AssignedToMe), 100, NOON);
        assert!(d.deliver);
        assert!(d.sound);
        assert!(d.bypassed_dnd);

        s.rules[0].ignore_dnd = false;
        let blocked =
            evaluate(&s, &candidate(NotificationEvent::ClientReplied, TicketGroup::AssignedToMe), 100, NOON);
        assert!(!blocked.deliver);
        assert_eq!(blocked.mute_reason, Some(MuteReason::Dnd));

        // Without DND the quiet-hours window still blocks it.
        s.dnd.enabled = false;
        let quiet =
            evaluate(&s, &candidate(NotificationEvent::ClientReplied, TicketGroup::AssignedToMe), 100, NOON);
        assert!(!quiet.deliver);
        assert_eq!(quiet.mute_reason, Some(MuteReason::QuietHours));
    }

    #[test]
    fn matrix_notifications_still_respect_quiet_hours() {
        let mut s = settings_no_rules();
        s.quiet_hours =
            QuietHours { enabled: true, days: vec![2], start_minute: 11 * 60, end_minute: 13 * 60 };
        let d =
            evaluate(&s, &candidate(NotificationEvent::Mentioned, TicketGroup::FollowedSpaces), 100, NOON);
        assert!(!d.deliver);
        assert_eq!(d.mute_reason, Some(MuteReason::QuietHours));
    }

    #[test]
    fn priority_ranking_and_raise() {
        assert!(priority_raised(Some(&priority("Medium")), Some(&priority("Highest"))));
        assert!(priority_raised(None, Some(&priority("Low"))));
        assert!(!priority_raised(Some(&priority("High")), Some(&priority("Medium"))));
        assert!(!priority_raised(Some(&priority("High")), Some(&priority("High"))));
        assert!(!priority_raised(Some(&priority("High")), None));
    }

    #[test]
    fn comment_events_cover_mentions_notes_and_parties() {
        let me = "me-0001";
        let clients = ClientMatcher::new(["client.example"]);
        let author = UserRef {
            account_id: "cust-1".into(),
            display_name: "Client".into(),
            kind: AccountKind::Customer,
            email: Some("a@client.example".into()),
            avatar_url: None,
        };
        let colleague = UserRef {
            account_id: "agent-1".into(),
            display_name: "Colleague".into(),
            kind: AccountKind::Atlassian,
            email: Some("b@agency.example".into()),
            avatar_url: None,
        };
        let own = UserRef { account_id: me.into(), ..colleague.clone() };
        let make = |author: &UserRef, public: bool, body: serde_json::Value| Comment {
            id: "c".into(),
            issue_id: "i".into(),
            author: author.clone(),
            body_text: "text".into(),
            body_adf: body.to_string(),
            public,
            created: 1,
            updated: 1,
        };
        let text_doc = json!({"type":"doc","version":1,"content":[{"type":"paragraph","content":[{"type":"text","text":"hi"}]}]});
        assert_eq!(
            comment_event(&make(&author, true, text_doc.clone()), me, &clients),
            Some(NotificationEvent::ClientReplied)
        );
        assert_eq!(
            comment_event(&make(&colleague, true, text_doc.clone()), me, &clients),
            Some(NotificationEvent::ColleagueReplied)
        );
        assert_eq!(
            comment_event(&make(&colleague, false, text_doc.clone()), me, &clients),
            Some(NotificationEvent::InternalNote)
        );
        assert_eq!(comment_event(&make(&own, true, text_doc), me, &clients), None);

        let mention = json!({"type":"doc","version":1,"content":[{"type":"paragraph","content":[
            {"type":"mention","attrs":{"id":"me-0001","text":"@Alex"}}
        ]}]});
        assert_eq!(
            comment_event(&make(&colleague, false, mention), me, &clients),
            Some(NotificationEvent::Mentioned)
        );
        assert!(adf_mentions(&json!({"type":"mention","attrs":{"id":"me-0001"}}).to_string(), me));
        assert!(!adf_mentions("not json", me));
    }

    #[test]
    fn ticket_groups_prefer_assigned_then_watching_then_followed() {
        let issue = Issue {
            id: "1".into(),
            key: "HAL-1".into(),
            space_key: "HAL".into(),
            summary: "s".into(),
            status: Status { id: "1".into(), name: "Open".into(), category: StatusCategory::ToDo },
            priority: None,
            assignee: Some(UserRef {
                account_id: "me".into(),
                display_name: "Me".into(),
                kind: AccountKind::Atlassian,
                email: None,
                avatar_url: None,
            }),
            reporter: None,
            request_type: None,
            issue_type: None,
            labels: Vec::new(),
            resolution: None,
            components: Vec::new(),
            fix_versions: Vec::new(),
            due_date: None,
            request_participants: Vec::new(),
            request_participants_known: true,
            approvers: Vec::new(),
            approvers_known: true,
            organizations: Vec::new(),
            description_adf: None,
            created: 1,
            updated: 2,
        };
        assert_eq!(ticket_group(&issue, "me", None), TicketGroup::AssignedToMe);
        assert_eq!(ticket_group(&issue, "other", Some(&["1".into()])), TicketGroup::Watching);
        assert_eq!(ticket_group(&issue, "other", None), TicketGroup::FollowedSpaces);
    }

    #[test]
    fn validate_cleans_conditions_and_rejects_empty_rules() {
        let mut s = settings_no_rules();
        s.rules.push(NotificationRule {
            id: " ".into(),
            enabled: true,
            conditions: RuleConditions {
                title_contains: vec![" URGENT ".into(), "  ".into()],
                client: Some("  ".into()),
                reporter_domain: Some("@Example.COM".into()),
                priority: None,
            },
            action: RuleAction::Notify,
            ignore_dnd: false,
        });
        let clean = validate_notification_settings(s).unwrap();
        assert_eq!(clean.rules[0].id, "rule-1");
        assert_eq!(clean.rules[0].conditions.title_contains, vec!["URGENT"]);
        assert_eq!(clean.rules[0].conditions.client, None);
        assert_eq!(clean.rules[0].conditions.reporter_domain.as_deref(), Some("example.com"));

        let mut bad = settings_no_rules();
        bad.rules.push(NotificationRule {
            id: "empty".into(),
            enabled: true,
            conditions: RuleConditions::default(),
            action: RuleAction::Mute,
            ignore_dnd: false,
        });
        assert!(validate_notification_settings(bad).is_err());
    }

    #[test]
    fn local_time_conversion_handles_offsets() {
        // 1970-01-01 was a Thursday (weekday 3 when Monday = 0).
        let t = LocalTime::from_utc_millis(0);
        assert_eq!(t.weekday, 3);
        assert_eq!(t.minute, 0);
        let shifted = LocalTime::from_millis_with_offset(0, 120);
        assert_eq!(shifted.weekday, 3);
        assert_eq!(shifted.minute, 120);
        let late = LocalTime::from_utc_millis(23 * 60 * MINUTE_MS);
        let ahead = LocalTime::from_millis_with_offset(23 * 60 * MINUTE_MS, 120);
        assert_eq!(ahead.weekday, 4);
        assert_eq!(ahead.minute, 60);
        assert_eq!(late.weekday, 3);
    }

    #[test]
    fn coalesce_plan_flags_repeats_and_busy_passes() {
        let keys: Vec<String> =
            ["HAL-1", "HAL-1", "HAL-1", "HAL-1", "BRT-2"].iter().map(|s| (*s).to_owned()).collect();
        let plan = coalesce_groups(&keys);
        assert_eq!(plan.repeated_tickets, vec!["HAL-1"]);
        assert!(!plan.summary);
        let busy: Vec<String> = (0..6).map(|i| format!("HAL-{i}")).collect();
        let plan = coalesce_groups(&busy);
        assert!(plan.repeated_tickets.is_empty());
        assert!(plan.summary);
    }
}
