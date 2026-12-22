//! App state: the cache, the keychain and the signed-in Jira session.

use std::sync::{Arc, Mutex as StdMutex, PoisonError};
use std::time::Duration;

use quay_core::Millis;
use quay_core::dashboard::{Dashboard, normalise_dashboard_icon};
use quay_core::notifications::NotificationCounts;
use quay_core::tempo::{TEMPO_DAILY_TARGET_DEFAULT, TEMPO_DAILY_TARGET_MAX};
use quay_jira::JiraClient;
use quay_platform::{SecretKind, Secrets};
use quay_store::Store;
use quay_tempo::{TempoClient, TempoError};
use secrecy::SecretString;
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Runtime};
use tauri_specta::Event;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::error::{CommandError, CommandResult};
use crate::notifications::{NotificationService, NotificationsChanged};
use crate::supervisor::{Scope, Supervisor};
use crate::sync::{CacheChanged, SyncEngine, SyncSink, SyncStatus, Watch, now_ms};
use crate::tempo::{TEMPO_POLL_INTERVAL, TempoEngine, today_utc};

pub const SETTINGS: &str = "settings";
pub const UI: &str = "ui";
const KEY_CONNECTION: &str = "connection";
const KEY_DASHBOARDS: &str = "dashboards";
const KEY_COUNT_STATUSES: &str = "spaceCountStatuses";
const KEY_CLIENT_DOMAINS: &str = "clientDomains";
pub(crate) const KEY_TEMPO_CONNECTION: &str = "tempoConnection";
pub(crate) const KEY_TEMPO_DAILY_TARGET: &str = "tempoDailyTargetSeconds";
const TEMPO_DEFAULT_BASE_URL: &str = "https://api.tempo.io/4";

const POLL_INTERVAL: Duration = Duration::from_secs(45);
const SPACES_INTERVAL: Duration = Duration::from_secs(30 * 60);

/// The connected Jira site and who we are on it. The token lives in the keychain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    /// Site root, e.g. `https://example.atlassian.net/`.
    pub site: String,
    pub email: String,
    pub account_id: String,
    pub display_name: String,
    pub time_zone: Option<String>,
}

/// The connected Tempo account. The token lives in the keychain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TempoConnection {
    /// Tempo v4 root, e.g. `https://api.tempo.io/4`.
    pub base_url: String,
    pub last_synced: Option<Millis>,
    pub last_error: Option<String>,
    /// Jira account this Tempo connection belongs to, absent in older settings.
    #[serde(default)]
    pub account_id: Option<String>,
}

#[derive(Debug)]
pub struct Session {
    pub connection: Connection,
    pub engine: Arc<SyncEngine>,
    /// Dropping the session cancels its background tasks.
    scope: Scope,
    tempo: Option<TempoHandle>,
}

#[derive(Debug)]
struct TempoHandle {
    engine: Arc<TempoEngine>,
    cancel: CancellationToken,
}

impl Session {
    fn stop_tempo(&mut self) {
        if let Some(handle) = self.tempo.take() {
            handle.cancel.cancel();
        }
    }

    pub fn poke_tempo(&self) {
        if let Some(handle) = &self.tempo {
            handle.engine.poke();
        }
    }
}

/// How long a command waits for the saved session to resume at startup.
const SESSION_WAIT: std::time::Duration = std::time::Duration::from_secs(10);
const SESSION_POLL: std::time::Duration = std::time::Duration::from_millis(200);

#[derive(Debug)]
pub struct AppState {
    pub store: Store,
    pub secrets: Secrets,
    pub supervisor: Supervisor,
    pub session: Mutex<Option<Session>>,
    pub status: Arc<StdMutex<SyncStatus>>,
    pub ai: crate::ai::AiRuntime,
    pub ai_endpoints: crate::ai::AiEndpoints,
    /// Recent quick action runs that can still be undone (bounded, in memory).
    pub undo: StdMutex<crate::actions::UndoStore>,
    pub notifications: Arc<NotificationService>,
    pub tracking: crate::activity::TrackingRuntime,
    pub(crate) integrations: Mutex<crate::integrations::IntegrationRuntime>,
    pub(crate) integration_scope: Scope,
    pub(crate) ticket_writes: crate::ticket::TicketWriteLocks,
}

