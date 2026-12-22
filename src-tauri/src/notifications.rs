//! Notification settings, history, sync evaluation and desktop delivery.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError, RwLock};

use quay_core::filter::ClientMatcher;
use quay_core::notifications::{
    LocalTime, MuteReason, NewNotification, NotificationCandidate, NotificationCounts, NotificationEvent,
    NotificationRecord, NotificationSettings, TicketGroup, comment_event, email_domain, evaluate,
    priority_raised, ticket_group,
};
use quay_core::{Comment, Issue, Millis};
use quay_platform::notifications::{
    ClickHandler, DesktopNotification, Notifier, NotifyError, PermissionState, SystemNotifier,
};
use quay_store::{Store, StoreError};
use serde::Serialize;
use specta::Type;
use tauri::{AppHandle, Runtime, State};
use tauri_specta::Event;

use crate::error::{CommandError, CommandResult};
use crate::state::AppState;

const SETTINGS_SCOPE: &str = "settings";
const KEY_NOTIFICATIONS: &str = "notifications";
/// Sync cursor holding the time the first sync established its silent baseline.
pub const BASELINE_CURSOR: &str = "notifications-baseline";
const RETENTION_MS: Millis = 30 * 24 * 60 * 60 * 1000;
const RETENTION_ROWS: usize = 500;
const DAY_MS: Millis = 86_400_000;

/// Counts pushed to the interface when the bell or muted total changes.
#[derive(Debug, Clone, Copy, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct NotificationsChanged {
    pub unread: u32,
    pub muted_today: u32,
}

impl From<NotificationCounts> for NotificationsChanged {
    fn from(counts: NotificationCounts) -> Self {
        Self { unread: counts.unread, muted_today: counts.muted_today }
    }
}

/// Settings pushed to open settings panes when saved elsewhere (for example
/// the header's Do not disturb button).
#[derive(Debug, Clone, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSettingsChanged {
    pub settings: NotificationSettings,
}

/// Emitted when a desktop notification (or the test notification) is clicked.
#[derive(Debug, Clone, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct NotificationClicked {
    pub ticket_key: Option<String>,
    pub is_test: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum NotificationPermission {
    NotDetermined,
    Denied,
    Authorized,
    Unsupported,
}

impl From<PermissionState> for NotificationPermission {
    fn from(state: PermissionState) -> Self {
        match state {
            PermissionState::NotDetermined => Self::NotDetermined,
            PermissionState::Denied => Self::Denied,
            PermissionState::Authorized => Self::Authorized,
            PermissionState::Unsupported => Self::Unsupported,
        }
    }
}

/// Result of pressing Send test notification.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TestNotificationResult {
    pub sent: bool,
    pub permission: NotificationPermission,
    pub error: Option<String>,
}

/// Raw changes collected during one sync pass. The service turns these into
/// candidates with the user's identity, client domains and Space names.
#[derive(Debug, Default)]
pub struct SyncedChanges {
    /// `(previous cached version, freshly fetched version)`. `None` means new.
    pub issue_changes: Vec<(Option<Issue>, Issue)>,
    /// New comments on existing issues, with the issue for context.
    pub new_comments: Vec<(Issue, Comment)>,
    /// Changelog author for field changes, when it could be read.
    pub issue_actors: HashMap<String, quay_core::UserRef>,
}

#[derive(Debug, Default)]
pub struct Processed {
    pub counts: NotificationCounts,
    /// History rows inserted as delivered (coalesced), newest last.
    pub records: Vec<NotificationRecord>,
}

#[derive(Debug, Clone, Default)]
struct NotificationContext {
    me: String,
    client_domains: Vec<String>,
}

#[derive(Debug)]
pub struct NotificationService {
    store: Store,
    notifier: RwLock<Arc<dyn Notifier>>,
    context: Mutex<NotificationContext>,
}

impl NotificationService {
    #[must_use]
    pub fn new(store: Store) -> Self {
        Self {
            store,
            notifier: RwLock::new(Arc::new(quay_platform::notifications::NullNotifier)),
            context: Mutex::new(NotificationContext::default()),
        }
    }

    /// Replaces the notifier, used by tests and headless harnesses.
    pub fn use_notifier(&self, notifier: Arc<dyn Notifier>) {
        *self.notifier.write().unwrap_or_else(PoisonError::into_inner) = notifier;
    }

    /// Switches from the safe no-op notifier used by headless tests to the
    /// platform notifier. Call from the main thread on macOS.
    pub fn use_system_notifier(&self) {
        self.use_notifier(Arc::new(SystemNotifier::new()));
    }

