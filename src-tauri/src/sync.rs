//! Jira sync.
//!
//! Jira can't push to a desktop app, so this polls. Every watched query
//! (one per dashboard panel, plus the sidebar counts) is synced the same way:
//!
//! 1. A cheap search returns id, key and `updated` for every match.
//! 2. Issues that are new, or newer than the cached copy, are fetched in full.
//! 3. The query's membership is replaced, so issues that stopped matching
//!    drop out of the panel.
//! 4. Comments are fetched for the changed issues in small batches, because
//!    panel conditions need the last public reply. The interface is told
//!    after each batch, so a first sync fills in progressively.
//!
//! Changelogs are fetched when a ticket is opened, not here.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use futures::StreamExt;
use quay_core::notifications::NotificationCounts;
use quay_core::{Issue, Millis};
use quay_jira::{JiraClient, JiraError};
use quay_store::Store;
use serde::Serialize;
use specta::Type;
use tokio::sync::{Mutex, Notify};
use tokio_util::sync::CancellationToken;

use crate::notifications::{NotificationService, SyncedChanges};

/// Most issues tracked per query. Larger result sets keep the newest.
pub const QUERY_LIMIT: usize = 1000;

/// One query the sync keeps fresh.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Watch {
    pub query: String,
    /// How many of the most recently updated matches to keep.
    pub depth: usize,
    /// Whether to fetch comments for its issues. Panels need them for the
    /// last public reply; counts don't.
    pub comments: bool,
}

impl Watch {
    #[must_use]
    pub fn new(query: impl Into<String>, depth: usize, comments: bool) -> Self {
        Self { query: query.into(), depth: depth.clamp(1, QUERY_LIMIT), comments }
    }
}
/// Comment fetches per batch before the interface is told to refresh.
const COMMENT_BATCH: usize = 24;
/// Concurrent comment fetches; the client's rate limiter still caps the rate.
const COMMENT_CONCURRENCY: usize = 4;
/// At most this many Space avatar downloads run at once.
const AVATAR_CONCURRENCY: usize = 4;
/// Upper bound on one avatar download and decode.
const AVATAR_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub phase: SyncPhase,
    /// Last time a full poll finished without error.
    pub last_success: Option<Millis>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SyncPhase {
    /// Not connected, so nothing to sync.
    Off,
    Idle,
    Syncing,
    Error,
    /// Credentials stopped working. Polling stops until reconnected.
    AuthFailed,
}

impl SyncStatus {
    #[must_use]
    pub fn off() -> Self {
        Self { phase: SyncPhase::Off, last_success: None, error: None }
    }
}

/// Emitted when cached data changed. The interface re-reads whatever shows
/// one of these keys or queries.
#[derive(Debug, Clone, Default, Serialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct CacheChanged {
    pub keys: Vec<String>,
    /// Queries whose membership changed.
    pub queries: Vec<String>,
    /// Spaces were refreshed.
    pub spaces: bool,
    /// Tempo worklogs were refreshed.
    #[serde(default)]
    pub worklogs: bool,
    /// GitHub, calendar or Google Tasks integration data changed.
    #[serde(default)]
    pub integrations: bool,
    /// Locally recorded activity spans changed.
    #[serde(default)]
    pub activity: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    #[error(transparent)]
    Jira(#[from] JiraError),
    #[error("local cache: {0}")]
    Store(#[from] quay_store::StoreError),
    #[error("background task failed")]
    Task,
}

/// Where sync results go. The app implements this with Tauri events; tests
/// use a recorder.
pub trait SyncSink: Send + Sync + 'static {
    fn status(&self, status: &SyncStatus);
    fn changed(&self, change: CacheChanged);
    /// Called after a sync pass changes the bell counts or muted total.
    fn notifications_changed(&self, _counts: &NotificationCounts) {}
}