impl AppState {
    /// The live Jira session's connection and client. At startup the
    /// interface can ask before the saved session has resumed, so when a
    /// connection is saved this waits up to `SESSION_WAIT` for it.
    pub async fn live_session(&self) -> CommandResult<(Connection, JiraClient)> {
        let mut waited = std::time::Duration::ZERO;
        loop {
            {
                let session = self.session.lock().await;
                if let Some(session) = session.as_ref() {
                    return Ok((session.connection.clone(), session.engine.client().clone()));
                }
            }
            if waited >= SESSION_WAIT || self.connection().await?.is_none() {
                return Err(CommandError::NotConnected);
            }
            tokio::time::sleep(SESSION_POLL).await;
            waited += SESSION_POLL;
        }
    }

    #[must_use]
    pub fn new(store: Store, secrets: Secrets, supervisor: Supervisor) -> Self {
        let integration_scope = supervisor.scope("integrations");
        let notifications = Arc::new(NotificationService::new(store.clone()));
        let tracking = crate::activity::TrackingRuntime::new(store.clone(), supervisor.clone());
        Self {
            store,
            secrets,
            supervisor,
            session: Mutex::new(None),
            status: Arc::new(StdMutex::new(SyncStatus::off())),
            ai: crate::ai::AiRuntime::new(),
            ai_endpoints: crate::ai::AiEndpoints::default(),
            undo: StdMutex::new(crate::actions::UndoStore::default()),
            notifications,
            tracking,
            integrations: Mutex::new(crate::integrations::IntegrationRuntime::default()),
            integration_scope,
            ticket_writes: crate::ticket::TicketWriteLocks::default(),
        }
    }

    /// Runs a store call on the blocking pool.
    pub async fn db<T, F>(&self, f: F) -> CommandResult<T>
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

    pub async fn connection(&self) -> CommandResult<Option<Connection>> {
        self.db(|s| s.get_kv(SETTINGS, KEY_CONNECTION)).await
    }

    pub async fn tempo_connection(&self) -> CommandResult<Option<TempoConnection>> {
        self.db(|s| s.get_kv(SETTINGS, KEY_TEMPO_CONNECTION)).await
    }

    /// A Tempo client for the saved connection, or `None` when Tempo isn't
    /// set up. Reads the token from the keychain only when settings exist.
    pub async fn tempo_client(&self) -> CommandResult<Option<TempoClient>> {
        let Some(settings) = self.tempo_connection().await? else {
            return Ok(None);
        };
        let Some(token) = self.secrets.get(SecretKind::TempoToken)? else {
            return Ok(None);
        };
        let client = TempoClient::new(&settings.base_url, &token).map_err(tempo_error)?;
        Ok(Some(client))
    }

    /// The saved daily target, defaulting to 7h 30m and bounded to one day.
    pub async fn tempo_daily_target(&self) -> CommandResult<u32> {
        let saved: Option<u32> = self.db(|s| s.get_kv(SETTINGS, KEY_TEMPO_DAILY_TARGET)).await?;
        Ok(saved.unwrap_or(TEMPO_DAILY_TARGET_DEFAULT).min(TEMPO_DAILY_TARGET_MAX))
    }