    #[must_use]
    pub fn notifier(&self) -> Arc<dyn Notifier> {
        self.notifier.read().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// Sets the signed-in account and client email domains used to classify
    /// replies and skip the user's own comments.
    pub fn set_context(&self, me: String, client_domains: Vec<String>) {
        *self.context.lock().unwrap_or_else(PoisonError::into_inner) =
            NotificationContext { me, client_domains };
    }

    /// Loads settings, falling back to defaults when absent and normalising
    /// an expired Do not disturb period.
    pub fn settings(&self) -> Result<NotificationSettings, StoreError> {
        let raw: Option<NotificationSettings> = self.store.get_kv(SETTINGS_SCOPE, KEY_NOTIFICATIONS)?;
        let mut settings = raw.unwrap_or_default();
        let now = crate::sync::now_ms();
        let mut changed = false;
        if settings.dnd.enabled && settings.dnd.until.is_some_and(|until| until <= now) {
            settings.dnd.enabled = false;
            settings.dnd.until = None;
            changed = true;
        }
        if let Ok(clean) = quay_core::notifications::validate_notification_settings(settings.clone()) {
            if clean != settings {
                settings = clean;
                changed = true;
            }
        } else {
            settings = NotificationSettings::default();
            changed = true;
        }
        if changed {
            let _ = self.store.set_kv(SETTINGS_SCOPE, KEY_NOTIFICATIONS, &settings);
        }
        Ok(settings)
    }

    pub fn save_settings(&self, settings: NotificationSettings) -> Result<NotificationSettings, String> {
        let clean = quay_core::notifications::validate_notification_settings(settings)?;
        self.store.set_kv(SETTINGS_SCOPE, KEY_NOTIFICATIONS, &clean).map_err(|e| e.to_string())?;
        Ok(clean)
    }

    /// Current permission, optionally asking the OS first if undetermined.
    pub fn permission(&self, request: bool) -> NotificationPermission {
        let notifier = self.notifier();
        let state = if request && notifier.permission() == PermissionState::NotDetermined {
            notifier.request_permission()
        } else {
            notifier.permission()
        };
        state.into()
    }

    /// Sends the unmistakable test notification through the same platform
    /// path as real notifications, bypassing every in-app switch.
    pub fn send_test(&self, sound: bool) -> TestNotificationResult {
        let notifier = self.notifier();
        let mut state = notifier.permission();
        if state == PermissionState::NotDetermined {
            state = notifier.request_permission();
        }
        match state {
            PermissionState::Authorized => {}
            PermissionState::Denied | PermissionState::NotDetermined => {
                return TestNotificationResult { sent: false, permission: state.into(), error: None };
            }
            PermissionState::Unsupported => {
                return TestNotificationResult {
                    sent: false,
                    permission: state.into(),
                    error: Some(
                        notifier
                            .unavailable_reason()
                            .unwrap_or("Desktop notifications aren't available on this system yet")
                            .into(),
                    ),
                };
            }
        }
        match notifier.send(&DesktopNotification::test(sound)) {
            Ok(()) => TestNotificationResult {
                sent: true,
                permission: NotificationPermission::Authorized,
                error: None,
            },
            Err(NotifyError::Denied) => {
                let after = notifier.permission();
                TestNotificationResult { sent: false, permission: after.into(), error: None }
            }
            Err(error) => TestNotificationResult {
                sent: false,
                permission: notifier.permission().into(),
                error: Some(error.to_string()),
            },
        }
    }

    pub fn open_settings_pane(&self) -> Result<(), String> {
        quay_platform::notifications::open_notification_settings().map_err(|e| e.to_string())
    }

    /// Current counters. Muted counts reset at local midnight.
    pub fn counts(&self, now: Millis) -> Result<NotificationCounts, StoreError> {
        let offset = quay_platform::local_utc_offset_minutes();
        let local = now + i64::from(offset) * 60_000;
        let day_start_local = local - local.rem_euclid(DAY_MS);
        let day_start = day_start_local - i64::from(offset) * 60_000;
        self.store.notification_counts(day_start)
    }

    /// Turns one sync pass into muted counters, history entries and desktop
    /// notifications. The first pass after connecting only stores a baseline.
    pub fn process_sync_batch(&self, changes: SyncedChanges, now: Millis) -> Result<Processed, StoreError> {
        let Some(baseline_at) = self.store.cursor(BASELINE_CURSOR)? else {
            self.store.set_cursor(BASELINE_CURSOR, now)?;
            return Ok(Processed { counts: self.counts(now)?, records: Vec::new() });
        };
        let settings = self.settings()?;
        let context = self.context.lock().unwrap_or_else(PoisonError::into_inner).clone();
        let clients = ClientMatcher::new(&context.client_domains);
        let spaces: HashMap<String, String> =
            self.store.list_spaces()?.into_iter().map(|space| (space.key, space.name)).collect();

        let SyncedChanges { issue_changes, new_comments, issue_actors } = changes;
        let mut candidates = Vec::new();
        for (previous, current) in issue_changes {
            let space_name =
                spaces.get(&current.space_key).cloned().unwrap_or_else(|| current.space_key.clone());
            let group = ticket_group(&current, &context.me, None);
            let reporter_domain =
                email_domain(current.reporter.as_ref().and_then(|user| user.email.as_deref()));
            let priority = current.priority.as_ref().map(|p| p.name.clone());
            let push = |event: NotificationEvent,
                        actor: Option<&quay_core::UserRef>,
                        text: &str,
                        body: Option<String>,
                        candidates: &mut Vec<NotificationCandidate>| {
                candidates.push(NotificationCandidate {
                    event,
                    issue_key: current.key.clone(),
                    issue_summary: current.summary.clone(),
                    space_key: current.space_key.clone(),
                    space_name: space_name.clone(),
                    reporter_domain: reporter_domain.clone(),
                    priority: priority.clone(),
                    group,
                    actor_account_id: actor.map(|u| u.account_id.clone()),
                    actor_name: actor.map_or_else(|| "A colleague".into(), |u| u.display_name.clone()),
                    actor_avatar_url: actor.and_then(|u| u.avatar_url.clone()),
                    text: text.into(),
                    body,
                    at: now,
                });
            };
            match previous {
                None => {
                    if current.created >= baseline_at {
                        let reporter = current.reporter.as_ref();
                        push(
                            NotificationEvent::NewTicket,
                            reporter,
                            "opened a new ticket",
                            Some(current.summary.clone()),
                            &mut candidates,
                        );
                    }
                }
                Some(previous) => {
                    // A field change I just made in Quay was refreshed into the
                    // cache; ignore it even if a sync raced the refresh.
                    if let Some(own_at) = self.store.own_written_at(&current.key)?
                        && own_at >= previous.updated
                        && current.updated <= own_at.saturating_add(5_000)
                    {
                        continue;
                    }
                    let actor = issue_actors.get(&current.key);
                    if actor.is_some_and(|user| user.account_id == context.me) {
                        continue;
                    }
                    if previous.status.id != current.status.id {
                        push(
                            NotificationEvent::StatusChanged,
                            actor,
                            "changed the status",
                            Some(format!("{} to {}", previous.status.name, current.status.name)),
                            &mut candidates,
                        );
                    }
                    if priority_raised(previous.priority.as_ref(), current.priority.as_ref()) {
                        let before = previous.priority.as_ref().map_or("None", |p| p.name.as_str());
                        let after = current.priority.as_ref().map_or("None", |p| p.name.as_str());
                        push(
                            NotificationEvent::PriorityRaised,
                            actor,
                            "raised the priority",
                            Some(format!("{before} to {after}")),
                            &mut candidates,
                        );
                    }
                    let was_me = previous.assignee.as_ref().is_some_and(|user| user.account_id == context.me);
                    let is_me = current.assignee.as_ref().is_some_and(|user| user.account_id == context.me);
                    if !was_me && is_me {
                        push(
                            NotificationEvent::AssignedToMe,
                            actor,
                            "assigned you",
                            Some(current.summary.clone()),
                            &mut candidates,
                        );
                    }
                }
            }
        }

        for (issue, comment) in new_comments {
            let Some(event) = comment_event(&comment, &context.me, &clients) else {
                continue;
            };
            let space_name = spaces.get(&issue.space_key).cloned().unwrap_or_else(|| issue.space_key.clone());
            let text = match event {
                NotificationEvent::Mentioned => "mentioned you",
                NotificationEvent::InternalNote => "posted an internal note",
                _ => "replied",
            };
            candidates.push(NotificationCandidate {
                event,
                issue_key: issue.key.clone(),
                issue_summary: issue.summary.clone(),
                space_key: issue.space_key.clone(),
                space_name,
                reporter_domain: email_domain(issue.reporter.as_ref().and_then(|user| user.email.as_deref())),
                priority: issue.priority.as_ref().map(|p| p.name.clone()),
                group: ticket_group(&issue, &context.me, None),
                actor_account_id: Some(comment.author.account_id.clone()),
                actor_name: comment.author.display_name.clone(),
                actor_avatar_url: comment.author.avatar_url.clone(),
                text: text.into(),
                body: Some(truncate(&comment.body_text, 280)),
                at: now,
            });
        }

        let offset = quay_platform::local_utc_offset_minutes();
        let local = LocalTime::from_millis_with_offset(now, offset);
        let mut delivered: Vec<(NotificationCandidate, bool)> = Vec::new();
        for candidate in candidates {
            let decision = evaluate(&settings, &candidate, now, local);
            if decision.deliver {
                delivered.push((candidate, decision.sound));
            } else {
                self.store.insert_notification(&new_notification(
                    &candidate,
                    false,
                    false,
                    decision.mute_reason,
                ))?;
            }
        }
        let coalesced = coalesce_delivered(delivered, now);
        let mut records = Vec::new();
        let notifier = self.notifier();
        for (candidate, sound) in coalesced {
            let id = self.store.insert_notification(&new_notification(&candidate, true, sound, None))?;
            let record = NotificationRecord {
                id,
                event: candidate.event,
                ticket_key: candidate.issue_key.clone(),
                ticket_summary: candidate.issue_summary.clone(),
                space_key: candidate.space_key.clone(),
                actor_account_id: candidate.actor_account_id.clone(),
                actor_name: candidate.actor_name.clone(),
                actor_avatar_url: candidate.actor_avatar_url.clone(),
                text: candidate.text.clone(),
                body: candidate.body.clone(),
                created: candidate.at,
                read: false,
                delivered: true,
                sound,
                muted_reason: None,
            };
            let desktop = DesktopNotification {
                id,
                ticket_key: candidate.issue_key.clone(),
                title: desktop_title(&candidate),
                body: desktop_body(&candidate),
                sound,
                is_test: false,
            };
            if let Err(error) = notifier.send(&desktop) {
                tracing::warn!("could not show desktop notification: {error}");
            }
            records.push(record);
        }
        let _ = self.store.prune_notifications(now.saturating_sub(RETENTION_MS), RETENTION_ROWS);
        let _ = self.store.prune_own_writes(now.saturating_sub(DAY_MS));
        Ok(Processed { counts: self.counts(now)?, records })
    }

    /// Delivered notification history for the bell popover, newest first.
    pub fn list(&self, limit: u32) -> Result<Vec<NotificationRecord>, StoreError> {
        self.store.list_notifications(limit.clamp(1, 200))
    }

    pub fn mark_read(&self, id: i64) -> Result<(), StoreError> {
        self.store.mark_notification_read(id)?;
        Ok(())
    }

    pub fn mark_all_read(&self) -> Result<(), StoreError> {
        self.store.mark_all_notifications_read()?;
        Ok(())
    }
}

fn new_notification(
    candidate: &NotificationCandidate,
    delivered: bool,
    sound: bool,
    muted_reason: Option<MuteReason>,
) -> NewNotification {
    NewNotification {
        event: candidate.event,
        ticket_key: candidate.issue_key.clone(),
        ticket_summary: candidate.issue_summary.clone(),
        space_key: candidate.space_key.clone(),
        actor_account_id: candidate.actor_account_id.clone(),
        actor_name: candidate.actor_name.clone(),
        actor_avatar_url: candidate.actor_avatar_url.clone(),
        text: candidate.text.clone(),
        body: candidate.body.clone(),
        created: candidate.at,
        delivered,
        sound,
        muted_reason,
    }
}

fn truncate(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_owned();
    }
    let mut out: String = trimmed.chars().take(max_chars).collect();
    out.push_str("...");
    out
}

