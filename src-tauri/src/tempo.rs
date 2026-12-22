//! Tempo worklog sync: fetches the last two weeks, stores them, and fills in
//! any referenced issues Jira has not cached yet. Tempo failures stay in this
//! loop and never touch Jira's sync status.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use quay_core::tempo::{IssueLabel, TempoWeek, week_bounds, week_dates, week_summary};
use quay_core::{Issue, Millis};
use quay_jira::{JiraClient, JiraError};
use quay_store::{IssueQuery, Store};
use quay_tempo::{TempoClient, TempoError};
use time::format_description::FormatItem;
use time::macros::format_description;
use time::{Date, Duration as TimeDuration, OffsetDateTime};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::state::{KEY_TEMPO_CONNECTION, SETTINGS, TempoConnection};
use crate::sync::{CacheChanged, SyncEngine, SyncSink, now_ms};

/// Tempo sync interval while the session is open.
pub const TEMPO_POLL_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// Days before UTC today fetched on every sync.
const WINDOW_PAST_DAYS: i64 = 13;
/// Days after UTC today fetched on every sync.
const WINDOW_FUTURE_DAYS: i64 = 1;
/// Issue ids per Jira lookup batch.
const ISSUE_BATCH: usize = 50;
const DATE_FORMAT: &[FormatItem<'static>] = format_description!("[year]-[month]-[day]");

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SyncWindow {
    /// Inclusive `YYYY-MM-DD` sent to Tempo's `from`.
    pub from_date: String,
    /// Inclusive `YYYY-MM-DD` sent to Tempo's `to`.
    pub to_date: String,
    /// Start of `from_date`, inclusive, in wall clock millis.
    pub from: Millis,
    /// Midnight after `to_date`, exclusive, in wall clock millis.
    pub to: Millis,
}

/// The worklog window for a sync at `now`: `[UTC today - 13 days,
/// UTC today + 1 day]` inclusive as Tempo dates. That covers this and last
/// week in any time zone.
pub(crate) fn sync_window(now: Millis) -> Option<SyncWindow> {
    let today = utc_date(now)?;
    let from_date = today.checked_sub(TimeDuration::days(WINDOW_PAST_DAYS))?;
    let to_date = today.checked_add(TimeDuration::days(WINDOW_FUTURE_DAYS))?;
    let from = midnight_millis(from_date)?;
    let to = midnight_millis(to_date.checked_add(TimeDuration::days(1))?)?;
    Some(SyncWindow { from_date: format_date(from_date), to_date: format_date(to_date), from, to })
}

/// UTC date for `now` as `YYYY-MM-DD`.
#[must_use]
pub(crate) fn today_utc(now: Millis) -> String {
    utc_date(now).map(format_date).unwrap_or_else(|| "1970-01-01".to_owned())
}

fn utc_date(now: Millis) -> Option<Date> {
    let nanos = i128::from(now).checked_mul(1_000_000)?;
    OffsetDateTime::from_unix_timestamp_nanos(nanos).ok().map(|dt| dt.date())
}

fn midnight_millis(date: Date) -> Option<Millis> {
    date.midnight().assume_utc().unix_timestamp().checked_mul(1000)
}

fn format_date(date: Date) -> String {
    date.format(DATE_FORMAT).unwrap_or_default()
}

#[derive(Debug, thiserror::Error)]
pub enum TempoSyncError {
    #[error(transparent)]
    Tempo(#[from] TempoError),
    #[error(transparent)]
    Jira(#[from] JiraError),
    #[error("local cache: {0}")]
    Store(#[from] quay_store::StoreError),
    #[error("background task failed")]
    Task,
    #[error("system clock is out of range")]
    Clock,
}

#[derive(Debug)]
pub struct TempoEngine {
    client: TempoClient,
    jira: Arc<SyncEngine>,
    store: Store,
    account_id: String,
    wake: Notify,
}

impl TempoEngine {
    #[must_use]
    pub fn new(client: TempoClient, jira: Arc<SyncEngine>, store: Store, account_id: String) -> Arc<Self> {
        Arc::new(Self { client, jira, store, account_id, wake: Notify::new() })
    }

    /// Polls now instead of waiting for the next tick.
    pub fn poke(&self) {
        self.wake.notify_one();
    }

    /// Runs until `cancel` fires. Tempo auth failures stop the loop after
    /// recording the error; other errors are logged and retried next tick.
    pub async fn run(
        self: Arc<Self>,
        sink: Arc<dyn SyncSink>,
        interval: Duration,
        cancel: CancellationToken,
    ) {
        loop {
            let result = tokio::select! {
                () = cancel.cancelled() => return,
                r = self.sync_once(sink.as_ref()) => r,
            };
            match result {
                Ok(()) => {}
                Err(TempoSyncError::Tempo(TempoError::Auth)) => return,
                Err(e) => tracing::warn!("Tempo sync failed: {e}"),
            }
            tokio::select! {
                () = cancel.cancelled() => return,
                () = tokio::time::sleep(interval) => {}
                () = self.wake.notified() => {}
            }
        }
    }

    /// One full pass: fetch the window, replace this author's rows, fetch any
    /// missing issues, emit a worklog change and record sync state.
    pub async fn sync_once(&self, sink: &dyn SyncSink) -> Result<(), TempoSyncError> {
        let result = self.sync_inner(sink).await;
        match &result {
            Ok(()) => {
                if let Err(e) = self.record_success(now_ms()).await {
                    tracing::warn!("could not save Tempo sync state: {e}");
                }
            }
            Err(e) => {
                let message = match e {
                    TempoSyncError::Tempo(TempoError::Auth) => "Tempo rejected that token".to_owned(),
                    other => other.to_string(),
                };
                if let Err(store_err) = self.record_error(message).await {
                    tracing::warn!("could not save Tempo sync error: {store_err}");
                }
            }
        }
        result
    }

    async fn sync_inner(&self, sink: &dyn SyncSink) -> Result<(), TempoSyncError> {
        let window = sync_window(now_ms()).ok_or(TempoSyncError::Clock)?;
        let worklogs = self.client.worklogs(&self.account_id, &window.from_date, &window.to_date).await?;
        let issue_ids: BTreeSet<String> =
            worklogs.iter().map(|w| w.issue_id.clone()).filter(|id| !id.is_empty()).collect();
        let account_id = self.account_id.clone();
        let (from, to) = (window.from, window.to);
        self.blocking(move |s| s.replace_worklogs(&account_id, from, to, &worklogs)).await?;

        let keys = self.fetch_missing_issues(issue_ids).await?;
        sink.changed(CacheChanged { keys, worklogs: true, ..CacheChanged::default() });
        Ok(())
    }

    async fn fetch_missing_issues(&self, ids: BTreeSet<String>) -> Result<Vec<String>, TempoSyncError> {
        fetch_missing_issues(&self.store, self.jira.client(), ids).await
    }

    async fn record_success(&self, at: Millis) -> Result<(), quay_store::StoreError> {
        self.blocking(move |s| {
            let Some(mut connection): Option<TempoConnection> = s.get_kv(SETTINGS, KEY_TEMPO_CONNECTION)?
            else {
                return Ok(());
            };
            connection.last_synced = Some(at);
            connection.last_error = None;
            s.set_kv(SETTINGS, KEY_TEMPO_CONNECTION, &connection)
        })
        .await
        .map_err(store_error)
    }

    async fn record_error(&self, message: String) -> Result<(), quay_store::StoreError> {
        self.blocking(move |s| {
            let Some(mut connection): Option<TempoConnection> = s.get_kv(SETTINGS, KEY_TEMPO_CONNECTION)?
            else {
                return Ok(());
            };
            connection.last_error = Some(message);
            s.set_kv(SETTINGS, KEY_TEMPO_CONNECTION, &connection)
        })
        .await
        .map_err(store_error)
    }

    async fn blocking<T, F>(&self, f: F) -> Result<T, TempoSyncError>
    where
        T: Send + 'static,
        F: FnOnce(&Store) -> quay_store::Result<T> + Send + 'static,
    {
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || f(&store))
            .await
            .map_err(|_| TempoSyncError::Task)?
            .map_err(TempoSyncError::from)
    }
}

/// Fetches any worklog issue ids that are not cached yet, in the same
/// batched `id in (...)` way the background Tempo sync does. Used both by the
/// sync loop and by on-demand week loading.
pub(crate) async fn fetch_missing_issues(
    store: &Store,
    jira: &JiraClient,
    ids: BTreeSet<String>,
) -> Result<Vec<String>, TempoSyncError> {
    let mut keys = Vec::new();
    let ids: Vec<String> = ids.into_iter().collect();
    for chunk in ids.chunks(ISSUE_BATCH) {
        let chunk_ids = chunk.to_vec();
        let lookup = chunk_ids.clone();
        let cached_store = store.clone();
        let cached = tokio::task::spawn_blocking(move || {
            cached_store.list_issues(&IssueQuery { ids: lookup, ..Default::default() })
        })
        .await
        .map_err(|_| TempoSyncError::Task)??;
        let cached_ids: HashSet<String> = cached.into_iter().map(|issue| issue.id).collect();
        let missing: Vec<String> = chunk_ids.into_iter().filter(|id| !cached_ids.contains(id)).collect();
        if missing.is_empty() {
            continue;
        }
        let fetched = fetch_issue_batch(jira, &missing).await?;
        if fetched.is_empty() {
            continue;
        }
        keys.extend(fetched.iter().map(|issue| issue.key.clone()));
        let store_for_write = store.clone();
        tokio::task::spawn_blocking(move || store_for_write.upsert_issues(&fetched))
            .await
            .map_err(|_| TempoSyncError::Task)??;
    }
    Ok(keys)
}

async fn fetch_issue_batch(jira: &JiraClient, ids: &[String]) -> Result<Vec<Issue>, TempoSyncError> {
    let list = ids.iter().map(|id| format!("\"{}\"", escape_jql(id))).collect::<Vec<_>>().join(", ");
    let jql = format!("id in ({list})");
    match jira.search_all(&jql, ids.len()).await {
        Ok(issues) => Ok(issues),
        // Jira rejects the whole batch if one id is deleted or hidden
        // from us. Fall back to fetching each issue by id.
        Err(JiraError::Http { status: 400, .. }) => {
            tracing::debug!("batched issue lookup by id was rejected, fetching individually");
            let mut issues = Vec::with_capacity(ids.len());
            for id in ids {
                if let Some(issue) = jira.issue(id).await? {
                    issues.push(issue);
                }
            }
            Ok(issues)
        }
        Err(e) => Err(TempoSyncError::Jira(e)),
    }
}

/// Loads one Monday to Sunday week of the user's worklogs. Weeks inside the
/// background sync window are served straight from the local cache; older or
/// future weeks are fetched from Tempo on demand for that exact date range,
/// stored, and their missing issues looked up from Jira. Returns `Ok(None)`
/// when `date` is not a valid `YYYY-MM-DD`.
pub(crate) async fn load_tempo_week(
    store: &Store,
    jira: Option<&JiraClient>,
    tempo: Option<&TempoClient>,
    account_id: &str,
    daily_target_seconds: u32,
    now: Millis,
    date: &str,
) -> Result<Option<TempoWeek>, TempoSyncError> {
    let Some((monday, sunday)) = week_dates(date) else { return Ok(None) };
    let Some((from, to)) = week_bounds(date) else { return Ok(None) };

    if let Some(tempo) = tempo {
        let window = sync_window(now).ok_or(TempoSyncError::Clock)?;
        // The sync window starts 13 days back and covers today plus tomorrow,
        // so it covers every week whose Monday is from the window start up to
        // this week. This week's future days are still served from cache, as
        // the background sync will fill them when they arrive.
        let today = today_utc(now);
        let in_window = monday.as_str() >= window.from_date.as_str() && monday.as_str() <= today.as_str();
        if !in_window {
            // Offline or Tempo failing: show what the cache has for that week.
            match tempo.worklogs(account_id, &monday, &sunday).await {
                Ok(worklogs) => {
                    let issue_ids: BTreeSet<String> =
                        worklogs.iter().map(|w| w.issue_id.clone()).filter(|id| !id.is_empty()).collect();
                    let store_for_write = store.clone();
                    let author = account_id.to_owned();
                    // Replace, so worklogs deleted in Tempo disappear here too.
                    tokio::task::spawn_blocking(move || {
                        store_for_write.replace_worklogs(&author, from, to, &worklogs)
                    })
                    .await
                    .map_err(|_| TempoSyncError::Task)??;
                    if let Some(jira) = jira
                        && let Err(e) = fetch_missing_issues(store, jira, issue_ids).await
                    {
                        tracing::warn!("could not fetch tickets for an older Tempo week: {e}");
                    }
                }
                Err(e) => tracing::warn!("could not fetch an older Tempo week, showing the cache: {e}"),
            }
        }
    }

    let store_for_read = store.clone();
    let date_owned = date.to_owned();
    let week = tokio::task::spawn_blocking(move || -> quay_store::Result<Option<TempoWeek>> {
        let worklogs = store_for_read.list_worklogs(from, to)?;
        let ids: Vec<String> =
            worklogs.iter().map(|w| w.issue_id.clone()).collect::<BTreeSet<_>>().into_iter().collect();
        let issues = if ids.is_empty() {
            Vec::new()
        } else {
            store_for_read.list_issues(&IssueQuery { ids, ..Default::default() })?
        };
        // Same colours as the sidebar, including fallbacks for Spaces without one.
        let colours = crate::panels::colour_map(&store_for_read.list_spaces()?);
        let lookup: HashMap<String, IssueLabel> = issues
            .into_iter()
            .map(|issue| {
                let colour = colours.get(&issue.space_key).cloned();
                (
                    issue.id,
                    IssueLabel {
                        key: issue.key,
                        summary: issue.summary,
                        space_key: issue.space_key,
                        space_colour: colour,
                    },
                )
            })
            .collect();
        Ok(week_summary(&date_owned, &worklogs, &lookup, daily_target_seconds))
    })
    .await
    .map_err(|_| TempoSyncError::Task)??;
    Ok(week)
}

fn store_error(e: TempoSyncError) -> quay_store::StoreError {
    match e {
        TempoSyncError::Store(store) => store,
        _ => quay_store::StoreError::NotFound,
    }
}

fn escape_jql(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    use crate::sync::SyncStatus;
    use quay_jira::JiraClient;
    use quay_mock::{Fixtures, JIRA_EMAIL, JIRA_TOKEN, MockServer, TEMPO_TOKEN};
    use secrecy::SecretString;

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

    async fn setup() -> (MockServer, Store, Arc<TempoEngine>) {
        let server = MockServer::start(Fixtures::standard(now_ms())).await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let jira_client =
            JiraClient::new(&server.base_url(), JIRA_EMAIL, &SecretString::from(JIRA_TOKEN)).unwrap();
        let jira = SyncEngine::new(jira_client, store.clone());
        let tempo_client =
            TempoClient::new(&server.tempo_base_url(), &SecretString::from(TEMPO_TOKEN)).unwrap();
        store
            .set_kv(
                SETTINGS,
                KEY_TEMPO_CONNECTION,
                &TempoConnection {
                    base_url: server.tempo_base_url(),
                    last_synced: None,
                    last_error: None,
                    account_id: Some("me-0001".to_owned()),
                },
            )
            .unwrap();
        let engine = TempoEngine::new(tempo_client, jira, store.clone(), "me-0001".to_owned());
        (server, store, engine)
    }

    #[tokio::test]
    async fn sync_stores_worklogs_fetches_missing_issue_and_records_state() {
        let (server, store, engine) = setup().await;
        let rec = Recorder::default();
        engine.sync_once(&rec).await.unwrap();

        let worklogs = store.list_worklogs(0, i64::MAX).unwrap();
        assert!(!worklogs.is_empty());
        let entry =
            worklogs.iter().find(|w| w.description.contains("Investigated scanner sync logs")).unwrap();
        let issues = store
            .list_issues(&IssueQuery { ids: vec![entry.issue_id.clone()], ..Default::default() })
            .unwrap();
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].key, "HAL-1");
        assert!(!issues[0].summary.is_empty());

        let changes = rec.take();
        assert!(changes.iter().any(|c| c.worklogs));
        assert!(changes.iter().any(|c| !c.keys.is_empty()));

        let connection: TempoConnection = store.get_kv(SETTINGS, KEY_TEMPO_CONNECTION).unwrap().unwrap();
        assert!(connection.last_synced.is_some());
        assert!(connection.last_error.is_none());

        let requests = server.state().requests();
        assert!(requests.iter().any(|r| r.method == "GET" && r.path == "/tempo/4/worklogs/user/me-0001"));
        assert!(requests.iter().all(|r| !r.path.ends_with("/comment")));
        assert!(requests.iter().all(|r| !r.path.starts_with("/tempo/") || r.method == "GET"));
        // Missing issues come back in one batched search, not one request each.
        assert!(requests.iter().all(|r| !r.path.starts_with("/rest/api/3/issue/")));
        server.stop().await;
    }

    #[tokio::test]
    async fn removed_worklog_disappears_on_the_next_sync() {
        let (server, store, engine) = setup().await;
        engine.sync_once(&Recorder::default()).await.unwrap();
        let before = store.list_worklogs(0, i64::MAX).unwrap();
        let target =
            before.iter().find(|w| w.description.contains("Investigated scanner sync logs")).unwrap().clone();

        let response = reqwest::Client::new()
            .delete(format!("{}/worklogs/{}", server.tempo_base_url(), target.tempo_id))
            .header(reqwest::header::AUTHORIZATION, format!("Bearer {TEMPO_TOKEN}"))
            .send()
            .await
            .unwrap();
        assert!(response.status().is_success());

        engine.sync_once(&Recorder::default()).await.unwrap();
        let after = store.list_worklogs(0, i64::MAX).unwrap();
        assert!(!after.iter().any(|w| w.tempo_id == target.tempo_id));
        assert!(after.len() + 1 == before.len());
        server.stop().await;
    }

    #[tokio::test]
    async fn auth_error_records_last_error_and_stops_the_loop() {
        let server = MockServer::start(Fixtures::standard(now_ms())).await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let jira_client =
            JiraClient::new(&server.base_url(), JIRA_EMAIL, &SecretString::from(JIRA_TOKEN)).unwrap();
        let jira = SyncEngine::new(jira_client, store.clone());
        let tempo_client =
            TempoClient::new(&server.tempo_base_url(), &SecretString::from("bad-token")).unwrap();
        store
            .set_kv(
                SETTINGS,
                KEY_TEMPO_CONNECTION,
                &TempoConnection {
                    base_url: server.tempo_base_url(),
                    last_synced: None,
                    last_error: None,
                    account_id: Some("me-0001".to_owned()),
                },
            )
            .unwrap();
        let engine = TempoEngine::new(tempo_client, jira, store.clone(), "me-0001".to_owned());
        let rec = Arc::new(Recorder::default());
        let sink: Arc<dyn SyncSink> = rec;
        let cancel = CancellationToken::new();
        let finished =
            tokio::time::timeout(Duration::from_secs(2), engine.run(sink, Duration::from_secs(60), cancel))
                .await;
        assert!(finished.is_ok(), "auth failure should stop the Tempo loop");

        let connection: TempoConnection = store.get_kv(SETTINGS, KEY_TEMPO_CONNECTION).unwrap().unwrap();
        assert_eq!(connection.last_error.as_deref(), Some("Tempo rejected that token"));
        assert!(connection.last_synced.is_none());
        server.stop().await;
    }

    #[test]
    fn window_covers_this_and_last_week() {
        // 2026-12-17T16:41:07Z, a Thursday.
        let now = 1_797_525_667_118;
        assert_eq!(today_utc(now), "2026-12-17");
        let window = sync_window(now).unwrap();
        assert_eq!(window.from_date, "2026-12-04");
        assert_eq!(window.to_date, "2026-12-18");
        assert_eq!(window.to - window.from, 15 * 86_400_000);
    }

    fn wall_millis(date: &str, hour: u8, minute: u8) -> Millis {
        use time::{Date, Month, PrimitiveDateTime, Time};
        let parts: Vec<&str> = date.split('-').collect();
        let year: i32 = parts[0].parse().unwrap();
        let month = Month::try_from(parts[1].parse::<u8>().unwrap()).unwrap();
        let day: u8 = parts[2].parse().unwrap();
        let date = Date::from_calendar_date(year, month, day).unwrap();
        let time = Time::from_hms(hour, minute, 0).unwrap();
        PrimitiveDateTime::new(date, time).assume_utc().unix_timestamp() * 1000
    }

    #[tokio::test]
    async fn week_outside_sync_window_is_fetched_on_demand_with_issues_and_spaces() {
        let (server, store, engine) = setup().await;
        let spaces = engine.jira.client().spaces().await.unwrap();
        store.upsert_spaces(&spaces).unwrap();
        // The sidebar's colour, including its fallback when the Space has none.
        let hal_colour = crate::panels::colour_map(&spaces).get("HAL").cloned();
        assert!(hal_colour.is_some());

        let now = now_ms();
        let today = utc_date(now).unwrap();
        let fifteen_days_ago = today.checked_sub(TimeDuration::days(15)).unwrap();
        let date = format_date(fifteen_days_ago);
        let (monday, sunday) = week_dates(&date).unwrap();
        server.state().clear_requests();

        let week = load_tempo_week(
            &store,
            Some(engine.jira.client()),
            Some(&engine.client),
            "me-0001",
            27_000,
            now,
            &date,
        )
        .await
        .unwrap()
        .unwrap();

        let requests = server.state().requests();
        let get = requests
            .iter()
            .find(|r| r.method == "GET" && r.path == "/tempo/4/worklogs/user/me-0001")
            .expect("expected an on-demand Tempo week fetch");
        assert!(get.query.contains(&format!("from={monday}")), "{}", get.query);
        assert!(get.query.contains(&format!("to={sunday}")), "{}", get.query);
        // Issue labels for the fetched week are looked up in one batched search.
        assert!(requests.iter().all(|r| !r.path.starts_with("/rest/api/3/issue/")));

        let entries: Vec<_> = week.days.iter().flat_map(|day| day.entries.iter()).collect();
        let entry = entries
            .iter()
            .find(|entry| entry.description == "Added night shift alert contact")
            .expect("the on-demand week includes its worklog");
        assert_eq!(entry.issue_key.as_deref(), Some("HAL-9"));
        assert!(entry.issue_summary.as_deref().is_some_and(|summary| !summary.is_empty()));
        assert_eq!(entry.space_key.as_deref(), Some("HAL"));
        assert_eq!(entry.space_colour, hal_colour);
        assert_eq!(entry.started, wall_millis(&date, 9, 30));
        assert_eq!(entry.duration_seconds, 1200);
        let stored = store.list_worklogs(0, i64::MAX).unwrap();
        assert!(stored.iter().any(|w| w.description == "Added night shift alert contact"));
        server.stop().await;
    }

    #[tokio::test]
    async fn older_week_drops_deleted_worklogs_and_falls_back_to_cache_offline() {
        let (server, store, engine) = setup().await;
        let now = now_ms();
        let today = utc_date(now).unwrap();
        let date = format_date(today.checked_sub(TimeDuration::days(15)).unwrap());
        let load = || {
            load_tempo_week(
                &store,
                Some(engine.jira.client()),
                Some(&engine.client),
                "me-0001",
                27_000,
                now,
                &date,
            )
        };

        let first = load().await.unwrap().unwrap();
        let fetched: Vec<_> = first.days.iter().flat_map(|day| day.entries.iter()).cloned().collect();
        assert!(!fetched.is_empty());

        // A worklog cached earlier but since deleted in Tempo.
        let mut gone = store.list_worklogs(0, i64::MAX).unwrap().remove(0);
        gone.tempo_id = "deleted-in-tempo".to_owned();
        gone.description = "Deleted in Tempo".to_owned();
        store.upsert_worklogs(std::slice::from_ref(&gone)).unwrap();
        let again = load().await.unwrap().unwrap();
        assert!(
            again.days.iter().flat_map(|day| day.entries.iter()).all(|e| e.description != "Deleted in Tempo"),
            "a refetched week replaces its cached worklogs"
        );

        server.stop().await;
        let offline = load().await.unwrap().unwrap();
        let cached: Vec<_> = offline.days.iter().flat_map(|day| day.entries.iter()).cloned().collect();
        assert_eq!(cached.len(), fetched.len(), "offline, the cached week is shown");
    }

    #[tokio::test]
    async fn week_inside_sync_window_reads_cache_without_requests() {
        let (server, store, engine) = setup().await;
        engine.sync_once(&Recorder::default()).await.unwrap();
        server.state().clear_requests();
        let now = now_ms();
        let today = today_utc(now);
        let week = load_tempo_week(
            &store,
            Some(engine.jira.client()),
            Some(&engine.client),
            "me-0001",
            27_000,
            now,
            &today,
        )
        .await
        .unwrap()
        .unwrap();
        assert!(week.days.iter().any(|day| !day.entries.is_empty()));
        assert!(server.state().requests().is_empty(), "cached weeks must not hit the network");
        server.stop().await;
    }

    #[tokio::test]
    async fn a_1300_worklog_is_stored_as_1300_wall_clock_not_utc_shifted() {
        let (server, store, engine) = setup().await;
        let now = now_ms();
        let today = today_utc(now);
        assert!(server.state().add_worklog("HAL-1", "me-0001", &today, "13:00:00", 1800, "Midday check"));
        engine.sync_once(&Recorder::default()).await.unwrap();

        let week = load_tempo_week(
            &store,
            Some(engine.jira.client()),
            Some(&engine.client),
            "me-0001",
            27_000,
            now,
            &today,
        )
        .await
        .unwrap()
        .unwrap();
        let day = week.days.iter().find(|day| day.date == today).expect("today in week");
        let entry = day
            .entries
            .iter()
            .find(|entry| entry.description == "Midday check")
            .expect("logged entry on today");
        assert_eq!(entry.started, wall_millis(&today, 13, 0));
        assert_eq!(entry.duration_seconds, 1800);
        server.stop().await;
    }
}