    pub async fn set_tempo_daily_target<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        seconds: u32,
    ) -> CommandResult<()> {
        let clamped = seconds.min(TEMPO_DAILY_TARGET_MAX);
        self.db(move |s| s.set_kv(SETTINGS, KEY_TEMPO_DAILY_TARGET, &clamped)).await?;
        let sink = TauriSink { app: app.clone(), status: self.status.clone() };
        sink.changed(CacheChanged { worklogs: true, ..CacheChanged::default() });
        Ok(())
    }

    pub async fn dashboards(&self) -> CommandResult<Vec<Dashboard>> {
        let saved: Option<Vec<Dashboard>> = self.db(|s| s.get_kv(UI, KEY_DASHBOARDS)).await?;
        let mut list = saved.unwrap_or_else(|| vec![Dashboard::starter()]);
        for dashboard in &mut list {
            dashboard.icon = normalise_dashboard_icon(&dashboard.icon).to_owned();
        }
        Ok(list)
    }

    pub async fn save_dashboards(&self, dashboards: Vec<Dashboard>) -> CommandResult<()> {
        let dashboards: Vec<Dashboard> = dashboards
            .into_iter()
            .map(|mut dashboard| {
                dashboard.icon = normalise_dashboard_icon(&dashboard.icon).to_owned();
                dashboard
            })
            .collect();
        self.db(move |s| s.set_kv(UI, KEY_DASHBOARDS, &dashboards)).await
    }

    /// Statuses counted next to each Space: assigned to me, in one of these.
    pub async fn count_statuses(&self) -> CommandResult<Vec<String>> {
        let saved: Option<Vec<String>> = self.db(|s| s.get_kv(SETTINGS, KEY_COUNT_STATUSES)).await?;
        Ok(saved.unwrap_or_else(|| vec!["Open".to_owned()]))
    }

    pub async fn set_count_statuses(&self, statuses: Vec<String>) -> CommandResult<()> {
        self.db(move |s| s.set_kv(SETTINGS, KEY_COUNT_STATUSES, &statuses)).await
    }

    pub async fn client_domains(&self) -> CommandResult<Vec<String>> {
        let saved: Option<Vec<String>> = self.db(|s| s.get_kv(SETTINGS, KEY_CLIENT_DOMAINS)).await?;
        Ok(saved.unwrap_or_default())
    }

    /// Every query the sync loop should keep fresh.
    pub async fn watched_queries(&self) -> CommandResult<Vec<Watch>> {
        let mut out: Vec<Watch> = self
            .dashboards()
            .await?
            .iter()
            .flat_map(|d| {
                d.ticket_panels()
                    .map(|(p, f)| Watch::new(panel_query(f), p.sync_depth(), true))
                    .collect::<Vec<_>>()
            })
            .collect();
        // Counts only need membership, not comments.
        out.push(Watch::new(count_query(&self.count_statuses().await?), 500, false));
        Ok(out)
    }

    /// Tells the running session about changed dashboards or settings.
    pub async fn rewatch(&self) -> CommandResult<()> {
        let queries = self.watched_queries().await?;
        let engine = self.session.lock().await.as_ref().map(|s| s.engine.clone());
        if let Some(engine) = engine {
            engine.watch(queries).await.map_err(|e| CommandError::Storage(e.to_string()))?;
        }
        Ok(())
    }

    /// Validates the credentials, saves them and starts syncing.
    pub async fn connect<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        site: &str,
        email: &str,
        token: SecretString,
    ) -> CommandResult<Connection> {
        let client = JiraClient::new(site, email.trim(), &token).map_err(jira_error)?;
        let me = client.myself().await.map_err(jira_error)?;
        let connection = Connection {
            site: client.site().to_string(),
            email: email.trim().to_owned(),
            account_id: me.user.account_id,
            display_name: me.user.display_name,
            time_zone: me.time_zone,
        };
        self.secrets.set(SecretKind::JiraToken, &token)?;
        let saved = connection.clone();
        self.db(move |s| {
            let previous: Option<Connection> = s.get_kv(SETTINGS, KEY_CONNECTION)?;
            if previous.is_none_or(|p| p.site != saved.site || p.account_id != saved.account_id) {
                s.clear_synced_data()?;
            }
            s.set_kv(SETTINGS, KEY_CONNECTION, &saved)
        })
        .await?;
        self.start(app, connection.clone(), client).await?;
        Ok(connection)
    }

    /// Resumes the saved session at startup. Missing token or settings mean
    /// "not connected", which isn't an error.
    pub async fn resume<R: Runtime>(&self, app: &AppHandle<R>) -> CommandResult<bool> {
        let Some(connection) = self.connection().await? else { return Ok(false) };
        let Some(token) = self.secrets.get(SecretKind::JiraToken)? else { return Ok(false) };
        let client = JiraClient::new(&connection.site, &connection.email, &token).map_err(jira_error)?;
        self.start(app, connection, client).await?;
        Ok(true)
    }

    /// Validates the Tempo token, saves it and starts Tempo sync in the open
    /// session. Needs a Jira connection first so worklogs can be attributed.
    pub async fn connect_tempo<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        token: SecretString,
    ) -> CommandResult<TempoConnection> {
        let connection = self.connection().await?.ok_or(CommandError::NotConnected)?;
        let base_url = tempo_base_url(&connection.site);
        let client = TempoClient::new(&base_url, &token).map_err(tempo_error)?;
        let today = today_utc(now_ms());
        client.worklogs(&connection.account_id, &today, &today).await.map_err(tempo_error)?;
        let settings = TempoConnection {
            base_url,
            last_synced: None,
            last_error: None,
            account_id: Some(connection.account_id.clone()),
        };
        self.secrets.set(SecretKind::TempoToken, &token)?;
        let saved = settings.clone();
        self.db(move |s| s.set_kv(SETTINGS, KEY_TEMPO_CONNECTION, &saved)).await?;
        let mut session = self.session.lock().await;
        if let Some(session) = session.as_mut() {
            self.spawn_tempo(app, session, token, &settings)?;
        }
        Ok(settings)
    }

    /// Stops Tempo sync, forgets the token and settings, and clears worklogs.
    pub async fn disconnect_tempo<R: Runtime>(&self, app: &AppHandle<R>) -> CommandResult<()> {
        {
            let mut session = self.session.lock().await;
            if let Some(session) = session.as_mut() {
                session.stop_tempo();
            }
        }
        self.secrets.delete(SecretKind::TempoToken)?;
        self.db(|s| {
            s.delete_kv(SETTINGS, KEY_TEMPO_CONNECTION)?;
            s.delete_kv(SETTINGS, KEY_TEMPO_DAILY_TARGET)?;
            s.clear_worklogs()?;
            Ok(())
        })
        .await?;
        let sink = TauriSink { app: app.clone(), status: self.status.clone() };
        sink.changed(CacheChanged { worklogs: true, ..CacheChanged::default() });
        Ok(())
    }

    pub async fn disconnect<R: Runtime>(&self, app: &AppHandle<R>) -> CommandResult<()> {
        *self.session.lock().await = None;
        self.secrets.delete(SecretKind::JiraToken)?;
        self.db(|s| {
            s.delete_kv(SETTINGS, KEY_CONNECTION)?;
            s.clear_synced_data()
        })
        .await?;
        let sink = TauriSink { app: app.clone(), status: self.status.clone() };
        sink.status(&SyncStatus::off());
        Ok(())
    }

    async fn start<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        connection: Connection,
        client: JiraClient,
    ) -> CommandResult<()> {
        let domains = self.client_domains().await.unwrap_or_default();
        self.notifications.set_context(connection.account_id.clone(), domains);
        let engine =
            SyncEngine::with_notifications(client, self.store.clone(), Some(self.notifications.clone()));
        engine
            .watch(self.watched_queries().await?)
            .await
            .map_err(|e| CommandError::Storage(e.to_string()))?;
        let scope = self.supervisor.scope("jira-session");
        let sink: Arc<dyn SyncSink> = Arc::new(TauriSink { app: app.clone(), status: self.status.clone() });

        let spaces_engine = engine.clone();
        let spaces_sink = sink.clone();
        scope.spawn("spaces", async move {
            loop {
                match spaces_engine.sync_spaces(spaces_sink.as_ref()).await {
                    Ok(()) => {
                        if let Err(e) =
                            spaces_engine.extract_pending_space_colours(spaces_sink.as_ref()).await
                        {
                            tracing::warn!("Space logo extraction failed: {e}");
                        }
                    }
                    Err(e) => tracing::warn!("spaces sync failed: {e}"),
                }
                tokio::time::sleep(SPACES_INTERVAL).await;
            }
        });
        scope.spawn("sync", engine.clone().run(sink, POLL_INTERVAL, scope.token()));

        let mut session = Session { connection, engine, scope, tempo: None };
        self.attach_saved_tempo(app, &mut session).await;

        // Replacing the session drops the old scope, which cancels its tasks.
        *self.session.lock().await = Some(session);
        Ok(())
    }

    /// Starts Tempo sync in a session when a Tempo token and settings exist.
    /// Settings saved for a different Jira account are forgotten. Problems
    /// reading or building Tempo never stop the Jira session.
    async fn attach_saved_tempo<R: Runtime>(&self, app: &AppHandle<R>, session: &mut Session) {
        let mut settings = match self.tempo_connection().await {
            Ok(Some(settings)) => settings,
            Ok(None) => return,
            Err(e) => {
                tracing::warn!("could not read Tempo settings: {e}");
                return;
            }
        };
        match tempo_owner_decision(settings.account_id.as_deref(), &session.connection.account_id) {
            TempoOwner::Keep => {}
            TempoOwner::Adopt => {
                settings.account_id = Some(session.connection.account_id.clone());
                let saved = settings.clone();
                if let Err(e) = self.db(move |s| s.set_kv(SETTINGS, KEY_TEMPO_CONNECTION, &saved)).await {
                    tracing::warn!("could not save Tempo owner: {e}");
                }
            }
            TempoOwner::Forget => {
                tracing::info!("forgetting Tempo connection saved for a different Jira account");
                if let Err(e) = self.secrets.delete(SecretKind::TempoToken) {
                    tracing::warn!("could not delete Tempo token: {e}");
                    return;
                }
                if let Err(e) = self
                    .db(|s| {
                        s.delete_kv(SETTINGS, KEY_TEMPO_CONNECTION)?;
                        s.delete_kv(SETTINGS, KEY_TEMPO_DAILY_TARGET)?;
                        s.clear_worklogs()?;
                        Ok(())
                    })
                    .await
                {
                    tracing::warn!("could not clear Tempo settings: {e}");
                }
                return;
            }
        }
        let token = match self.secrets.get(SecretKind::TempoToken) {
            Ok(Some(token)) => token,
            Ok(None) => return,
            Err(e) => {
                tracing::warn!("could not read Tempo token: {e}");
                return;
            }
        };
        if let Err(e) = self.spawn_tempo(app, session, token, &settings) {
            tracing::warn!("could not start Tempo sync: {e}");
        }
    }

    fn spawn_tempo<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        session: &mut Session,
        token: SecretString,
        settings: &TempoConnection,
    ) -> CommandResult<()> {
        session.stop_tempo();
        let client = TempoClient::new(&settings.base_url, &token).map_err(tempo_error)?;
        let engine = TempoEngine::new(
            client,
            session.engine.clone(),
            self.store.clone(),
            session.connection.account_id.clone(),
        );
        let sink: Arc<dyn SyncSink> = Arc::new(TauriSink { app: app.clone(), status: self.status.clone() });
        let cancel = session.scope.token().child_token();
        session.scope.spawn("tempo", engine.clone().run(sink, TEMPO_POLL_INTERVAL, cancel.clone()));
        session.tempo = Some(TempoHandle { engine, cancel });
        Ok(())
    }

    #[must_use]
    pub fn sync_status(&self) -> SyncStatus {
        self.status.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }
}