fn desktop_title(candidate: &NotificationCandidate) -> String {
    if candidate.event == NotificationEvent::Summary {
        "Quay".into()
    } else {
        format!("{} {}", candidate.actor_name, candidate.text)
    }
}

fn desktop_body(candidate: &NotificationCandidate) -> String {
    if candidate.event == NotificationEvent::Summary {
        return candidate.body.clone().unwrap_or_else(|| "New notifications".into());
    }
    match &candidate.body {
        Some(detail) if !candidate.issue_key.is_empty() => {
            format!("{} - {} - {}", candidate.issue_key, candidate.issue_summary, detail)
        }
        _ if !candidate.issue_key.is_empty() => {
            format!("{} - {}", candidate.issue_key, candidate.issue_summary)
        }
        _ => candidate.issue_summary.clone(),
    }
}

/// More than three events on one ticket collapse into one entry; more than
/// five delivered entries in one sync collapse into a summary.
fn coalesce_delivered(
    items: Vec<(NotificationCandidate, bool)>,
    now: Millis,
) -> Vec<(NotificationCandidate, bool)> {
    let mut groups: Vec<(String, Vec<(NotificationCandidate, bool)>)> = Vec::new();
    for item in items {
        let key = item.0.issue_key.clone();
        if let Some((_, group)) = groups.iter_mut().find(|(existing, _)| *existing == key) {
            group.push(item);
        } else {
            groups.push((key, vec![item]));
        }
    }
    let mut out: Vec<(NotificationCandidate, bool)> = Vec::new();
    for (key, mut group) in groups {
        if group.is_empty() {
            continue;
        }
        if !key.is_empty() && group.len() > 3 {
            let count = group.len();
            let any_sound = group.iter().any(|(_, sound)| *sound);
            if let Some((mut latest, _)) = group.pop() {
                latest.text = format!("and others posted {count} updates");
                let latest_detail = latest.body.clone().unwrap_or_else(|| latest.issue_summary.clone());
                latest.body = Some(format!("{count} updates. Latest: {latest_detail}"));
                out.push((latest, any_sound));
            }
        } else {
            out.extend(group);
        }
    }
    if out.len() > 5 {
        let total = out.len();
        let any_sound = out.iter().any(|(_, sound)| *sound);
        let mut keys: Vec<String> = Vec::new();
        for (candidate, _) in &out {
            if !candidate.issue_key.is_empty() && !keys.contains(&candidate.issue_key) {
                keys.push(candidate.issue_key.clone());
            }
        }
        let listed = if keys.len() > 3 {
            format!("{}, {} and {} more", keys[0], keys[1], keys.len() - 2)
        } else {
            keys.join(", ")
        };
        let summary = NotificationCandidate {
            event: NotificationEvent::Summary,
            issue_key: String::new(),
            issue_summary: format!("{total} new notifications"),
            space_key: String::new(),
            space_name: String::new(),
            reporter_domain: None,
            priority: None,
            group: TicketGroup::FollowedSpaces,
            actor_account_id: None,
            actor_name: "Quay".into(),
            actor_avatar_url: None,
            text: format!("posted {total} new notifications"),
            body: Some(format!("{total} new notifications on {listed}")),
            at: now,
        };
        out = vec![(summary, any_sound)];
    }
    out
}

