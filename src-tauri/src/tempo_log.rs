//! Tempo time logging from a ticket: reading the current user's worklogs on
//! one issue and creating a new worklog. The only write here is
//! `POST /worklogs`, sent when the user logs time.

use quay_core::Issue;
use quay_core::Worklog;
use quay_core::tempo::TempoEntry;
use quay_jira::{JiraClient, JiraError};
use quay_store::Store;
use quay_tempo::{NewWorklog, TempoClient};
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, State};
use time::format_description::FormatItem;
use time::macros::format_description;
use time::{Date, Time};

use crate::error::{CommandError, CommandResult};
use crate::state::{AppState, TauriSink, jira_error, tempo_error};
use crate::sync::{CacheChanged, SyncSink};

const DATE_FORMAT: &[FormatItem<'static>] = format_description!("[year]-[month]-[day]");
const TIME_SHORT_FORMAT: &[FormatItem<'static>] = format_description!("[hour]:[minute]");
const MIN_SECONDS: u32 = 60;
const MAX_SECONDS: u32 = 86_400;

/// Your Tempo time on one ticket: the total and its entries, newest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TicketTempo {
    /// False when Tempo isn't set up; `entries` is then empty.
    pub connected: bool,
    pub total_seconds: u32,
    pub entries: Vec<TempoEntry>,
}

impl TicketTempo {
    fn not_connected() -> Self {
        Self { connected: false, total_seconds: 0, entries: Vec::new() }
    }
}

/// Input for logging time on a ticket.
#[derive(Debug, Clone, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LogTimeInput {
    /// Local date as `YYYY-MM-DD`.
    pub date: String,
    /// Local start time as `HH:MM`.
    pub start_time: String,
    pub seconds: u32,
    /// Blank uses Tempo's default, `Working on issue {KEY}`.
    pub description: String,
}

fn normalise_key(key: &str) -> String {
    key.trim().to_ascii_uppercase()
}

fn jira_lookup_error(e: JiraError) -> CommandError {
    match e {
        JiraError::NotFound => {
            CommandError::Invalid("Issue does not exist or you do not have permission to see it.".into())
        }
        other => jira_error(other),
    }
}

fn parse_date(text: &str) -> Option<Date> {
    let bytes = text.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes.iter().enumerate().all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
    {
        return None;
    }
    Date::parse(text, DATE_FORMAT).ok()
}

fn parse_short_time(text: &str) -> Option<Time> {
    let bytes = text.as_bytes();
    if bytes.len() != 5
        || bytes[2] != b':'
        || !bytes.iter().enumerate().all(|(i, b)| i == 2 || b.is_ascii_digit())
    {
        return None;
    }
    Time::parse(text, TIME_SHORT_FORMAT).ok()
}

fn validate(input: &LogTimeInput) -> CommandResult<(String, String)> {
    if !(MIN_SECONDS..=MAX_SECONDS).contains(&input.seconds) {
        return Err(CommandError::Invalid("Duration must be between 1 minute and 24 hours".into()));
    }
    let date = input.date.trim();
    if parse_date(date).is_none() {
        return Err(CommandError::Invalid("Date must use the YYYY-MM-DD format".into()));
    }
    let start_time = input.start_time.trim();
    if parse_short_time(start_time).is_none() {
        return Err(CommandError::Invalid("Start time must use the HH:MM format".into()));
    }
    Ok((date.to_owned(), format!("{start_time}:00")))
}

async fn db<T, F>(store: &Store, f: F) -> CommandResult<T>
where
    T: Send + 'static,
    F: FnOnce(&Store) -> quay_store::Result<T> + Send + 'static,
{
    let store = store.clone();
    tokio::task::spawn_blocking(move || f(&store))
        .await
        .map_err(|_| CommandError::Storage("task failed".into()))?
        .map_err(|e| CommandError::Storage(e.to_string()))
}

fn build_tempo(issue: &Issue, mut worklogs: Vec<Worklog>, space_colour: Option<String>) -> TicketTempo {
    worklogs.sort_by(|a, b| {
        b.started
            .cmp(&a.started)
            .then_with(|| b.updated.cmp(&a.updated))
            .then_with(|| b.tempo_id.cmp(&a.tempo_id))
    });
    let mut total_seconds = 0u32;
    let entries = worklogs
        .iter()
        .map(|worklog| {
            total_seconds = total_seconds.saturating_add(worklog.duration_seconds);
            TempoEntry {
                tempo_id: worklog.tempo_id.clone(),
                issue_id: worklog.issue_id.clone(),
                issue_key: Some(issue.key.clone()),
                issue_summary: Some(issue.summary.clone()),
                space_key: Some(issue.space_key.clone()),
                space_colour: space_colour.clone(),
                started: worklog.started,
                duration_seconds: worklog.duration_seconds,
                description: worklog.description.clone(),
            }
        })
        .collect();
    TicketTempo { connected: true, total_seconds, entries }
}