#[derive(Debug)]
pub struct SyncEngine {
    client: JiraClient,
    store: Store,
    queries: Mutex<Vec<Watch>>,
    /// Serialises polls, so a manual sync and the timer never overlap.
    running: Mutex<()>,
    wake: Notify,
    notifications: Option<Arc<NotificationService>>,
}

impl SyncEngine {
    #[must_use]
    pub fn new(client: JiraClient, store: Store) -> Arc<Self> {
        Self::with_notifications(client, store, None)
    }

    #[must_use]
    pub fn with_notifications(
        client: JiraClient,
        store: Store,
        notifications: Option<Arc<NotificationService>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            client,
            store,
            queries: Mutex::new(Vec::new()),
            running: Mutex::new(()),
            wake: Notify::new(),
            notifications,
        })
    }

    #[must_use]
    pub fn client(&self) -> &JiraClient {
        &self.client
    }

    /// Replaces the set of watched queries, forgets data for dropped ones and
    /// triggers a poll. Duplicate queries merge: the deepest depth wins, and
    /// comments are fetched if any of them wants them.
    pub async fn watch(&self, watches: Vec<Watch>) -> Result<(), SyncError> {
        let mut merged: std::collections::BTreeMap<String, Watch> = std::collections::BTreeMap::new();
        for w in watches {
            let query = w.query.trim().to_owned();
            if query.is_empty() {
                continue;
            }
            merged
                .entry(query.clone())
                .and_modify(|m| {
                    m.depth = m.depth.max(w.depth);
                    m.comments |= w.comments;
                })
                .or_insert(Watch { query, ..w });
        }
        let list: Vec<Watch> = merged.into_values().collect();
        let keep: Vec<String> = list.iter().map(|w| w.query.clone()).collect();
        *self.queries.lock().await = list;
        self.blocking(move |s| s.retain_queries(&keep)).await?;
        self.wake.notify_one();
        Ok(())
    }

    /// Polls now instead of waiting for the next tick.
    pub fn poke(&self) {
        self.wake.notify_one();
    }

    /// Runs until `cancel` fires. Errors are reported and retried next tick,
    /// except auth failures, which stop the loop.
    pub async fn run(
        self: Arc<Self>,
        sink: Arc<dyn SyncSink>,
        interval: Duration,
        cancel: CancellationToken,
    ) {
        let mut last_success = None;
        loop {
            sink.status(&SyncStatus { phase: SyncPhase::Syncing, last_success, error: None });
            let result = tokio::select! {
                () = cancel.cancelled() => return,
                r = self.poll_once(sink.as_ref()) => r,
            };
            match result {
                Ok(()) => {
                    last_success = Some(now_ms());
                    sink.status(&SyncStatus { phase: SyncPhase::Idle, last_success, error: None });
                }
                Err(SyncError::Jira(JiraError::Auth)) => {
                    sink.status(&SyncStatus {
                        phase: SyncPhase::AuthFailed,
                        last_success,
                        error: Some("Jira rejected the token".into()),
                    });
                    return;
                }
                Err(e) => {
                    tracing::warn!("sync failed: {e}");
                    sink.status(&SyncStatus {
                        phase: SyncPhase::Error,
                        last_success,
                        error: Some(e.to_string()),
                    });
                }
            }
            tokio::select! {
                () = cancel.cancelled() => return,
                () = tokio::time::sleep(interval) => {}
                () = self.wake.notified() => {}
            }
        }
    }

    /// One pass over every watched query. A query Jira rejects (say, a
    /// status that doesn't exist on this site) doesn't stop the others; the
    /// first such error is returned after every query has had its turn.
    /// Auth and rate-limit failures stop the pass at once.
    pub async fn poll_once(&self, sink: &dyn SyncSink) -> Result<(), SyncError> {
        let _guard = self.running.lock().await;
        let queries = self.queries.lock().await.clone();
        let mut first_error = None;
        let mut changes = SyncedChanges::default();
        for watch in &queries {
            match self.sync_query(watch, sink, &mut changes).await {
                Ok(()) => {}
                Err(e @ SyncError::Jira(JiraError::Http { .. })) => {
                    tracing::warn!(query = %watch.query, "query failed: {e}");
                    first_error.get_or_insert(e);
                }
                Err(e) => return Err(e),
            }
        }
        if let Some(service) = self.notifications.clone() {
            let result =
                tokio::task::spawn_blocking(move || service.process_sync_batch(changes, now_ms())).await;
            match result {
                Ok(Ok(processed)) => sink.notifications_changed(&processed.counts),
                Ok(Err(e)) => tracing::warn!("notification processing failed: {e}"),
                Err(_) => tracing::warn!("notification processing task failed"),
            }
        }
        first_error.map_or(Ok(()), Err)
    }

    /// Refreshes the cached list of Spaces.
    pub async fn sync_spaces(&self, sink: &dyn SyncSink) -> Result<(), SyncError> {
        let spaces = self.client.spaces().await?;
        self.blocking(move |s| s.upsert_spaces(&spaces)).await?;
        sink.changed(CacheChanged { spaces: true, ..CacheChanged::default() });
        Ok(())
    }

    /// Downloads logos for Spaces whose avatar URL hasn't been processed yet,
    /// keeping both the extracted colour and the image bytes from one fetch.
    /// Runs after the Spaces sync with bounded concurrency and a timeout per
    /// download; failures fall back to the automatic palette and letter tile
    /// and are cached against the current URL so they aren't retried every
    /// sync.
    pub async fn extract_pending_space_colours(&self, sink: &dyn SyncSink) -> Result<(), SyncError> {
        let pending = self.blocking(|s| s.pending_space_logos()).await?;
        if pending.is_empty() {
            return Ok(());
        }
        let changed = AtomicBool::new(false);
        let changed_ref = &changed;
        let client = &self.client;
        let store = self.store.clone();
        futures::stream::iter(pending)
            .for_each_concurrent(AVATAR_CONCURRENCY, move |logo| {
                let store = store.clone();
                async move {
                    let avatar =
                        match tokio::time::timeout(AVATAR_TIMEOUT, client.space_avatar(&logo.avatar_url))
                            .await
                        {
                            Ok(Ok(avatar)) => avatar,
                            Ok(Err(e)) => {
                                tracing::debug!(space = %logo.key, "avatar logo extraction failed: {e}");
                                quay_jira::SpaceAvatar { colour: None, image: None }
                            }
                            Err(_) => {
                                tracing::warn!(space = %logo.key, "avatar logo extraction timed out");
                                quay_jira::SpaceAvatar { colour: None, image: None }
                            }
                        };
                    let hex = avatar.colour.map(quay_core::colour::Rgb::to_hex);
                    let stored = hex.is_some();
                    let has_image = avatar.image.is_some();
                    let image = avatar.image;
                    let key = logo.key.clone();
                    let url = logo.avatar_url.clone();
                    let result = tokio::task::spawn_blocking(move || {
                        store.set_space_logo(
                            &key,
                            &url,
                            hex.as_deref(),
                            image.as_ref().map(|img| (img.bytes.as_slice(), img.content_type)),
                        )
                    })
                    .await;
                    match result {
                        Ok(Ok(true)) => {
                            if stored || has_image {
                                changed_ref.store(true, Ordering::Relaxed);
                            }
                        }
                        Ok(Ok(false)) => {}
                        Ok(Err(e)) => {
                            tracing::warn!(space = %logo.key, "could not cache Space logo: {e}");
                        }
                        Err(_) => {
                            tracing::warn!(space = %logo.key, "Space logo cache task failed");
                        }
                    }
                }
            })
            .await;
        if changed.load(Ordering::Relaxed) {
            sink.changed(CacheChanged { spaces: true, ..CacheChanged::default() });
        }
        Ok(())
    }

    async fn sync_query(
        &self,
        watch: &Watch,
        sink: &dyn SyncSink,
        changes: &mut SyncedChanges,
    ) -> Result<(), SyncError> {
        let jql = watch.query.as_str();
        let stamps =
            self.client.search_stamps(&format!("({jql}) ORDER BY updated DESC"), watch.depth).await?;
        let ids: Vec<String> = stamps.iter().map(|s| s.id.clone()).collect();

        let lookup = ids.clone();
        let cached = self.blocking(move |s| s.updated_times(&lookup)).await?;
        let stale: Vec<String> = stamps
            .iter()
            .filter(|s| cached.get(&s.id).is_none_or(|&at| at != s.updated))
            .map(|s| s.key.clone())
            .collect();

        let fresh = if stale.is_empty() { Vec::new() } else { self.client.issues_by_keys(&stale).await? };
        let to_store = fresh.clone();
        let query = jql.to_owned();
        let member_ids = ids.clone();
        let (membership_changed, previous_issues) = self
            .blocking(move |s| {
                let mut previous = Vec::with_capacity(to_store.len());
                for issue in &to_store {
                    previous.push(s.get_issue(&issue.key)?);
                }
                s.upsert_issues(&to_store)?;
                let before = s.query_member_ids(&query)?;
                s.set_query_members(&query, &member_ids, now_ms())?;
                let after = s.query_member_ids(&query)?;
                Ok((before != after, previous))
            })
            .await?;
        let mut previous_updated: HashMap<String, Option<Millis>> = HashMap::new();
        for (previous, issue) in previous_issues.iter().zip(fresh.iter()) {
            previous_updated.insert(issue.id.clone(), previous.as_ref().map(|p| p.updated));
        }
        if self.notifications.is_some() {
            for (previous, issue) in previous_issues.iter().zip(fresh.iter()) {
                let Some(previous) = previous else { continue };
                let fields = changed_fields(previous, issue);
                if fields.is_empty() {
                    continue;
                }
                let entries = match self.client.changelog(&issue.id).await {
                    Ok(entries) => entries,
                    Err(error) => {
                        tracing::debug!(key = %issue.key, "could not read changelog for notifications: {error}");
                        continue;
                    }
                };
                let actor = entries
                    .iter()
                    .rev()
                    .find(|entry| {
                        entry.created > previous.updated
                            && entry.items.iter().any(|item| fields.contains(&item.field.as_str()))
                    })
                    .and_then(|entry| entry.author.clone());
                if let Some(actor) = actor {
                    changes.issue_actors.insert(issue.key.clone(), actor);
                }
            }
        }
        for (previous, issue) in previous_issues.into_iter().zip(fresh.iter()) {
            changes.issue_changes.push((previous, issue.clone()));
        }

        let keys: Vec<String> = fresh.iter().map(|i| i.key.clone()).collect();
        if !keys.is_empty() || membership_changed {
            sink.changed(CacheChanged {
                keys,
                queries: if membership_changed { vec![jql.to_owned()] } else { Vec::new() },
                spaces: false,
                worklogs: false,
                integrations: false,
                activity: false,
            });
        }
        if watch.comments {
            self.fetch_comments(&fresh, sink, changes, &previous_updated).await
        } else {
            Ok(())
        }
    }

    async fn fetch_comments(
        &self,
        issues: &[Issue],
        sink: &dyn SyncSink,
        changes: &mut SyncedChanges,
        previous_updated: &HashMap<String, Option<Millis>>,
    ) -> Result<(), SyncError> {
        for batch in issues.chunks(COMMENT_BATCH) {
            for group in batch.chunks(COMMENT_CONCURRENCY) {
                let fetched = futures::future::try_join_all(group.iter().map(|issue| {
                    let previous = previous_updated.get(&issue.id).copied().flatten();
                    self.sync_comments(issue.clone(), previous)
                }))
                .await?;
                for (issue, comments) in group.iter().zip(fetched) {
                    for comment in comments {
                        changes.new_comments.push((issue.clone(), comment));
                    }
                }
            }
            sink.changed(CacheChanged {
                keys: batch.iter().map(|i| i.key.clone()).collect(),
                ..CacheChanged::default()
            });
        }
        Ok(())
    }

    async fn sync_comments(
        &self,
        issue: Issue,
        previous_updated: Option<Millis>,
    ) -> Result<Vec<quay_core::Comment>, SyncError> {
        let comments = self.client.comments(&issue.id).await?;
        let issue_id = issue.id.clone();
        self.blocking(move |s| {
            let stored_ids: HashSet<String> = if previous_updated.is_some() {
                s.list_comments(&issue_id, quay_store::Order::OldestFirst)?
                    .into_iter()
                    .map(|comment| comment.id)
                    .collect()
            } else {
                HashSet::new()
            };
            s.upsert_comments(&comments)?;
            let mut fresh = Vec::new();
            if let Some(previous_updated) = previous_updated {
                for comment in &comments {
                    if !stored_ids.contains(&comment.id) && comment.created > previous_updated {
                        fresh.push(comment.clone());
                    }
                }
            }
            Ok(fresh)
        })
        .await
    }

    /// Runs a store call on the blocking pool.
    async fn blocking<T, F>(&self, f: F) -> Result<T, SyncError>
    where
        T: Send + 'static,
        F: FnOnce(&Store) -> quay_store::Result<T> + Send + 'static,
    {
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || f(&store))
            .await
            .map_err(|_| SyncError::Task)?
            .map_err(SyncError::from)
    }
}