fn emit_counts<R: Runtime>(app: &AppHandle<R>, counts: NotificationCounts) {
    if let Err(error) = NotificationsChanged::from(counts).emit(app) {
        tracing::debug!("emit notifications changed failed: {error}");
    }
}

fn storage_error(error: StoreError) -> CommandError {
    CommandError::Storage(error.to_string())
}

/// Installs the desktop click callback: brings the window forward, marks the
/// row read, and tells the interface to open the ticket or settings page.
pub fn install_click_handler<R: Runtime>(app: AppHandle<R>, service: Arc<NotificationService>) {
    let notifier = service.notifier();
    let handler: ClickHandler = Arc::new(move |click| {
        if !click.is_test
            && let Some(id) = click.notification_id
        {
            let _ = service.mark_read(id);
            if let Ok(counts) = service.counts(crate::sync::now_ms()) {
                emit_counts(&app, counts);
            }
        }
        crate::tray::show_main_window(&app);
        let event = NotificationClicked { ticket_key: click.ticket_key, is_test: click.is_test };
        if let Err(error) = event.emit(&app) {
            tracing::debug!("emit notification click failed: {error}");
        }
    });
    notifier.set_click_handler(handler);
}

#[tauri::command]
pub async fn notification_settings(state: State<'_, AppState>) -> CommandResult<NotificationSettings> {
    state.notifications.settings().map_err(storage_error)
}