/// What to do with saved Tempo settings when a Jira session starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TempoOwner {
    /// Saved for the same Jira account.
    Keep,
    /// Older settings with no owner: adopt the connected account.
    Adopt,
    /// Saved for a different account: forget the token and settings.
    Forget,
}

/// Decides whether a saved Tempo owner may start in the current Jira account.
#[must_use]
pub(crate) fn tempo_owner_decision(saved: Option<&str>, current: &str) -> TempoOwner {
    match saved {
        None => TempoOwner::Adopt,
        Some(owner) if owner == current => TempoOwner::Keep,
        Some(_) => TempoOwner::Forget,
    }
}

/// The JQL synced for a panel. A filter with nothing JQL can express still
/// needs a bound, so it falls back to recent activity.
#[must_use]
pub fn panel_query(filter: &quay_core::filter::PanelFilter) -> String {
    let q = filter.narrowing_jql();
    if q.trim().is_empty() { "updated >= -30d".to_owned() } else { q }
}

/// The query behind the sidebar counts.
#[must_use]
pub fn count_query(statuses: &[String]) -> String {
    let list: Vec<String> =
        statuses.iter().map(|s| format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))).collect();
    if list.is_empty() {
        "assignee = currentUser() AND statusCategory != Done".to_owned()
    } else {
        format!("assignee = currentUser() AND status in ({})", list.join(", "))
    }
}