/// Fields whose changes produce notifications.
fn changed_fields(previous: &Issue, current: &Issue) -> Vec<&'static str> {
    let mut fields = Vec::new();
    if previous.status.id != current.status.id {
        fields.push("status");
    }
    if previous.priority.as_ref().map(|p| p.id.as_str()) != current.priority.as_ref().map(|p| p.id.as_str()) {
        fields.push("priority");
    }
    if previous.assignee.as_ref().map(|u| u.account_id.as_str())
        != current.assignee.as_ref().map(|u| u.account_id.as_str())
    {
        fields.push("assignee");
    }
    fields
}

#[must_use]
pub fn now_ms() -> Millis {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use quay_mock::{Fixtures, JIRA_EMAIL, JIRA_TOKEN, MockServer};
    use secrecy::SecretString;
    use std::sync::Mutex as StdMutex;

    #[derive(Default)]
    struct Recorder {
        changes: StdMutex<Vec<CacheChanged>>,
    }

    impl SyncSink for Recorder {
        fn status(&self, _: &SyncStatus) {}
        fn changed(&self, change: CacheChanged) {
            self.changes.lock().unwrap().push(change);
        }
    }

    impl Recorder {
        fn take(&self) -> Vec<CacheChanged> {
            std::mem::take(&mut *self.changes.lock().unwrap())
        }
    }

    fn w(q: &str) -> Watch {
        Watch::new(q, QUERY_LIMIT, true)
    }

    async fn setup() -> (MockServer, Arc<SyncEngine>, Store) {
        let server = MockServer::start(Fixtures::standard(now_ms())).await.unwrap();
        let client =
            JiraClient::new(&server.base_url(), JIRA_EMAIL, &SecretString::from(JIRA_TOKEN)).unwrap();
        let store = Store::open_in_memory().unwrap();
        (server, SyncEngine::new(client, store.clone()), store)
    }

    fn members(store: &Store, q: &str) -> Vec<String> {
        let mut keys: Vec<String> = store
            .list_issues(&quay_store::IssueQuery { member_of: Some(q.into()), ..Default::default() })
            .unwrap()
            .into_iter()
            .map(|i| i.key)
            .collect();
        keys.sort();
        keys
    }

    #[tokio::test]
    async fn first_sync_then_incremental() {
        let (server, engine, store) = setup().await;
        let rec = Recorder::default();
        let q = "project = HAL AND statusCategory != Done";
        engine.watch(vec![w(q)]).await.unwrap();

        engine.poll_once(&rec).await.unwrap();
        let first = members(&store, q);
        assert!(!first.is_empty());
        assert!(rec.take().iter().any(|c| c.queries == [q]));
        let with_comments = first
            .iter()
            .filter(|k| {
                let i = store.get_issue(k).unwrap().unwrap();
                store.comment_count(&i.id).unwrap() > 0
            })
            .count();
        assert!(with_comments > 0);

        // Nothing changed: one cheap search, nothing reported.
        server.state().clear_requests();
        engine.poll_once(&rec).await.unwrap();
        assert!(rec.take().is_empty());
        assert_eq!(server.state().requests().len(), 1);

        // A client reply bumps one issue; only it is refetched, with its comments.
        let key = first[0].clone();
        let issue = store.get_issue(&key).unwrap().unwrap();
        let before = store.comment_count(&issue.id).unwrap();
        server.state().set_now(now_ms() + 1000);
        server.state().add_comment(&key, "cust-0001", "Still broken at Leeds", true);
        engine.poll_once(&rec).await.unwrap();
        let changes = rec.take();
        assert!(changes.iter().all(|c| c.keys.iter().all(|k| *k == key)));
        assert!(changes.iter().any(|c| c.keys == [key.clone()]));
        assert_eq!(store.comment_count(&issue.id).unwrap(), before + 1);

        // Resolving it drops it from the query.
        server.state().set_status(&key, "Resolved");
        engine.poll_once(&rec).await.unwrap();
        assert!(!members(&store, q).contains(&key));
        assert!(rec.take().iter().any(|c| c.queries == [q]));
        server.stop().await;
    }

    #[tokio::test]
    async fn watch_dedupes_and_forgets_dropped_queries() {
        let (server, engine, store) = setup().await;
        let rec = Recorder::default();
        engine.watch(vec![w("project = HAL"), w(" project = HAL "), w("project = BRT")]).await.unwrap();
        engine.poll_once(&rec).await.unwrap();
        assert!(!members(&store, "project = BRT").is_empty());
        engine.watch(vec![w("project = HAL")]).await.unwrap();
        assert!(members(&store, "project = BRT").is_empty());
        assert!(!members(&store, "project = HAL").is_empty());
        server.stop().await;
    }

    #[tokio::test]
    async fn watching_nothing_makes_no_requests() {
        let (server, engine, _store) = setup().await;
        engine.watch(vec![w("  ")]).await.unwrap();
        server.state().clear_requests();
        engine.poll_once(&Recorder::default()).await.unwrap();
        assert!(server.state().requests().is_empty());
        server.stop().await;
    }

    #[tokio::test]
    async fn a_rejected_query_does_not_block_the_others() {
        let (server, engine, store) = setup().await;
        let rec = Recorder::default();
        engine.watch(vec![w("sprint in openSprints()"), w("project = HAL")]).await.unwrap();
        let r = engine.poll_once(&rec).await;
        assert!(matches!(r, Err(SyncError::Jira(JiraError::Http { status: 400, .. }))));
        assert!(!members(&store, "project = HAL").is_empty());
        server.stop().await;
    }

    #[tokio::test]
    async fn depth_bounds_the_sync_and_counts_skip_comments() {
        let server = MockServer::start(Fixtures::worst_case(now_ms())).await.unwrap();
        let client =
            JiraClient::new(&server.base_url(), JIRA_EMAIL, &SecretString::from(JIRA_TOKEN)).unwrap();
        let store = Store::open_in_memory().unwrap();
        let engine = SyncEngine::new(client, store.clone());
        // Same query twice: the deeper one and its comments win.
        engine
            .watch(vec![Watch::new("project = BIG", 40, false), Watch::new("project = BIG", 60, false)])
            .await
            .unwrap();
        server.state().clear_requests();
        engine.poll_once(&Recorder::default()).await.unwrap();
        assert_eq!(members(&store, "project = BIG").len(), 60);
        assert!(server.state().requests().iter().all(|r| !r.path.ends_with("/comment")));
        server.stop().await;
    }

    #[tokio::test]
    async fn spaces_sync() {
        let (server, engine, store) = setup().await;
        let rec = Recorder::default();
        engine.sync_spaces(&rec).await.unwrap();
        assert!(store.list_spaces().unwrap().iter().any(|s| s.key == "HAL"));
        assert!(rec.take().iter().any(|c| c.spaces));
        server.stop().await;
    }

    #[tokio::test]
    async fn space_logo_colours_extract_once_and_fall_back() {
        let (server, engine, store) = setup().await;
        let rec = Recorder::default();
        engine.sync_spaces(&rec).await.unwrap();
        let _ = rec.take();
        server.state().clear_requests();

        engine.extract_pending_space_colours(&rec).await.unwrap();
        let colours: std::collections::HashMap<String, Option<String>> =
            store.list_spaces().unwrap().into_iter().map(|s| (s.key, s.colour)).collect();
        // HAL asked for PNG and got one; BRT only serves SVG and still extracts.
        assert_eq!(colours["HAL"].as_deref(), Some("#e4572e"));
        assert_eq!(colours["BRT"].as_deref(), Some("#2e7dbd"));
        assert_eq!(colours["OKA"].as_deref(), Some("#5f8a2a"));
        // MFC's logo is black and white; INT's avatar 404s: both fall back.
        assert_eq!(colours["MFC"], None);
        assert_eq!(colours["INT"], None);
        // The same single download also keeps the image bytes and type for
        // every Space whose avatar succeeded, even when it has no usable colour.
        let logos: std::collections::HashMap<String, (Vec<u8>, String)> = store
            .list_space_logos()
            .unwrap()
            .into_iter()
            .map(|logo| (logo.key, (logo.bytes, logo.content_type)))
            .collect();
        assert_eq!(logos.len(), 4);
        assert!(logos["HAL"].0.starts_with(&[0x89, 0x50, 0x4e, 0x47]));
        assert_eq!(logos["HAL"].1, "image/png");
        assert_eq!(logos["BRT"].1, "image/svg+xml");
        assert!(logos["BRT"].0.starts_with(b"<svg"));
        assert_eq!(logos["OKA"].1, "image/png");
        assert_eq!(logos["MFC"].1, "image/svg+xml");
        assert!(!logos.contains_key("INT"));
        assert!(rec.take().iter().any(|c| c.spaces));

        let requests = server.state().requests();
        assert_eq!(requests.len(), 5);
        assert!(requests.iter().all(|r| r.method == "GET"));
        assert!(requests.iter().all(|r| r.path.starts_with("/avatar/project/")));
        assert!(requests.iter().all(|r| r.query.contains("format=png")));

        // Each logo is processed once: another pass makes no requests.
        server.state().clear_requests();
        engine.extract_pending_space_colours(&rec).await.unwrap();
        assert!(server.state().requests().is_empty());
        assert!(rec.take().is_empty());

        // Changing a Space's avatar URL processes the new logo only.
        let mut hal = store.list_spaces().unwrap().into_iter().find(|s| s.key == "HAL").unwrap();
        hal.colour = None;
        hal.avatar_url = Some(format!("{}/avatar/project/HAL?s=48&v=2", server.base_url()));
        store.upsert_spaces(&[hal]).unwrap();
        server.state().clear_requests();
        engine.extract_pending_space_colours(&rec).await.unwrap();
        assert_eq!(server.state().requests().len(), 1);
        let hal = store.list_spaces().unwrap().into_iter().find(|s| s.key == "HAL").unwrap();
        assert_eq!(hal.colour.as_deref(), Some("#e4572e"));
        let logos: std::collections::HashMap<String, String> =
            store.list_space_logos().unwrap().into_iter().map(|logo| (logo.key, logo.content_type)).collect();
        assert_eq!(logos.get("HAL").map(String::as_str), Some("image/png"));
        assert!(!logos.contains_key("INT"));
        server.stop().await;
    }
}