#[tauri::command]
pub async fn save_notification_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: NotificationSettings,
) -> CommandResult<NotificationSettings> {
    let saved = state.notifications.save_settings(settings).map_err(CommandError::Invalid)?;
    if let Err(error) = (NotificationSettingsChanged { settings: saved.clone() }).emit(&app) {
        tracing::debug!("emit notification settings failed: {error}");
    }
    Ok(saved)
}

/// Counts for the bell badge and muted total. Muted counts reset at midnight.
#[tauri::command]
pub async fn notification_counts(state: State<'_, AppState>) -> CommandResult<NotificationCounts> {
    state.notifications.counts(crate::sync::now_ms()).map_err(storage_error)
}

#[tauri::command]
pub async fn list_notifications(
    state: State<'_, AppState>,
    limit: u32,
) -> CommandResult<Vec<NotificationRecord>> {
    state.notifications.list(limit).map_err(storage_error)
}

#[tauri::command]
pub async fn mark_notification_read(
    app: AppHandle,
    state: State<'_, AppState>,
    id: i64,
) -> CommandResult<()> {
    state.notifications.mark_read(id).map_err(storage_error)?;
    let counts = state.notifications.counts(crate::sync::now_ms()).map_err(storage_error)?;
    emit_counts(&app, counts);
    Ok(())
}

#[tauri::command]
pub async fn mark_all_notifications_read(app: AppHandle, state: State<'_, AppState>) -> CommandResult<()> {
    state.notifications.mark_all_read().map_err(storage_error)?;
    let counts = state.notifications.counts(crate::sync::now_ms()).map_err(storage_error)?;
    emit_counts(&app, counts);
    Ok(())
}

/// Current OS notification permission. With `request`, asks the OS when the
/// status is still undetermined.
#[tauri::command]
pub async fn notification_permission(
    state: State<'_, AppState>,
    request: bool,
) -> CommandResult<NotificationPermission> {
    // Asking macOS can wait on the user's answer, so keep it off the async workers.
    let service = state.notifications.clone();
    tokio::task::spawn_blocking(move || service.permission(request))
        .await
        .map_err(|e| CommandError::Invalid(e.to_string()))
}

#[tauri::command]
pub async fn open_notification_settings() -> CommandResult<()> {
    quay_platform::notifications::open_notification_settings()
        .map_err(|e| CommandError::Invalid(e.to_string()))
}