struct TempoLogCtx {
    store: Store,
    tempo: TempoClient,
    jira: JiraClient,
    account_id: String,
}

impl TempoLogCtx {
    async fn resolve_issue(&self, key: &str) -> CommandResult<Issue> {
        let lookup = key.to_owned();
        if let Some(issue) = db(&self.store, move |s| s.get_issue(&lookup)).await? {
            return Ok(issue);
        }
        let issue = self
            .jira
            .issue(key)
            .await
            .map_err(jira_lookup_error)?
            .ok_or_else(|| CommandError::Invalid("The ticket no longer exists".into()))?;
        let stored = issue.clone();
        if let Err(e) = db(&self.store, move |s| s.upsert_issues(std::slice::from_ref(&stored))).await {
            tracing::warn!(%key, "could not cache issue: {e}");
        }
        Ok(issue)
    }

    fn mine(&self, worklogs: Vec<Worklog>) -> Vec<Worklog> {
        worklogs.into_iter().filter(|w| w.author_account_id == self.account_id).collect()
    }

    async fn space_colour(&self, space_key: &str) -> Option<String> {
        let key = space_key.to_owned();
        match db(&self.store, move |s| Ok(crate::panels::colour_map(&s.list_spaces()?).remove(&key))).await {
            Ok(colour) => colour,
            Err(e) => {
                tracing::warn!("could not read Space colour: {e}");
                None
            }
        }
    }

    async fn fetch_issue_tempo(&self, issue: &Issue) -> CommandResult<TicketTempo> {
        let all = self.tempo.issue_worklogs(&issue.id).await.map_err(tempo_error)?;
        let mine = self.mine(all);
        let stored = mine.clone();
        db(&self.store, move |s| s.upsert_worklogs(&stored)).await?;
        let colour = self.space_colour(&issue.space_key).await;
        Ok(build_tempo(issue, mine, colour))
    }

    async fn cached_for_issue(&self, issue: &Issue) -> CommandResult<Vec<Worklog>> {
        let issue_id = issue.id.clone();
        let account_id = self.account_id.clone();
        db(&self.store, move |s| {
            let all = s.list_worklogs(0, i64::MAX)?;
            Ok(all
                .into_iter()
                .filter(|w| w.issue_id == issue_id && w.author_account_id == account_id)
                .collect())
        })
        .await
    }

    async fn reload_after_write(&self, issue: &Issue, created: &Worklog) -> TicketTempo {
        let colour = self.space_colour(&issue.space_key).await;
        match self.tempo.issue_worklogs(&issue.id).await {
            Ok(all) => {
                let mine = self.mine(all);
                let stored = mine.clone();
                if let Err(e) = db(&self.store, move |s| s.upsert_worklogs(&stored)).await {
                    tracing::warn!(key = %issue.key, "could not store worklogs: {e}");
                }
                build_tempo(issue, mine, colour)
            }
            Err(e) => {
                tracing::warn!(key = %issue.key, "could not reload worklogs after logging time: {e}");
                let mut worklogs = self.cached_for_issue(issue).await.unwrap_or_else(|e| {
                    tracing::warn!(key = %issue.key, "could not read cached worklogs: {e}");
                    Vec::new()
                });
                if !worklogs.iter().any(|w| w.tempo_id == created.tempo_id) {
                    worklogs.push(created.clone());
                }
                build_tempo(issue, worklogs, colour)
            }
        }
    }

    async fn ticket_tempo(&self, key: &str) -> CommandResult<TicketTempo> {
        let key = normalise_key(key);
        let issue = self.resolve_issue(&key).await?;
        self.fetch_issue_tempo(&issue).await
    }

    async fn log_time(
        &self,
        key: &str,
        input: LogTimeInput,
        sink: &dyn SyncSink,
    ) -> CommandResult<TicketTempo> {
        let (date, start_time) = validate(&input)?;
        let key = normalise_key(key);
        let issue = self.resolve_issue(&key).await?;
        let Some(issue_id) = issue.id.parse::<u64>().ok() else {
            return Err(CommandError::Invalid("This issue cannot be logged in Tempo".into()));
        };
        let description = input.description.trim();
        let description = if description.is_empty() {
            format!("Working on issue {}", issue.key)
        } else {
            description.to_owned()
        };
        let created = self
            .tempo
            .create_worklog(NewWorklog {
                issue_id,
                author_account_id: self.account_id.clone(),
                start_date: date,
                start_time,
                time_spent_seconds: input.seconds,
                description,
            })
            .await
            .map_err(tempo_error)?;
        let stored = created.clone();
        if let Err(e) = db(&self.store, move |s| s.upsert_worklogs(std::slice::from_ref(&stored))).await {
            tracing::warn!(key = %issue.key, "could not store the new worklog: {e}");
        }
        sink.changed(CacheChanged {
            keys: vec![issue.key.clone()],
            worklogs: true,
            ..CacheChanged::default()
        });
        Ok(self.reload_after_write(&issue, &created).await)
    }
}