pub fn jira_error(e: quay_jira::JiraError) -> CommandError {
    use quay_jira::JiraError as J;
    match e {
        J::Auth => CommandError::Auth("Jira rejected the email or token".into()),
        J::InvalidSite(m) => CommandError::Invalid(m),
        J::Network(m) => CommandError::Network(m),
        J::NotFound => CommandError::Invalid("Not a Jira Cloud site".into()),
        J::Http { status, messages } if matches!(status, 400 | 409) => {
            CommandError::Invalid(jira_http_message(status, &messages))
        }
        // A 403 here is a permission refusal on one action, not bad
        // credentials (those are `Auth`), so it must not read as a sign-in error.
        J::Http { status: 403, messages } => CommandError::Invalid(if messages.is_empty() {
            "You don't have permission to do that in Jira".to_owned()
        } else {
            messages.join("; ")
        }),
        other => CommandError::Network(other.to_string()),
    }
}

fn jira_http_message(status: u16, messages: &[String]) -> String {
    if messages.is_empty() { format!("Jira rejected the request ({status})") } else { messages.join("; ") }
}

pub fn tempo_error(e: TempoError) -> CommandError {
    match e {
        TempoError::Auth => CommandError::Auth("Tempo rejected that token".into()),
        TempoError::Network(m) => CommandError::Network(m),
        other => CommandError::Network(other.to_string()),
    }
}