/// Sends the unmistakable test notification through the real desktop path,
/// bypassing the master switch, Do not disturb and quiet hours.
#[tauri::command]
pub async fn send_test_notification(
    state: State<'_, AppState>,
    sound: bool,
) -> CommandResult<TestNotificationResult> {
    let service = state.notifications.clone();
    tokio::task::spawn_blocking(move || service.send_test(sound))
        .await
        .map_err(|e| CommandError::Invalid(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use quay_core::notifications::{DndSettings, NotificationMatrix, QuietHours, RuleAction};
    use quay_jira::JiraClient;
    use quay_mock::{Fixtures, JIRA_EMAIL, JIRA_TOKEN, MockServer};
    use secrecy::SecretString;

    use crate::sync::{SyncEngine, SyncSink, SyncStatus, Watch, now_ms};

    const ME: &str = "me-0001";
    const CUSTOMER: &str = "cust-0001";
    const COLLEAGUE: &str = "priya-0002";

    #[derive(Default)]
    struct FakeNotifier {
        sent: Mutex<Vec<DesktopNotification>>,
        permission: Mutex<Option<PermissionState>>,
        requests: AtomicUsize,
        handler: Mutex<Option<ClickHandler>>,
    }

    impl FakeNotifier {
        fn set_permission(&self, state: PermissionState) {
            *self.permission.lock().unwrap() = Some(state);
        }

        fn sent(&self) -> Vec<DesktopNotification> {
            self.sent.lock().unwrap().clone()
        }
    }

    impl Notifier for FakeNotifier {
        fn permission(&self) -> PermissionState {
            self.permission.lock().unwrap().unwrap_or(PermissionState::Authorized)
        }

        fn request_permission(&self) -> PermissionState {
            self.requests.fetch_add(1, Ordering::Relaxed);
            let next = match self.permission() {
                PermissionState::NotDetermined => PermissionState::Authorized,
                other => other,
            };
            self.set_permission(next);
            next
        }

        fn send(&self, notification: &DesktopNotification) -> Result<(), NotifyError> {
            if self.permission() != PermissionState::Authorized {
                return Err(NotifyError::Denied);
            }
            self.sent.lock().unwrap().push(notification.clone());
            Ok(())
        }

        fn set_click_handler(&self, handler: ClickHandler) {
            *self.handler.lock().unwrap() = Some(handler);
        }
    }

    struct Recorder;

    impl SyncSink for Recorder {
        fn status(&self, _: &SyncStatus) {}
        fn changed(&self, _: crate::sync::CacheChanged) {}
    }

    struct Harness {
        server: MockServer,
        store: Store,
        service: Arc<NotificationService>,
        fake: Arc<FakeNotifier>,
        engine: Arc<SyncEngine>,
    }

    fn all_matrix(allow: bool) -> NotificationMatrix {
        let mut matrix = NotificationMatrix::defaults();
        for event in NotificationEvent::rows() {
            for group in TicketGroup::columns() {
                matrix.set(*event, *group, allow);
            }
        }
        matrix
    }

    fn permissive() -> NotificationSettings {
        let mut settings = NotificationSettings::default();
        settings.rules.clear();
        settings.matrix = all_matrix(true);
        settings.dnd.enabled = false;
        settings.quiet_hours.enabled = false;
        settings
    }

    async fn setup(settings: NotificationSettings) -> Harness {
        let server = MockServer::start(Fixtures::standard(now_ms())).await.unwrap();
        let client =
            JiraClient::new(&server.base_url(), JIRA_EMAIL, &SecretString::from(JIRA_TOKEN)).unwrap();
        let store = Store::open_in_memory().unwrap();
        store.set_kv(SETTINGS_SCOPE, KEY_NOTIFICATIONS, &settings).unwrap();
        let service = Arc::new(NotificationService::new(store.clone()));
        let fake = Arc::new(FakeNotifier::default());
        service.use_notifier(fake.clone());
        service.set_context(ME.into(), Vec::new());
        let engine = SyncEngine::with_notifications(client, store.clone(), Some(service.clone()));
        engine.watch(vec![Watch::new("project = HAL", 100, true)]).await.unwrap();
        Harness { server, store, service, fake, engine }
    }

    async fn poll(h: &Harness) {
        h.engine.poll_once(&Recorder).await.unwrap();
    }

    /// The first sync establishes a silent baseline.
    async fn baseline(h: &Harness) {
        poll(h).await;
        assert!(h.service.list(100).unwrap().is_empty());
        assert!(h.fake.sent().is_empty());
        assert!(h.store.cursor(BASELINE_CURSOR).unwrap().is_some());
    }

    fn advance(h: &Harness, millis: i64) -> i64 {
        let at = now_ms() + millis;
        h.server.state().set_now(at);
        at
    }

    #[tokio::test]
    async fn first_sync_and_reconnect_are_silent_baselines() {
        let h = setup(permissive()).await;
        assert_eq!(h.store.cursor(BASELINE_CURSOR).unwrap(), None);
        baseline(&h).await;
        // Nothing changed: still quiet.
        poll(&h).await;
        assert!(h.service.list(100).unwrap().is_empty());

        // Reconnecting clears synced data and the baseline marker, so the
        // full refetch is silent again.
        h.store.clear_synced_data().unwrap();
        poll(&h).await;
        assert!(h.service.list(100).unwrap().is_empty());
        assert!(h.fake.sent().is_empty());
        assert_eq!(h.service.counts(now_ms()).unwrap().unread, 0);
    }

    #[tokio::test]
    async fn comment_events_cover_client_colleague_internal_note_and_mention() {
        let h = setup(permissive()).await;
        baseline(&h).await;

        advance(&h, 60_000);
        h.server.state().add_comment("HAL-1", CUSTOMER, "Still broken at Leeds", true);
        poll(&h).await;
        let list = h.service.list(100).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].event, NotificationEvent::ClientReplied);
        assert_eq!(list[0].actor_name, "Mark Ellis");
        assert_eq!(list[0].ticket_key, "HAL-1");
        assert!(!list[0].read);
        let sent = h.fake.sent();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].ticket_key, "HAL-1");
        assert!(!sent[0].is_test);

        advance(&h, 120_000);
        h.server.state().add_comment("HAL-1", COLLEAGUE, "Looking into it now", true);
        poll(&h).await;
        let list = h.service.list(100).unwrap();
        assert_eq!(list[0].event, NotificationEvent::ColleagueReplied);
        assert_eq!(list[0].actor_name, "Priya Nair");

        advance(&h, 180_000);
        h.server.state().add_comment("HAL-1", COLLEAGUE, "Checked the queue internally", false);
        poll(&h).await;
        let list = h.service.list(100).unwrap();
        assert_eq!(list[0].event, NotificationEvent::InternalNote);
        assert_eq!(list[0].text, "posted an internal note");

        advance(&h, 240_000);
        h.server.state().add_mention_comment("HAL-1", COLLEAGUE, ME, "Can you take this one?", false);
        poll(&h).await;
        let list = h.service.list(100).unwrap();
        assert_eq!(list.len(), 4);
        assert_eq!(list[0].event, NotificationEvent::Mentioned);
        assert_eq!(list[0].text, "mentioned you");
        // Only one desktop notification per delivered row, newest last.
        assert_eq!(h.fake.sent().len(), 4);
    }

    #[tokio::test]
    async fn my_own_comments_and_quick_action_field_changes_are_ignored() {
        let h = setup(permissive()).await;
        baseline(&h).await;

        let t1 = advance(&h, 60_000);
        h.server.state().add_comment("HAL-1", ME, "I am on it", true);
        h.server.state().add_comment("HAL-1", ME, "Internal reminder", false);
        poll(&h).await;
        assert!(h.service.list(100).unwrap().is_empty());
        assert!(h.fake.sent().is_empty());

        // Simulate a quick action: Jira records my status change and the app
        // notes the write before refreshing the cache.
        let wrote_at = t1 + 1000;
        h.server.state().set_now(wrote_at);
        h.store.note_own_write("HAL-1", wrote_at).unwrap();
        assert!(h.server.state().set_status_as("HAL-1", ME, "In progress"));
        poll(&h).await;
        assert!(h.service.list(100).unwrap().is_empty());
        assert!(h.fake.sent().is_empty());

        // A field change by me made outside the app is identified from the
        // changelog author and ignored too.
        h.server.state().set_now(wrote_at + 1000);
        assert!(h.server.state().set_status_as("HAL-1", ME, "Resolved"));
        poll(&h).await;
        assert!(h.service.list(100).unwrap().is_empty());
        assert!(h.fake.sent().is_empty());
    }

    #[tokio::test]
    async fn assigned_status_priority_and_new_ticket_events() {
        let h = setup(permissive()).await;
        baseline(&h).await;

        advance(&h, 60_000);
        assert!(h.server.state().set_assignee_as("HAL-3", COLLEAGUE, Some(ME)));
        poll(&h).await;
        let list = h.service.list(100).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].event, NotificationEvent::AssignedToMe);
        assert_eq!(list[0].ticket_key, "HAL-3");
        assert_eq!(list[0].text, "assigned you");
        assert_eq!(list[0].actor_name, "Priya Nair");

        advance(&h, 120_000);
        assert!(h.server.state().set_status_as("HAL-1", COLLEAGUE, "In progress"));
        poll(&h).await;
        assert_eq!(h.service.list(100).unwrap()[0].event, NotificationEvent::StatusChanged);

        advance(&h, 180_000);
        assert!(h.server.state().set_priority_as("HAL-1", COLLEAGUE, "Highest"));
        poll(&h).await;
        let list = h.service.list(100).unwrap();
        assert_eq!(list[0].event, NotificationEvent::PriorityRaised);
        assert!(list[0].body.as_deref().unwrap_or("").contains("Highest"));

        // Lowering the priority must not notify again.
        let before_lower = h.service.list(100).unwrap().len();
        advance(&h, 240_000);
        assert!(h.server.state().set_priority_as("HAL-1", COLLEAGUE, "Low"));
        poll(&h).await;
        assert_eq!(h.service.list(100).unwrap().len(), before_lower);

        // A new ticket is reported once, with no historical comments flooding.
        advance(&h, 300_000);
        let key = h.server.state().add_issue("HAL", "New scanner for Bradford depot", CUSTOMER).unwrap();
        poll(&h).await;
        let list = h.service.list(100).unwrap();
        let new_ticket: Vec<_> = list.iter().filter(|n| n.event == NotificationEvent::NewTicket).collect();
        assert_eq!(new_ticket.len(), 1);
        assert_eq!(new_ticket[0].ticket_key, key);
        assert_eq!(new_ticket[0].actor_name, "Mark Ellis");
        assert_eq!(new_ticket[0].ticket_summary, "New scanner for Bradford depot");
    }

    #[tokio::test]
    async fn matrix_off_records_muted_count_without_history_or_desktop() {
        let mut settings = permissive();
        settings.matrix = all_matrix(false);
        let h = setup(settings).await;
        baseline(&h).await;

        advance(&h, 60_000);
        h.server.state().add_comment("HAL-1", CUSTOMER, "Any update?", true);
        poll(&h).await;
        assert!(h.service.list(100).unwrap().is_empty());
        assert!(h.fake.sent().is_empty());
        let counts = h.service.counts(now_ms()).unwrap();
        assert_eq!(counts.unread, 0);
        assert!(counts.muted_today >= 1);
        let muted_rows = h.store.muted_notifications_since(0).unwrap();
        assert_eq!(muted_rows, 1);
    }

    #[tokio::test]
    async fn rule_order_mute_and_breakthrough_work_with_sync_changes() {
        let mut settings = permissive();
        settings.rules = vec![
            quay_core::notifications::NotificationRule {
                id: "mute".into(),
                enabled: true,
                conditions: quay_core::notifications::RuleConditions {
                    title_contains: vec!["scanner".into()],
                    ..Default::default()
                },
                action: RuleAction::Mute,
                ignore_dnd: false,
            },
            quay_core::notifications::NotificationRule {
                id: "urgent".into(),
                enabled: true,
                conditions: quay_core::notifications::RuleConditions {
                    title_contains: vec!["scanner".into()],
                    ..Default::default()
                },
                action: RuleAction::NotifyWithSound,
                ignore_dnd: true,
            },
        ];
        settings.dnd = DndSettings {
            enabled: true,
            duration: quay_core::notifications::DndDuration::UntilTurnedOff,
            until: None,
        };
        settings.quiet_hours = QuayHoursAllDay::all_day();
        let h = setup(settings).await;
        baseline(&h).await;

        advance(&h, 60_000);
        // Title contains both "scanner" (first rule) and "URGENT" (second
        // rule): first match wins, so it is muted.
        h.server.state().add_comment("HAL-1", CUSTOMER, "Scanner down", true);
        poll(&h).await;
        assert!(h.service.list(100).unwrap().is_empty());
        assert_eq!(h.store.muted_notifications_since(0).unwrap(), 1);

        // Disable the mute rule: the urgent sound rule breaks through DND and
        // quiet hours, even though the matrix is unrelated.
        let mut settings = h.service.settings().unwrap();
        settings.rules[0].enabled = false;
        h.service.save_settings(settings).unwrap();
        advance(&h, 120_000);
        h.server.state().add_comment("HAL-1", CUSTOMER, "Still down", true);
        poll(&h).await;
        let list = h.service.list(100).unwrap();
        assert_eq!(list.len(), 1);
        assert!(list[0].sound);
        assert_eq!(h.fake.sent().len(), 1);
        assert!(h.fake.sent()[0].sound);
    }

    #[tokio::test]
    async fn bursts_on_one_ticket_coalesce_and_busy_syncs_become_a_summary() {
        let h = setup(permissive()).await;
        baseline(&h).await;

        advance(&h, 60_000);
        for text in ["One", "Two", "Three", "Four"] {
            h.server.state().add_comment("HAL-1", CUSTOMER, text, true);
        }
        poll(&h).await;
        let list = h.service.list(100).unwrap();
        assert_eq!(list.len(), 1, "four updates on one ticket become one row");
        assert_eq!(list[0].event, NotificationEvent::ClientReplied);
        assert!(list[0].text.contains("4 updates"));
        assert_eq!(h.fake.sent().len(), 1);

        // Six different tickets in one sync become a single summary.
        advance(&h, 120_000);
        for key in ["HAL-1", "HAL-2", "HAL-6", "HAL-7", "HAL-9", "HAL-11"] {
            h.server.state().add_comment(key, CUSTOMER, "Ping", true);
        }
        poll(&h).await;
        let list = h.service.list(100).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].event, NotificationEvent::Summary);
        assert_eq!(list[0].ticket_key, "");
        assert_eq!(list[0].actor_name, "Quay");
        assert!(list[0].text.contains("6 new notifications"));
        assert_eq!(h.fake.sent().len(), 2);
        assert!(!h.fake.sent()[1].ticket_key.is_empty() || h.fake.sent()[1].title == "Quay");
    }

    #[tokio::test]
    async fn test_notification_bypasses_switches_and_reports_permission() {
        let mut settings = permissive();
        settings.master_enabled = false;
        settings.dnd = DndSettings {
            enabled: true,
            duration: quay_core::notifications::DndDuration::UntilTurnedOff,
            until: None,
        };
        settings.quiet_hours = QuayHoursAllDay::all_day();
        let h = setup(settings).await;
        let result = h.service.send_test(true);
        assert!(result.sent);
        assert_eq!(result.permission, NotificationPermission::Authorized);
        let sent = h.fake.sent();
        assert_eq!(sent.len(), 1);
        assert!(sent[0].is_test);
        assert!(sent[0].sound);
        assert_eq!(sent[0].title, "Test notification");
        assert_eq!(sent[0].body, "Notifications from Quay are working. Click to come back.");
        assert!(h.service.list(100).unwrap().is_empty());

        // Not determined asks the OS once, then sends.
        let h2 = setup(permissive()).await;
        h2.fake.set_permission(PermissionState::NotDetermined);
        let result = h2.service.send_test(false);
        assert!(result.sent);
        assert_eq!(h2.fake.requests.load(Ordering::Relaxed), 1);
        assert!(!h2.fake.sent()[0].sound);

        // Denied stays denied and sends nothing.
        let h3 = setup(permissive()).await;
        h3.fake.set_permission(PermissionState::Denied);
        let result = h3.service.send_test(false);
        assert!(!result.sent);
        assert_eq!(result.permission, NotificationPermission::Denied);
        assert!(h3.fake.sent().is_empty());

        let h4 = setup(permissive()).await;
        h4.fake.set_permission(PermissionState::Unsupported);
        let result = h4.service.send_test(false);
        assert!(!result.sent);
        assert_eq!(result.permission, NotificationPermission::Unsupported);
        assert!(result.error.is_some());
    }

    struct QuayHoursAllDay;

    impl QuayHoursAllDay {
        fn all_day() -> QuietHours {
            QuietHours { enabled: true, days: (0..7).collect(), start_minute: 0, end_minute: 0 }
        }
    }
}