async fn jira_context(state: &AppState) -> CommandResult<(JiraClient, String)> {
    let (connection, client) = state.live_session().await?;
    Ok((client, connection.account_id))
}

/// The current user's Tempo worklogs on this ticket, all time, newest first,
/// with their total. Not connected to Tempo returns `connected: false` with
/// no entries, never an error.
#[tauri::command]
pub async fn ticket_tempo(state: State<'_, AppState>, key: String) -> CommandResult<TicketTempo> {
    let (jira, account_id) = jira_context(state.inner()).await?;
    let Some(tempo) = state.tempo_client().await? else {
        return Ok(TicketTempo::not_connected());
    };
    let ctx = TempoLogCtx { store: state.store.clone(), tempo, jira, account_id };
    ctx.ticket_tempo(&key).await
}

/// WRITES TO TEMPO. Logs one worklog for the connected user and returns the
/// refreshed entries and total for the ticket. A blank description uses
/// `Working on issue {KEY}`. Emits `CacheChanged` with the ticket key. A
/// failed reload after a successful write falls back to the created worklog
/// and cached entries, so a successful write never looks failed.
#[tauri::command]
pub async fn log_time(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    input: LogTimeInput,
) -> CommandResult<TicketTempo> {
    let (jira, account_id) = jira_context(state.inner()).await?;
    let Some(tempo) = state.tempo_client().await? else {
        return Err(CommandError::NotConnected);
    };
    let ctx = TempoLogCtx { store: state.store.clone(), tempo, jira, account_id };
    let sink = TauriSink::new(app, state.status.clone());
    ctx.log_time(&key, input, &sink).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    use quay_mock::{Failure, Fixtures, JIRA_EMAIL, JIRA_TOKEN, MockServer, TEMPO_TOKEN};
    use secrecy::SecretString;
    use serde_json::{Value, json};

    use crate::sync::SyncStatus;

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

    const NOW: i64 = 1_797_525_667_118;
    const ME: &str = "me-0001";

    struct Harness {
        server: MockServer,
        ctx: TempoLogCtx,
        rec: Recorder,
    }

    async fn setup() -> Harness {
        let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
        let jira = JiraClient::new(&server.base_url(), JIRA_EMAIL, &SecretString::from(JIRA_TOKEN)).unwrap();
        let tempo = TempoClient::new(&server.tempo_base_url(), &SecretString::from(TEMPO_TOKEN)).unwrap();
        let store = Store::open_in_memory().unwrap();
        // Cache the spaces and issues like a running app, so most lookups hit the store.
        let spaces = jira.spaces().await.unwrap();
        store.upsert_spaces(&spaces).unwrap();
        let ctx = TempoLogCtx { store, tempo, jira, account_id: ME.to_owned() };
        Harness { server, ctx, rec: Recorder::default() }
    }

    fn input(date: &str, time: &str, seconds: u32, description: &str) -> LogTimeInput {
        LogTimeInput {
            date: date.to_owned(),
            start_time: time.to_owned(),
            seconds,
            description: description.to_owned(),
        }
    }

    fn posts(server: &MockServer) -> Vec<quay_mock::RecordedRequest> {
        server.state().requests().into_iter().filter(|r| r.method == "POST").collect()
    }

    fn body(request: &quay_mock::RecordedRequest) -> Value {
        serde_json::from_str(&request.body).unwrap()
    }

    #[tokio::test]
    async fn ticket_tempo_totals_and_lists_only_my_entries_newest_first() {
        let Harness { server, ctx, .. } = setup().await;
        // Another person's worklog on the same issue must not count.
        assert!(server.state().add_worklog(
            "HAL-1",
            "priya-0002",
            "2026-12-18",
            "09:00:00",
            3600,
            "Priya's work"
        ));
        // A second entry of mine, older than today's standard one.
        assert!(server.state().add_worklog("HAL-1", ME, "2026-12-16", "10:00:00", 1800, "Earlier check"));
        server.state().clear_requests();
        let tempo = ctx.ticket_tempo("hal-1").await.unwrap();
        assert!(tempo.connected);
        assert_eq!(tempo.entries.len(), 2);
        assert_eq!(tempo.total_seconds, 2700 + 1800);
        assert!(tempo.entries.iter().all(|e| e.description != "Priya's work"));
        assert!(tempo.entries.windows(2).all(|w| w[0].started >= w[1].started));
        assert_eq!(tempo.entries[0].issue_key.as_deref(), Some("HAL-1"));
        assert_eq!(tempo.entries[0].duration_seconds, 2700);
        assert_eq!(tempo.entries[0].description, "Investigated scanner sync logs for Leeds depot");
        assert_eq!(tempo.entries[1].duration_seconds, 1800);

        // The entries are now in the local store too, for the Tempo panels.
        let stored = ctx.store.list_worklogs(0, i64::MAX).unwrap();
        assert!(stored.iter().any(|w| w.description == "Earlier check" && w.author_account_id == ME));
        assert!(!stored.iter().any(|w| w.description == "Priya's work"));

        let requests = server.state().requests();
        let get =
            requests.iter().find(|r| r.method == "GET" && r.path == "/tempo/4/worklogs/issue/10001").unwrap();
        assert!(get.query.contains("offset=0"));
        assert!(requests.iter().all(|r| r.method == "GET"));
        server.stop().await;
    }

    #[tokio::test]
    async fn ticket_tempo_fetches_the_issue_when_it_is_not_cached() {
        let Harness { server, ctx, .. } = setup().await;
        let tempo = ctx.ticket_tempo("HAL-1").await.unwrap();
        assert_eq!(tempo.total_seconds, 2700);
        let requests = server.state().requests();
        assert!(requests.iter().any(|r| r.method == "GET" && r.path == "/rest/api/3/issue/HAL-1"));
        let cached = ctx.store.get_issue("HAL-1").unwrap();
        assert!(cached.is_some());
        server.stop().await;
    }

    #[tokio::test]
    async fn log_time_posts_once_upserts_emits_and_returns_the_new_entry() {
        let Harness { server, ctx, rec } = setup().await;
        server.state().clear_requests();
        let before = ctx.store.list_worklogs(0, i64::MAX).unwrap().len();
        let tempo = ctx
            .log_time("hal-10", input("2026-12-17", "15:05", 3900, "  Webhook retry backoff  "), &rec)
            .await
            .unwrap();
        assert!(tempo.connected);
        assert_eq!(tempo.total_seconds, 3900);
        assert_eq!(tempo.entries.len(), 1);
        assert_eq!(tempo.entries[0].duration_seconds, 3900);
        assert_eq!(tempo.entries[0].description, "Webhook retry backoff");
        assert_eq!(tempo.entries[0].issue_key.as_deref(), Some("HAL-10"));
        // 15:05 on 2026-12-17 is stored as wall-clock time, not shifted by a zone.
        assert_eq!(
            tempo.entries[0].started,
            time::PrimitiveDateTime::new(
                time::Date::from_calendar_date(2026, time::Month::December, 17).unwrap(),
                time::Time::from_hms(15, 5, 0).unwrap(),
            )
            .assume_utc()
            .unix_timestamp()
                * 1000
        );

        let posts = posts(&server);
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0].path, "/tempo/4/worklogs");
        let issue_id = server.state().issue("HAL-10").unwrap()["id"].as_str().unwrap().to_owned();
        assert_eq!(
            body(&posts[0]),
            json!({
                "issueId": issue_id.parse::<u64>().unwrap(),
                "authorAccountId": ME,
                "startDate": "2026-12-17",
                "startTime": "15:05:00",
                "timeSpentSeconds": 3900,
                "description": "Webhook retry backoff"
            })
        );
        let stored = ctx.store.list_worklogs(0, i64::MAX).unwrap();
        assert_eq!(stored.len(), before + 1);
        assert!(stored.iter().any(|w| w.description == "Webhook retry backoff"));
        let changes = rec.take();
        assert!(changes.iter().any(|c| c.worklogs && c.keys == ["HAL-10"]));
        server.stop().await;
    }

    #[tokio::test]
    async fn log_time_blank_description_uses_tempos_default() {
        let Harness { server, ctx, rec } = setup().await;
        server.state().clear_requests();
        let tempo = ctx.log_time("HAL-11", input("2026-12-17", "09:00", 900, "   "), &rec).await.unwrap();
        assert_eq!(tempo.entries[0].description, "Working on issue HAL-11");
        let posts = posts(&server);
        assert_eq!(posts.len(), 1);
        assert_eq!(body(&posts[0])["description"], "Working on issue HAL-11");
        server.stop().await;
    }

    #[tokio::test]
    async fn log_time_validation_errors_send_nothing() {
        let Harness { server, ctx, rec } = setup().await;
        server.state().clear_requests();
        let cases = [
            (input("2026-12-17", "09:00", 0, "Too short"), "Duration must be between 1 minute and 24 hours"),
            (
                input("2026-12-17", "09:00", 59, "Under a minute"),
                "Duration must be between 1 minute and 24 hours",
            ),
            (
                input("2026-12-17", "09:00", 86_401, "Over a day"),
                "Duration must be between 1 minute and 24 hours",
            ),
            (input("17/12/2026", "09:00", 900, "Bad date"), "Date must use the YYYY-MM-DD format"),
            (input("2026-02-30", "09:00", 900, "Bad date"), "Date must use the YYYY-MM-DD format"),
            (input("2026-12-17", "9:00", 900, "Bad time"), "Start time must use the HH:MM format"),
            (input("2026-12-17", "25:00", 900, "Bad time"), "Start time must use the HH:MM format"),
        ];
        for (bad, expected) in cases {
            match ctx.log_time("HAL-12", bad.clone(), &rec).await {
                Err(CommandError::Invalid(message)) => assert_eq!(message, expected, "{bad:?}"),
                other => panic!("expected invalid for {bad:?}, got {other:?}"),
            }
        }
        assert!(server.state().requests().is_empty(), "no request should be sent");
        assert!(rec.take().is_empty());
        server.stop().await;
    }

    #[tokio::test]
    async fn log_time_does_not_retry_a_failed_post() {
        let Harness { server, ctx, rec } = setup().await;
        // Cache the issue and its worklogs first, so the only request left is the POST.
        ctx.ticket_tempo("HAL-12").await.unwrap();
        server.state().clear_requests();
        server.state().fail_next(Failure::ServerError, 1);
        let before = server.state().worklogs().len();
        let err =
            ctx.log_time("HAL-12", input("2026-12-17", "09:00", 900, "No retry"), &rec).await.unwrap_err();
        match err {
            CommandError::Network(message) => assert!(message.contains("500"), "{message}"),
            other => panic!("expected network error, got {other:?}"),
        }
        let posts = posts(&server);
        assert_eq!(posts.len(), 1, "a 500 on POST must not be retried");
        assert_eq!(server.state().worklogs().len(), before);
        assert!(rec.take().is_empty());
        server.stop().await;
    }

    #[tokio::test]
    async fn log_time_auth_error_reads_as_rejected_token() {
        let Harness { server, mut ctx, rec } = setup().await;
        ctx.tempo = TempoClient::new(&server.tempo_base_url(), &SecretString::from("wrong")).unwrap();
        let err = ctx.log_time("HAL-12", input("2026-12-17", "09:00", 900, "Nope"), &rec).await.unwrap_err();
        match err {
            CommandError::Auth(message) => assert_eq!(message, "Tempo rejected that token"),
            other => panic!("expected auth error, got {other:?}"),
        }
        server.stop().await;
    }

    #[tokio::test]
    async fn a_failed_reload_after_a_write_still_returns_success() {
        let Harness { server, ctx, .. } = setup().await;
        // Cache one earlier entry for the ticket, then log another without
        // reaching Tempo for the follow-up read.
        assert!(server.state().add_worklog("HAL-12", ME, "2026-12-15", "10:00:00", 600, "Cached check"));
        ctx.ticket_tempo("HAL-12").await.unwrap();
        let issue = ctx.resolve_issue("HAL-12").await.unwrap();
        let created = Worklog {
            tempo_id: "9999".to_owned(),
            issue_id: issue.id.clone(),
            author_account_id: ME.to_owned(),
            started: 1_797_498_000_000,
            duration_seconds: 900,
            description: "Logged before reload failed".to_owned(),
            updated: NOW,
        };
        let offline =
            TempoClient::new("http://127.0.0.1:1/tempo/4", &SecretString::from(TEMPO_TOKEN)).unwrap();
        let fallback_ctx = TempoLogCtx {
            store: ctx.store.clone(),
            tempo: offline,
            jira: ctx.jira.clone(),
            account_id: ME.to_owned(),
        };
        let tempo = fallback_ctx.reload_after_write(&issue, &created).await;
        assert!(tempo.connected);
        assert_eq!(tempo.total_seconds, 600 + 900);
        assert_eq!(tempo.entries.len(), 2);
        assert_eq!(tempo.entries[0].description, "Logged before reload failed");
        server.stop().await;
    }
}