/// Tempo v4 root for a Jira site: the cloud API normally, or the site's own
/// `/tempo/4` path when the Jira site is the local mock.
#[must_use]
pub fn tempo_base_url(site: &str) -> String {
    let host = Url::parse(site).ok().and_then(|url| url.host_str().map(str::to_owned));
    match host.as_deref() {
        Some("127.0.0.1" | "localhost") => format!("{}/tempo/4", site.trim_end_matches('/')),
        _ => TEMPO_DEFAULT_BASE_URL.to_owned(),
    }
}

/// Sends sync updates to the interface as typed Tauri events.
pub(crate) struct TauriSink<R: Runtime> {
    app: AppHandle<R>,
    status: Arc<StdMutex<SyncStatus>>,
}

impl<R: Runtime> TauriSink<R> {
    pub(crate) fn new(app: AppHandle<R>, status: Arc<StdMutex<SyncStatus>>) -> Self {
        Self { app, status }
    }
}

impl<R: Runtime> SyncSink for TauriSink<R> {
    fn status(&self, status: &SyncStatus) {
        *self.status.lock().unwrap_or_else(PoisonError::into_inner) = status.clone();
        if let Err(e) = status.emit(&self.app) {
            tracing::debug!("emit failed: {e}");
        }
    }

    fn changed(&self, change: CacheChanged) {
        if let Err(e) = change.emit(&self.app) {
            tracing::debug!("emit failed: {e}");
        }
    }

    fn notifications_changed(&self, counts: &NotificationCounts) {
        if let Err(e) = NotificationsChanged::from(*counts).emit(&self.app) {
            tracing::debug!("emit notifications changed failed: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn count_query_quotes_statuses() {
        assert_eq!(count_query(&["Open".into()]), "assignee = currentUser() AND status in (\"Open\")");
        assert_eq!(
            count_query(&["Open".into(), "Waiting for \"support\"".into()]),
            "assignee = currentUser() AND status in (\"Open\", \"Waiting for \\\"support\\\"\")"
        );
        assert!(count_query(&[]).contains("statusCategory != Done"));
    }

    #[test]
    fn tempo_owner_decision_keeps_adopts_or_forgets() {
        assert_eq!(tempo_owner_decision(Some("acct-sam"), "acct-sam"), TempoOwner::Keep);
        assert_eq!(tempo_owner_decision(None, "acct-sam"), TempoOwner::Adopt);
        assert_eq!(tempo_owner_decision(Some("acct-alex"), "acct-sam"), TempoOwner::Forget);
    }

    #[test]
    fn old_tempo_settings_load_without_an_owner() {
        let connection: TempoConnection = serde_json::from_str(
            r#"{"baseUrl":"https://api.tempo.io/4","lastSynced":null,"lastError":null}"#,
        )
        .unwrap();
        assert_eq!(connection.account_id, None);
        let saved = serde_json::to_value(&TempoConnection {
            base_url: "https://api.tempo.io/4".to_owned(),
            last_synced: None,
            last_error: None,
            account_id: Some("acct-sam".to_owned()),
        })
        .unwrap();
        assert_eq!(saved.get("accountId").and_then(serde_json::Value::as_str), Some("acct-sam"));
    }

    #[test]
    fn tempo_base_url_matches_site_host() {
        assert_eq!(tempo_base_url("https://halden.atlassian.net/"), "https://api.tempo.io/4");
        assert_eq!(tempo_base_url("https://example.com/jira"), "https://api.tempo.io/4");
        assert_eq!(tempo_base_url("http://127.0.0.1:4818/"), "http://127.0.0.1:4818/tempo/4");
        assert_eq!(tempo_base_url("http://localhost:4818/"), "http://localhost:4818/tempo/4");
        assert_eq!(tempo_base_url("http://localhost:4818"), "http://localhost:4818/tempo/4");
    }

    #[tokio::test]
    async fn watched_queries_follow_saved_dashboards() {
        use quay_core::dashboard::{Panel, PanelKind, PanelWidth};
        use quay_core::filter::{MatchMode, PanelFilter, SortOrder, Source};

        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        let secrets = Secrets::with_dev_file(
            "test",
            std::env::temp_dir().join(format!("quay-state-{}.json", std::process::id())),
        );
        let supervisor = Supervisor::new(tokio::runtime::Handle::current());
        let state = AppState::new(store, secrets, supervisor);

        let initial = state.watched_queries().await.unwrap();
        assert!(initial.len() > 1, "starter ticket panels should be watched");

        let filter = PanelFilter {
            source: Source::Jql("project = NEW".into()),
            match_mode: MatchMode::All,
            conditions: vec![],
            title_rules: vec![],
            sort: SortOrder::Updated,
        };
        let dashboard = Dashboard {
            id: "new".into(),
            name: "New".into(),
            icon: "rocket".into(),
            panels: vec![Panel {
                id: "p".into(),
                title: "New tickets".into(),
                accent: "#1d6b57".into(),
                width: PanelWidth::Third,
                tall: false,
                rows: 10,
                height: None,
                kind: PanelKind::Tickets { filter, compact: false },
            }],
        };
        state.save_dashboards(vec![dashboard]).await.unwrap();
        let saved = state.dashboards().await.unwrap();
        assert_eq!(saved[0].icon, "rocket");
        let mut unknown = saved[0].clone();
        unknown.icon = "not-an-icon".into();
        state.save_dashboards(vec![unknown]).await.unwrap();
        assert_eq!(state.dashboards().await.unwrap()[0].icon, "grid");
        let watched = state.watched_queries().await.unwrap();
        assert_eq!(watched.len(), 2, "one panel query plus the sidebar count query");
        assert!(watched.iter().any(|w| w.query.contains("project = NEW")));
        assert!(!watched.iter().any(|w| w.query.contains("updated >= -14d")));

        state.save_dashboards(vec![]).await.unwrap();
        let watched = state.watched_queries().await.unwrap();
        assert_eq!(watched.len(), 1, "deleted panels stop being watched");
        assert!(!watched.iter().any(|w| w.query.contains("project = NEW")));
    }
}
