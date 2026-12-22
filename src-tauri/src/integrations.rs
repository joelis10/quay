//! GitHub, Google Calendar (iCal) and Google Tasks integration commands,
//! connection state, background refresh and the read/write paths.
//!
//! Secrets only live in `quay_platform::Secrets`: the GitHub token, the
//! calendar iCal address and the Google refresh token. Connection records in
//! SQLite hold only the login, sync times and plain-language errors.

use std::sync::Arc;
use std::time::Duration;

use quay_core::{ExternalItem, GoogleTask, GoogleTaskList, Millis};
use quay_integrations::github::{GitHubClient, GitHubError};
use quay_integrations::google::{
    GoogleClient, GoogleError, OAUTH_AUTH_URL, OAUTH_TOKEN_URL, PendingOAuth, TASKS_SCOPE,
};
use quay_integrations::ical::{self, CalendarClient, IcalError};
use quay_platform::SecretKind;
use quay_store::Store;
use secrecy::SecretString;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::error::{CommandError, CommandResult};
use crate::state::{AppState, SETTINGS, TauriSink};
use crate::sync::{CacheChanged, SyncSink, now_ms};

pub const INTEGRATION_POLL_INTERVAL: Duration = Duration::from_secs(15 * 60);
const WINDOW_PAST_DAYS: i64 = 13;
const WINDOW_FUTURE_DAYS: i64 = 1;
const GOOGLE_SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);

pub(crate) const KEY_GITHUB_CONNECTION: &str = "githubConnection";
pub(crate) const KEY_CALENDAR_CONNECTION: &str = "calendarConnection";
pub(crate) const KEY_GOOGLE_CONNECTION: &str = "googleConnection";
const KEY_GOOGLE_CLIENT_ID: &str = "googleClientId";

/// The connected GitHub account. The token lives in the keychain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GitHubConnection {
    pub login: String,
    pub last_synced: Option<Millis>,
    pub last_error: Option<String>,
}

/// The connected Google Calendar iCal feed. The secret address is only in
/// the keychain, never in this record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CalendarConnection {
    /// The calendar's `X-WR-CALNAME`, when the feed has one.
    #[serde(default)]
    pub name: Option<String>,
    pub last_synced: Option<Millis>,
    pub last_error: Option<String>,
}

/// The Google Tasks sign-in state. The refresh token lives in the keychain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GoogleConnection {
    pub last_synced: Option<Millis>,
    pub last_error: Option<String>,
    /// The refresh token expired or was revoked: the row offers Sign in again.
    #[serde(default)]
    pub needs_sign_in: bool,
}

/// Handles for the running integration background tasks.
#[derive(Debug, Default)]
pub(crate) struct IntegrationRuntime {
    github_cancel: Option<CancellationToken>,
    calendar_cancel: Option<CancellationToken>,
    google_cancel: Option<CancellationToken>,
    oauth_cancel: Option<CancellationToken>,
    google_client: Option<Arc<GoogleClient>>,
}

#[derive(Debug, thiserror::Error)]
enum IntegrationError {
    #[error(transparent)]
    GitHub(#[from] GitHubError),
    #[error(transparent)]
    Calendar(#[from] IcalError),
    #[error(transparent)]
    Google(#[from] GoogleError),
    #[error("local cache: {0}")]
    Store(#[from] quay_store::StoreError),
    #[error("background task failed")]
    Task,
    #[error("system clock is out of range")]
    Clock,
}

fn github_error_text(e: &IntegrationError) -> String {
    match e {
        IntegrationError::GitHub(GitHubError::Auth) => "GitHub rejected that token".into(),
        IntegrationError::GitHub(GitHubError::RateLimited) => {
            "GitHub rate limit reached, try again later".into()
        }
        IntegrationError::GitHub(GitHubError::Network(_)) => "Can't reach GitHub".into(),
        IntegrationError::GitHub(GitHubError::Decode(_)) => "GitHub sent something unexpected".into(),
        IntegrationError::GitHub(GitHubError::Http { status, .. }) => {
            format!("GitHub returned {status}")
        }
        IntegrationError::GitHub(GitHubError::InvalidBase(_)) => "GitHub address is invalid".into(),
        IntegrationError::Calendar(IcalError::InvalidUrl(_)) => {
            "Use the https address from Google Calendar's secret iCal setting".into()
        }
        IntegrationError::Calendar(IcalError::NotCalendar) => {
            "That link isn't a Google Calendar iCal feed".into()
        }
        IntegrationError::Calendar(IcalError::Http(404)) => {
            "That calendar link didn't work. Check it is the secret iCal address".into()
        }
        IntegrationError::Calendar(IcalError::Http(status)) => {
            format!("The calendar returned {status}")
        }
        IntegrationError::Calendar(IcalError::Network(_)) => "Can't reach the calendar".into(),
        IntegrationError::Calendar(IcalError::TooLarge) => "That calendar feed is too large".into(),
        IntegrationError::Google(GoogleError::SignInAgain) => "Sign in again".into(),
        IntegrationError::Google(GoogleError::RateLimited) => {
            "Google rate limit reached, try again later".into()
        }
        IntegrationError::Google(GoogleError::Network(_)) => "Can't reach Google".into(),
        IntegrationError::Google(GoogleError::Http { status, .. }) => {
            format!("Google returned {status}")
        }
        IntegrationError::Google(other) => other.to_string(),
        IntegrationError::Store(_) | IntegrationError::Task | IntegrationError::Clock => {
            "Couldn't save the refresh".into()
        }
    }
}

fn github_command_error(e: GitHubError) -> CommandError {
    match e {
        GitHubError::Auth => CommandError::Auth("GitHub rejected that token".into()),
        GitHubError::RateLimited => {
            CommandError::Network("GitHub rate limit reached, try again later".into())
        }
        GitHubError::InvalidBase(m) => CommandError::Invalid(format!("Invalid GitHub address: {m}")),
        GitHubError::Network(_) => CommandError::Network("Can't reach GitHub".into()),
        GitHubError::Decode(_) => CommandError::Network("GitHub sent something unexpected".into()),
        GitHubError::Http { status, .. } => CommandError::Network(format!("GitHub returned {status}")),
    }
}

fn calendar_command_error(e: IcalError) -> CommandError {
    match e {
        IcalError::InvalidUrl(m) => CommandError::Invalid(format!(
            "Use the https address from Google Calendar's secret iCal setting ({m})"
        )),
        IcalError::NotCalendar => CommandError::Invalid("That link isn't a Google Calendar iCal feed".into()),
        IcalError::Http(404) => CommandError::Invalid(
            "That calendar link didn't work. Check it is the secret iCal address".into(),
        ),
        IcalError::Http(status) => CommandError::Network(format!("The calendar returned {status}")),
        IcalError::Network(_) => CommandError::Network("Can't reach the calendar".into()),
        IcalError::TooLarge => CommandError::Invalid("That calendar feed is too large".into()),
    }
}

fn google_command_error(e: GoogleError) -> CommandError {
    match e {
        GoogleError::Auth => {
            CommandError::Auth("Google rejected the OAuth client ID or client secret".into())
        }
        GoogleError::SignInAgain => CommandError::Auth("Sign in again".into()),
        GoogleError::Invalid(m) => CommandError::Invalid(m),
        GoogleError::Network(_) => CommandError::Network("Can't reach Google".into()),
        GoogleError::Decode(_) => CommandError::Network("Google sent something unexpected".into()),
        GoogleError::Http { status, .. } => CommandError::Network(format!("Google returned {status}")),
        GoogleError::RateLimited => {
            CommandError::Network("Google rate limit reached, try again later".into())
        }
        GoogleError::Timeout => CommandError::Invalid("Sign-in timed out".into()),
        GoogleError::Cancelled => CommandError::Invalid("Sign-in was cancelled".into()),
        GoogleError::StateMismatch => CommandError::Invalid("Sign-in didn't match. Try again".into()),
        GoogleError::OAuth(m) => CommandError::Auth(format!("Google sign-in failed: {m}")),
    }
}

fn with_connection<T, F>(store: &Store, key: &str, f: F) -> quay_store::Result<()>
where
    T: DeserializeOwned + Serialize,
    F: FnOnce(&mut T),
{
    let Some(mut value): Option<T> = store.get_kv(SETTINGS, key)? else { return Ok(()) };
    f(&mut value);
    store.set_kv(SETTINGS, key, &value)
}

async fn run_store<T, F>(store: &Store, f: F) -> Result<T, IntegrationError>
where
    T: Send + 'static,
    F: FnOnce(&Store) -> quay_store::Result<T> + Send + 'static,
{
    let store = store.clone();
    tokio::task::spawn_blocking(move || f(&store))
        .await
        .map_err(|_| IntegrationError::Task)?
        .map_err(IntegrationError::from)
}

fn emit_integrations(app: &AppHandle, state: &AppState) {
    let sink = TauriSink::new(app.clone(), state.status.clone());
    sink.changed(CacheChanged { integrations: true, ..CacheChanged::default() });
}

// ---- GitHub sync -----------------------------------------------------------

#[derive(Debug)]
struct GitHubEngine {
    client: GitHubClient,
    store: Store,
    login: String,
    wake: Notify,
}

impl GitHubEngine {
    fn new(client: GitHubClient, store: Store, login: String) -> Arc<Self> {
        Arc::new(Self { client, store, login, wake: Notify::new() })
    }

    async fn sync_once(&self, now: Millis, sink: &dyn SyncSink) -> Result<(), IntegrationError> {
        let result = self.sync_inner(now).await;
        match &result {
            Ok(()) => {
                if let Err(e) = run_store(&self.store, move |s| {
                    with_connection::<GitHubConnection, _>(s, KEY_GITHUB_CONNECTION, |c| {
                        c.last_synced = Some(now);
                        c.last_error = None;
                    })
                })
                .await
                {
                    tracing::warn!("could not save GitHub sync state: {e}");
                }
                sink.changed(CacheChanged { integrations: true, ..CacheChanged::default() });
            }
            Err(e) => {
                let message = github_error_text(e);
                if let Err(store_err) = run_store(&self.store, move |s| {
                    with_connection::<GitHubConnection, _>(s, KEY_GITHUB_CONNECTION, |c| {
                        c.last_error = Some(message);
                    })
                })
                .await
                {
                    tracing::warn!("could not save GitHub sync error: {store_err}");
                }
            }
        }
        result
    }

    async fn sync_inner(&self, now: Millis) -> Result<(), IntegrationError> {
        let tz = ical::local_timezone();
        let (from, to) = ical::local_window(now, tz, WINDOW_PAST_DAYS, WINDOW_FUTURE_DAYS)
            .ok_or(IntegrationError::Clock)?;
        let items = self.client.activity(&self.login, &from, &to).await?;
        let pairs: Vec<(String, ExternalItem)> = items
            .into_iter()
            .filter_map(|item| {
                let day = ical::local_day(item.at, tz)?;
                if day >= from && day <= to { Some((day, item)) } else { None }
            })
            .collect();
        let (from_key, to_key) = (from.clone(), to.clone());
        run_store(&self.store, move |s| s.replace_external_items("github", &from_key, &to_key, &pairs))
            .await?;
        Ok(())
    }

    async fn run(self: Arc<Self>, sink: Arc<dyn SyncSink>, interval: Duration, cancel: CancellationToken) {
        loop {
            let result = tokio::select! {
                () = cancel.cancelled() => return,
                r = self.sync_once(now_ms(), sink.as_ref()) => r,
            };
            match &result {
                Ok(()) => {}
                Err(IntegrationError::GitHub(GitHubError::Auth)) => return,
                Err(e) => tracing::warn!("GitHub sync failed: {e}"),
            }
            tokio::select! {
                () = cancel.cancelled() => return,
                () = tokio::time::sleep(interval) => {}
                () = self.wake.notified() => {}
            }
        }
    }
}

// ---- Calendar sync ---------------------------------------------------------

#[derive(Debug)]
struct CalendarEngine {
    client: CalendarClient,
    store: Store,
    wake: Notify,
}

impl CalendarEngine {
    fn new(client: CalendarClient, store: Store) -> Arc<Self> {
        Arc::new(Self { client, store, wake: Notify::new() })
    }

    async fn sync_once(&self, now: Millis, sink: &dyn SyncSink) -> Result<(), IntegrationError> {
        let result = self.sync_inner(now).await;
        match &result {
            Ok(()) => {
                if let Err(e) = run_store(&self.store, move |s| {
                    with_connection::<CalendarConnection, _>(s, KEY_CALENDAR_CONNECTION, |c| {
                        c.last_synced = Some(now);
                        c.last_error = None;
                    })
                })
                .await
                {
                    tracing::warn!("could not save calendar sync state: {e}");
                }
                sink.changed(CacheChanged { integrations: true, ..CacheChanged::default() });
            }
            Err(e) => {
                let message = github_error_text(e);
                if let Err(store_err) = run_store(&self.store, move |s| {
                    with_connection::<CalendarConnection, _>(s, KEY_CALENDAR_CONNECTION, |c| {
                        c.last_error = Some(message);
                    })
                })
                .await
                {
                    tracing::warn!("could not save calendar sync error: {store_err}");
                }
            }
        }
        result
    }

    async fn sync_inner(&self, now: Millis) -> Result<(), IntegrationError> {
        let tz = ical::local_timezone();
        let (from, to) = ical::local_window(now, tz, WINDOW_PAST_DAYS, WINDOW_FUTURE_DAYS)
            .ok_or(IntegrationError::Clock)?;
        let items = self.client.events(&from, &to, tz).await?;
        let pairs: Vec<(String, ExternalItem)> = items
            .into_iter()
            .filter_map(|item| {
                let day = ical::local_day(item.at, tz)?;
                if day >= from && day <= to { Some((day, item)) } else { None }
            })
            .collect();
        let (from_key, to_key) = (from.clone(), to.clone());
        run_store(&self.store, move |s| s.replace_external_items("calendar", &from_key, &to_key, &pairs))
            .await?;
        Ok(())
    }

    async fn run(self: Arc<Self>, sink: Arc<dyn SyncSink>, interval: Duration, cancel: CancellationToken) {
        loop {
            if let Err(e) = tokio::select! {
                () = cancel.cancelled() => return,
                r = self.sync_once(now_ms(), sink.as_ref()) => r,
            } {
                tracing::warn!("calendar sync failed: {e}");
            }
            tokio::select! {
                () = cancel.cancelled() => return,
                () = tokio::time::sleep(interval) => {}
                () = self.wake.notified() => {}
            }
        }
    }
}

// ---- Google Tasks sync -----------------------------------------------------

#[derive(Debug)]
struct GoogleEngine {
    client: Arc<GoogleClient>,
    store: Store,
    wake: Notify,
}

impl GoogleEngine {
    fn new(client: Arc<GoogleClient>, store: Store) -> Arc<Self> {
        Arc::new(Self { client, store, wake: Notify::new() })
    }

    async fn sync_once(&self, now: Millis, sink: &dyn SyncSink) -> Result<(), IntegrationError> {
        let result = self.sync_inner().await;
        match &result {
            Ok(()) => {
                if let Err(e) = run_store(&self.store, move |s| {
                    with_connection::<GoogleConnection, _>(s, KEY_GOOGLE_CONNECTION, |c| {
                        c.last_synced = Some(now);
                        c.last_error = None;
                        c.needs_sign_in = false;
                    })
                })
                .await
                {
                    tracing::warn!("could not save Google sync state: {e}");
                }
                sink.changed(CacheChanged { integrations: true, ..CacheChanged::default() });
            }
            Err(IntegrationError::Google(GoogleError::SignInAgain)) => {
                if let Err(store_err) = run_store(&self.store, move |s| {
                    with_connection::<GoogleConnection, _>(s, KEY_GOOGLE_CONNECTION, |c| {
                        c.last_error = Some("Sign in again".into());
                        c.needs_sign_in = true;
                    })
                })
                .await
                {
                    tracing::warn!("could not save Google sync error: {store_err}");
                }
                sink.changed(CacheChanged { integrations: true, ..CacheChanged::default() });
            }
            Err(e) => {
                let message = github_error_text(e);
                if let Err(store_err) = run_store(&self.store, move |s| {
                    with_connection::<GoogleConnection, _>(s, KEY_GOOGLE_CONNECTION, |c| {
                        c.last_error = Some(message);
                    })
                })
                .await
                {
                    tracing::warn!("could not save Google sync error: {store_err}");
                }
            }
        }
        result
    }

    async fn sync_inner(&self) -> Result<(), IntegrationError> {
        let lists = self.client.lists().await?;
        let mut tasks: Vec<(String, Vec<GoogleTask>)> = Vec::with_capacity(lists.len());
        for list in &lists {
            tasks.push((list.id.clone(), self.client.tasks(&list.id, false).await?));
        }
        let stored_lists = lists.clone();
        let stored_tasks = tasks.clone();
        run_store(&self.store, move |s| {
            s.replace_google_task_lists(&stored_lists)?;
            for (list_id, list_tasks) in &stored_tasks {
                s.replace_google_tasks(list_id, list_tasks)?;
            }
            Ok(())
        })
        .await?;
        Ok(())
    }

    async fn run(self: Arc<Self>, sink: Arc<dyn SyncSink>, interval: Duration, cancel: CancellationToken) {
        loop {
            let result = tokio::select! {
                () = cancel.cancelled() => return,
                r = self.sync_once(now_ms(), sink.as_ref()) => r,
            };
            match &result {
                Ok(()) => {}
                Err(IntegrationError::Google(GoogleError::SignInAgain)) => return,
                Err(e) => tracing::warn!("Google Tasks sync failed: {e}"),
            }
            tokio::select! {
                () = cancel.cancelled() => return,
                () = tokio::time::sleep(interval) => {}
                () = self.wake.notified() => {}
            }
        }
    }
}

// ---- App state wiring ------------------------------------------------------

impl AppState {
    pub async fn github_connection(&self) -> CommandResult<Option<GitHubConnection>> {
        self.db(|s| s.get_kv(SETTINGS, KEY_GITHUB_CONNECTION)).await
    }

    pub async fn calendar_connection(&self) -> CommandResult<Option<CalendarConnection>> {
        self.db(|s| s.get_kv(SETTINGS, KEY_CALENDAR_CONNECTION)).await
    }

    pub async fn google_connection(&self) -> CommandResult<Option<GoogleConnection>> {
        self.db(|s| s.get_kv(SETTINGS, KEY_GOOGLE_CONNECTION)).await
    }

    /// The configured Google OAuth client ID: saved in Settings first, then
    /// the build-time `QUAY_GOOGLE_CLIENT_ID` environment variable.
    pub async fn google_client_id(&self) -> CommandResult<Option<String>> {
        let saved: Option<String> = self.db(|s| s.get_kv(SETTINGS, KEY_GOOGLE_CLIENT_ID)).await?;
        Ok(saved.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).or_else(build_client_id))
    }

    async fn start_github(&self, app: &AppHandle, client: GitHubClient, login: String) {
        let mut rt = self.integrations.lock().await;
        if let Some(old) = rt.github_cancel.take() {
            old.cancel();
        }
        let engine = GitHubEngine::new(client, self.store.clone(), login);
        let cancel = self.integration_scope.token().child_token();
        let sink: Arc<dyn SyncSink> = Arc::new(TauriSink::new(app.clone(), self.status.clone()));
        self.integration_scope
            .spawn("github-sync", engine.run(sink, INTEGRATION_POLL_INTERVAL, cancel.clone()));
        rt.github_cancel = Some(cancel);
    }

    async fn start_calendar(&self, app: &AppHandle, client: CalendarClient) {
        let mut rt = self.integrations.lock().await;
        if let Some(old) = rt.calendar_cancel.take() {
            old.cancel();
        }
        let engine = CalendarEngine::new(client, self.store.clone());
        let cancel = self.integration_scope.token().child_token();
        let sink: Arc<dyn SyncSink> = Arc::new(TauriSink::new(app.clone(), self.status.clone()));
        self.integration_scope
            .spawn("calendar-sync", engine.run(sink, INTEGRATION_POLL_INTERVAL, cancel.clone()));
        rt.calendar_cancel = Some(cancel);
    }

    async fn start_google(&self, app: &AppHandle, client: Arc<GoogleClient>) {
        let mut rt = self.integrations.lock().await;
        if let Some(old) = rt.google_cancel.take() {
            old.cancel();
        }
        rt.google_client = Some(client.clone());
        let engine = GoogleEngine::new(client, self.store.clone());
        let cancel = self.integration_scope.token().child_token();
        let sink: Arc<dyn SyncSink> = Arc::new(TauriSink::new(app.clone(), self.status.clone()));
        self.integration_scope
            .spawn("google-tasks-sync", engine.run(sink, INTEGRATION_POLL_INTERVAL, cancel.clone()));
        rt.google_cancel = Some(cancel);
    }

    async fn mark_google_sign_in_again(&self, app: &AppHandle) {
        if let Some(cancel) = self.integrations.lock().await.google_cancel.take() {
            cancel.cancel();
        }
        let _ = self
            .db(|s| {
                with_connection::<GoogleConnection, _>(s, KEY_GOOGLE_CONNECTION, |c| {
                    c.last_error = Some("Sign in again".into());
                    c.needs_sign_in = true;
                })
            })
            .await;
        emit_integrations(app, self);
    }

    pub async fn connect_github(
        &self,
        app: &AppHandle,
        token: SecretString,
    ) -> CommandResult<GitHubConnection> {
        let client = GitHubClient::new(&token).map_err(github_command_error)?;
        let user = client.verify().await.map_err(github_command_error)?;
        self.secrets.set(SecretKind::GithubToken, &token)?;
        let connection = GitHubConnection { login: user.login, last_synced: None, last_error: None };
        let saved = connection.clone();
        self.db(move |s| s.set_kv(SETTINGS, KEY_GITHUB_CONNECTION, &saved)).await?;
        self.start_github(app, client, connection.login.clone()).await;
        emit_integrations(app, self);
        Ok(connection)
    }

    pub async fn disconnect_github(&self, app: &AppHandle) -> CommandResult<()> {
        if let Some(cancel) = self.integrations.lock().await.github_cancel.take() {
            cancel.cancel();
        }
        self.secrets.delete(SecretKind::GithubToken)?;
        self.db(|s| {
            s.delete_kv(SETTINGS, KEY_GITHUB_CONNECTION)?;
            s.clear_external_items("github")
        })
        .await?;
        emit_integrations(app, self);
        Ok(())
    }

    pub async fn connect_calendar(
        &self,
        app: &AppHandle,
        address: SecretString,
    ) -> CommandResult<CalendarConnection> {
        let client = CalendarClient::new(&address).map_err(calendar_command_error)?;
        let name = client.verify().await.map_err(calendar_command_error)?;
        self.secrets.set(SecretKind::CalendarUrl, &address)?;
        let connection = CalendarConnection { name, last_synced: None, last_error: None };
        let saved = connection.clone();
        self.db(move |s| s.set_kv(SETTINGS, KEY_CALENDAR_CONNECTION, &saved)).await?;
        self.start_calendar(app, client).await;
        emit_integrations(app, self);
        Ok(connection)
    }

    pub async fn disconnect_calendar(&self, app: &AppHandle) -> CommandResult<()> {
        if let Some(cancel) = self.integrations.lock().await.calendar_cancel.take() {
            cancel.cancel();
        }
        self.secrets.delete(SecretKind::CalendarUrl)?;
        self.db(|s| {
            s.delete_kv(SETTINGS, KEY_CALENDAR_CONNECTION)?;
            s.clear_external_items("calendar")
        })
        .await?;
        emit_integrations(app, self);
        Ok(())
    }

    pub async fn set_google_client_id(&self, client_id: String) -> CommandResult<Option<String>> {
        let trimmed = client_id.trim().to_owned();
        let clean = if trimmed.is_empty() { None } else { Some(trimmed) };
        match clean.clone() {
            Some(value) => self.db(move |s| s.set_kv(SETTINGS, KEY_GOOGLE_CLIENT_ID, &value)).await?,
            None => self.db(|s| s.delete_kv(SETTINGS, KEY_GOOGLE_CLIENT_ID)).await?,
        }
        self.google_client_id().await
    }

    /// Stores the Google OAuth client secret in the OS keychain, or removes it
    /// when empty. It is never written to SQLite or logs.
    pub async fn set_google_client_secret(&self, client_secret: String) -> CommandResult<()> {
        let trimmed = client_secret.trim();
        if trimmed.is_empty() {
            self.secrets.delete(SecretKind::GoogleClientSecret)?;
        } else {
            self.secrets.set(SecretKind::GoogleClientSecret, &SecretString::from(trimmed.to_owned()))?;
        }
        Ok(())
    }

    async fn google_client_secret(&self) -> CommandResult<Option<SecretString>> {
        Ok(self.secrets.get(SecretKind::GoogleClientSecret)?)
    }

    pub async fn google_sign_in(&self, app: &AppHandle) -> CommandResult<GoogleConnection> {
        let client_id = self
            .google_client_id()
            .await?
            .ok_or_else(|| CommandError::Invalid("Add a Google OAuth client ID first".into()))?;
        let client_secret = self.google_client_secret().await?;
        let pending = PendingOAuth::start(&client_id, OAUTH_AUTH_URL, TASKS_SCOPE)
            .await
            .map_err(google_command_error)?;
        app.opener()
            .open_url(pending.url.as_str(), None::<&str>)
            .map_err(|_| CommandError::Invalid("Couldn't open the browser for Google sign-in".into()))?;
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| CommandError::Network(e.without_url().to_string()))?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        let cancel = self.integration_scope.token().child_token();
        {
            let mut rt = self.integrations.lock().await;
            if let Some(old) = rt.oauth_cancel.replace(cancel.clone()) {
                old.cancel();
            }
        }
        let exchange_client_id = client_id.clone();
        let exchange_secret = client_secret.clone();
        self.integration_scope.spawn("google-oauth", async move {
            let result = tokio::select! {
                () = cancel.cancelled() => Err(GoogleError::Cancelled),
                r = pending.exchange(
                    &http,
                    OAUTH_TOKEN_URL,
                    &exchange_client_id,
                    exchange_secret.as_ref(),
                    GOOGLE_SIGN_IN_TIMEOUT,
                ) => r,
            };
            let _ = tx.send(result);
        });
        let grant = rx
            .await
            .map_err(|_| CommandError::Network("Sign-in stopped".into()))?
            .map_err(google_command_error)?;
        let Some(refresh) = grant.refresh_token.clone() else {
            return Err(CommandError::Invalid("Google didn't return a refresh token. Try again.".into()));
        };
        self.secrets.set(SecretKind::GoogleRefreshToken, &refresh)?;
        let connection = GoogleConnection { last_synced: None, last_error: None, needs_sign_in: false };
        let saved = connection.clone();
        self.db(move |s| s.set_kv(SETTINGS, KEY_GOOGLE_CONNECTION, &saved)).await?;
        let client =
            GoogleClient::new(&client_id, client_secret.as_ref(), &refresh).map_err(google_command_error)?;
        let expires_at = grant.expires_at_ms();
        client.set_access_token(grant.access_token, expires_at).await;
        self.start_google(app, Arc::new(client)).await;
        emit_integrations(app, self);
        Ok(connection)
    }

    pub async fn cancel_google_sign_in(&self) {
        if let Some(cancel) = self.integrations.lock().await.oauth_cancel.take() {
            cancel.cancel();
        }
    }

    pub async fn disconnect_google(&self, app: &AppHandle) -> CommandResult<()> {
        {
            let mut rt = self.integrations.lock().await;
            if let Some(cancel) = rt.google_cancel.take() {
                cancel.cancel();
            }
            if let Some(cancel) = rt.oauth_cancel.take() {
                cancel.cancel();
            }
            rt.google_client = None;
        }
        self.secrets.delete(SecretKind::GoogleRefreshToken)?;
        self.db(|s| {
            s.delete_kv(SETTINGS, KEY_GOOGLE_CONNECTION)?;
            s.clear_google_tasks()
        })
        .await?;
        emit_integrations(app, self);
        Ok(())
    }

    async fn google_client(&self) -> CommandResult<Option<Arc<GoogleClient>>> {
        let Some(connection) = self.google_connection().await? else { return Ok(None) };
        if connection.needs_sign_in {
            return Err(CommandError::Auth("Sign in again".into()));
        }
        if let Some(client) = self.integrations.lock().await.google_client.clone() {
            return Ok(Some(client));
        }
        let Some(refresh) = self.secrets.get(SecretKind::GoogleRefreshToken)? else {
            return Ok(None);
        };
        let Some(client_id) = self.google_client_id().await? else {
            return Err(CommandError::Invalid("Add a Google OAuth client ID first".into()));
        };
        let client_secret = self.google_client_secret().await?;
        let client = Arc::new(
            GoogleClient::new(&client_id, client_secret.as_ref(), &refresh).map_err(google_command_error)?,
        );
        self.integrations.lock().await.google_client = Some(client.clone());
        Ok(Some(client))
    }

    /// Marks a task complete or not complete with one PATCH after the click.
    pub async fn set_task_completed(
        &self,
        app: &AppHandle,
        list_id: &str,
        task_id: &str,
        completed: bool,
    ) -> CommandResult<GoogleTask> {
        let Some(client) = self.google_client().await? else {
            return Err(CommandError::Auth("Not signed in to Google".into()));
        };
        let task = match client.set_completed(list_id, task_id, completed).await {
            Ok(task) => task,
            Err(GoogleError::SignInAgain) => {
                self.mark_google_sign_in_again(app).await;
                return Err(CommandError::Auth("Sign in again".into()));
            }
            Err(e) => return Err(google_command_error(e)),
        };
        let (list, id) = (list_id.to_owned(), task_id.to_owned());
        let cached = self.db(move |s| s.set_google_task_completed(&list, &id, completed)).await?;
        emit_integrations(app, self);
        Ok(cached.unwrap_or(task))
    }

    /// Starts background refresh for every saved integration. Missing
    /// tokens mean "not connected"; failures never stop the app from opening.
    pub async fn resume_integrations(&self, app: &AppHandle) {
        match self.github_connection().await {
            Ok(Some(connection)) => match self.secrets.get(SecretKind::GithubToken) {
                Ok(Some(token)) => match GitHubClient::new(&token) {
                    Ok(client) => self.start_github(app, client, connection.login).await,
                    Err(e) => tracing::warn!("could not start GitHub sync: {e}"),
                },
                Ok(None) => {
                    tracing::info!("forgetting GitHub connection without a saved token");
                    let _ = self
                        .db(|s| {
                            s.delete_kv(SETTINGS, KEY_GITHUB_CONNECTION)?;
                            s.clear_external_items("github")
                        })
                        .await;
                }
                Err(e) => tracing::warn!("could not read GitHub token: {e}"),
            },
            Ok(None) => {}
            Err(e) => tracing::warn!("could not read GitHub settings: {e}"),
        }

        match self.calendar_connection().await {
            Ok(Some(_)) => match self.secrets.get(SecretKind::CalendarUrl) {
                Ok(Some(url)) => match CalendarClient::new(&url) {
                    Ok(client) => self.start_calendar(app, client).await,
                    Err(e) => tracing::warn!("could not start calendar sync: {e}"),
                },
                Ok(None) => {
                    tracing::info!("forgetting calendar connection without a saved address");
                    let _ = self
                        .db(|s| {
                            s.delete_kv(SETTINGS, KEY_CALENDAR_CONNECTION)?;
                            s.clear_external_items("calendar")
                        })
                        .await;
                }
                Err(e) => tracing::warn!("could not read calendar address: {e}"),
            },
            Ok(None) => {}
            Err(e) => tracing::warn!("could not read calendar settings: {e}"),
        }

        match self.google_connection().await {
            Ok(Some(connection)) if !connection.needs_sign_in => {
                match self.secrets.get(SecretKind::GoogleRefreshToken) {
                    Ok(Some(refresh)) => match self.google_client_id().await {
                        Ok(Some(client_id)) => match self.google_client_secret().await {
                            Ok(client_secret) => {
                                match GoogleClient::new(&client_id, client_secret.as_ref(), &refresh) {
                                    Ok(client) => self.start_google(app, Arc::new(client)).await,
                                    Err(e) => {
                                        tracing::warn!("could not start Google Tasks sync: {e}");
                                    }
                                }
                            }
                            Err(e) => tracing::warn!("could not read Google client secret: {e}"),
                        },
                        Ok(None) => {
                            tracing::warn!("Google Tasks is connected but has no OAuth client ID");
                        }
                        Err(e) => tracing::warn!("could not read Google client ID: {e}"),
                    },
                    Ok(None) => {
                        if let Err(e) = self
                            .db(|s| {
                                with_connection::<GoogleConnection, _>(s, KEY_GOOGLE_CONNECTION, |c| {
                                    c.last_error = Some("Sign in again".into());
                                    c.needs_sign_in = true;
                                })
                            })
                            .await
                        {
                            tracing::warn!("could not update Google connection: {e}");
                        }
                    }
                    Err(e) => tracing::warn!("could not read Google refresh token: {e}"),
                }
            }
            Ok(_) => {}
            Err(e) => tracing::warn!("could not read Google settings: {e}"),
        }
    }
}

fn build_client_id() -> Option<String> {
    option_env!("QUAY_GOOGLE_CLIENT_ID").map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

// ---- Commands --------------------------------------------------------------

#[tauri::command]
pub async fn github_connection(state: State<'_, AppState>) -> CommandResult<Option<GitHubConnection>> {
    state.github_connection().await
}

/// Validates a GitHub token (classic or fine-grained) with `GET /user`, stores it in the
/// keychain and starts the 15 minute refresh.
#[tauri::command]
pub async fn connect_github(
    app: AppHandle,
    state: State<'_, AppState>,
    token: String,
) -> CommandResult<GitHubConnection> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err(CommandError::Invalid("A GitHub token is needed".into()));
    }
    state.connect_github(&app, SecretString::from(trimmed.to_owned())).await
}

/// Stops GitHub refresh, deletes the token and clears cached GitHub items.
#[tauri::command]
pub async fn disconnect_github(app: AppHandle, state: State<'_, AppState>) -> CommandResult<()> {
    state.disconnect_github(&app).await
}

#[tauri::command]
pub async fn calendar_connection(state: State<'_, AppState>) -> CommandResult<Option<CalendarConnection>> {
    state.calendar_connection().await
}

/// Validates the secret iCal address, stores it in the keychain and starts
/// the 15 minute refresh.
#[tauri::command]
pub async fn connect_calendar(
    app: AppHandle,
    state: State<'_, AppState>,
    address: String,
) -> CommandResult<CalendarConnection> {
    let trimmed = address.trim();
    if trimmed.is_empty() {
        return Err(CommandError::Invalid("A calendar address is needed".into()));
    }
    state.connect_calendar(&app, SecretString::from(trimmed.to_owned())).await
}

/// Stops calendar refresh, deletes the secret address and clears cached events.
#[tauri::command]
pub async fn disconnect_calendar(app: AppHandle, state: State<'_, AppState>) -> CommandResult<()> {
    state.disconnect_calendar(&app).await
}

#[tauri::command]
pub async fn google_connection(state: State<'_, AppState>) -> CommandResult<Option<GoogleConnection>> {
    state.google_connection().await
}

/// The Google OAuth client ID from Settings, or `QUAY_GOOGLE_CLIENT_ID`.
#[tauri::command]
pub async fn google_client_id(state: State<'_, AppState>) -> CommandResult<Option<String>> {
    state.google_client_id().await
}

#[tauri::command]
pub async fn set_google_client_id(
    state: State<'_, AppState>,
    client_id: String,
) -> CommandResult<Option<String>> {
    state.set_google_client_id(client_id).await
}

/// Stores the Google OAuth client secret in the OS keychain, or clears it
/// when empty.
#[tauri::command]
pub async fn set_google_client_secret(
    state: State<'_, AppState>,
    client_secret: String,
) -> CommandResult<()> {
    state.set_google_client_secret(client_secret).await
}

/// Opens Google sign-in in the system browser and waits for the loopback
/// redirect. The listener is owned by the supervisor and closed afterwards.
#[tauri::command]
pub async fn google_sign_in(app: AppHandle, state: State<'_, AppState>) -> CommandResult<GoogleConnection> {
    state.google_sign_in(&app).await
}

/// Cancels a Google sign-in that is still waiting for the browser redirect.
#[tauri::command]
pub async fn cancel_google_sign_in(state: State<'_, AppState>) -> CommandResult<()> {
    state.cancel_google_sign_in().await;
    Ok(())
}

/// Stops Google Tasks refresh, deletes the refresh token and clears cached
/// task lists and tasks.
#[tauri::command]
pub async fn disconnect_google(app: AppHandle, state: State<'_, AppState>) -> CommandResult<()> {
    state.disconnect_google(&app).await
}

/// Cached Google task lists in the user's order.
#[tauri::command]
pub async fn google_task_lists(state: State<'_, AppState>) -> CommandResult<Vec<GoogleTaskList>> {
    state.db(|s| s.google_task_lists()).await
}

/// Cached tasks for one list, in the API order.
#[tauri::command]
pub async fn google_tasks(state: State<'_, AppState>, list_id: String) -> CommandResult<Vec<GoogleTask>> {
    if list_id.trim().is_empty() {
        return Err(CommandError::Invalid("A task list is needed".into()));
    }
    state.db(move |s| s.google_tasks(&list_id)).await
}

/// Marks a task complete or not complete. Sent once, only from a click.
#[tauri::command]
pub async fn set_task_completed(
    app: AppHandle,
    state: State<'_, AppState>,
    list_id: String,
    task_id: String,
    completed: bool,
) -> CommandResult<GoogleTask> {
    if list_id.trim().is_empty() || task_id.trim().is_empty() {
        return Err(CommandError::Invalid("A task is needed".into()));
    }
    state.set_task_completed(&app, &list_id, &task_id, completed).await
}

/// Cached calendar events whose local start day is in `[from, to]`.
#[tauri::command]
pub async fn calendar_events(
    state: State<'_, AppState>,
    from: String,
    to: String,
) -> CommandResult<Vec<ExternalItem>> {
    if ical::parse_date_range(&from, &to).is_none() {
        return Err(CommandError::Invalid("Dates must use the YYYY-MM-DD format".into()));
    }
    state.db(move |s| s.external_items("calendar", &from, &to)).await
}

/// Cached GitHub activity whose local start day is in `[from, to]`.
#[tauri::command]
pub async fn github_activity(
    state: State<'_, AppState>,
    from: String,
    to: String,
) -> CommandResult<Vec<ExternalItem>> {
    if ical::parse_date_range(&from, &to).is_none() {
        return Err(CommandError::Invalid("Dates must use the YYYY-MM-DD format".into()));
    }
    state.db(move |s| s.external_items("github", &from, &to)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    use crate::sync::SyncStatus;
    use quay_mock::{
        CALENDAR_SECRET, Fixtures, GITHUB_LOGIN, GITHUB_TOKEN, GOOGLE_REFRESH_TOKEN, MockServer,
    };
    use secrecy::ExposeSecret;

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
        fn took_integration_change(&self) -> bool {
            let changes = std::mem::take(&mut *self.changes.lock().unwrap_or_else(|e| e.into_inner()));
            changes.iter().any(|c| c.integrations)
        }
    }

    fn now_in_december() -> Millis {
        // 2026-12-18T12:00:00Z
        1_797_600_000_000
    }

    #[tokio::test]
    async fn github_engine_stores_activity_and_records_sync_state() {
        let server = MockServer::start(Fixtures::standard(now_in_december())).await.unwrap();
        let store = Store::open_in_memory().unwrap();
        store
            .set_kv(
                SETTINGS,
                KEY_GITHUB_CONNECTION,
                &GitHubConnection { login: GITHUB_LOGIN.into(), last_synced: None, last_error: None },
            )
            .unwrap();
        let client = GitHubClient::with_base(
            &format!("{}/github", server.base_url()),
            &SecretString::from(GITHUB_TOKEN),
        )
        .unwrap();
        let engine = GitHubEngine::new(client, store.clone(), GITHUB_LOGIN.to_owned());
        let rec = Recorder::default();
        let now = now_in_december();
        engine.sync_once(now, &rec).await.unwrap();
        assert!(rec.took_integration_change());
        let items = store.external_items("github", "2026-12-04", "2026-12-18").unwrap();
        assert!(items.len() >= 5);
        let connection: GitHubConnection = store.get_kv(SETTINGS, KEY_GITHUB_CONNECTION).unwrap().unwrap();
        assert_eq!(connection.last_synced, Some(now));
        assert_eq!(connection.last_error, None);
        server.stop().await;
    }

    #[tokio::test]
    async fn calendar_engine_stores_events_and_records_errors() {
        let server = MockServer::start(Fixtures::standard(now_in_december())).await.unwrap();
        let store = Store::open_in_memory().unwrap();
        store
            .set_kv(
                SETTINGS,
                KEY_CALENDAR_CONNECTION,
                &CalendarConnection { name: None, last_synced: None, last_error: None },
            )
            .unwrap();
        let url = format!("{}/calendar/{}/basic.ics", server.base_url(), CALENDAR_SECRET);
        let client = CalendarClient::new(&SecretString::from(url)).unwrap();
        let engine = CalendarEngine::new(client, store.clone());
        let rec = Recorder::default();
        engine.sync_once(now_in_december(), &rec).await.unwrap();
        assert!(rec.took_integration_change());
        let items = store.external_items("calendar", "2026-12-04", "2026-12-18").unwrap();
        assert!(items.iter().any(|i| i.title == "Team offsite" && i.all_day));
        assert!(items.iter().any(|i| i.title == "Daily standup moved"));
        let connection: CalendarConnection =
            store.get_kv(SETTINGS, KEY_CALENDAR_CONNECTION).unwrap().unwrap();
        assert!(connection.last_synced.is_some());
        assert_eq!(connection.last_error, None);

        // A broken feed records a plain error and keeps the cache.
        let bad = CalendarClient::new(&SecretString::from(format!(
            "{}/calendar/wrong/basic.ics",
            server.base_url()
        )))
        .unwrap();
        let bad_engine = CalendarEngine::new(bad, store.clone());
        let err = bad_engine.sync_once(now_in_december(), &Recorder::default()).await;
        assert!(err.is_err());
        let connection: CalendarConnection =
            store.get_kv(SETTINGS, KEY_CALENDAR_CONNECTION).unwrap().unwrap();
        assert!(connection.last_error.is_some());
        assert_eq!(store.external_items("calendar", "2026-12-04", "2026-12-18").unwrap().len(), items.len());
        server.stop().await;
    }

    #[tokio::test]
    async fn google_engine_syncs_lists_and_tasks_and_flags_revoked_tokens() {
        let server = MockServer::start(Fixtures::standard(now_in_december())).await.unwrap();
        let store = Store::open_in_memory().unwrap();
        store
            .set_kv(
                SETTINGS,
                KEY_GOOGLE_CONNECTION,
                &GoogleConnection { last_synced: None, last_error: None, needs_sign_in: false },
            )
            .unwrap();
        let client = Arc::new(
            GoogleClient::with_endpoints(
                &format!("{}/tasks/v1", server.base_url()),
                &format!("{}/oauth2/token", server.base_url()),
                "client-1",
                None,
                &SecretString::from(GOOGLE_REFRESH_TOKEN),
            )
            .unwrap(),
        );
        let engine = GoogleEngine::new(client, store.clone());
        let rec = Recorder::default();
        engine.sync_once(now_in_december(), &rec).await.unwrap();
        assert!(rec.took_integration_change());
        let lists = store.google_task_lists().unwrap();
        assert_eq!(lists.len(), 2);
        let tasks = store.google_tasks("list-1").unwrap();
        assert_eq!(tasks.len(), 4);
        let connection: GoogleConnection = store.get_kv(SETTINGS, KEY_GOOGLE_CONNECTION).unwrap().unwrap();
        assert_eq!(connection.last_synced, Some(now_in_december()));
        assert!(!connection.needs_sign_in);

        let revoked = Arc::new(
            GoogleClient::with_endpoints(
                &format!("{}/tasks/v1", server.base_url()),
                &format!("{}/oauth2/token", server.base_url()),
                "client-1",
                None,
                &SecretString::from("revoked"),
            )
            .unwrap(),
        );
        let bad_engine = GoogleEngine::new(revoked, store.clone());
        let err = bad_engine.sync_once(now_in_december(), &Recorder::default()).await;
        assert!(matches!(err, Err(IntegrationError::Google(GoogleError::SignInAgain))));
        let connection: GoogleConnection = store.get_kv(SETTINGS, KEY_GOOGLE_CONNECTION).unwrap().unwrap();
        assert!(connection.needs_sign_in);
        assert_eq!(connection.last_error.as_deref(), Some("Sign in again"));
        // Cached tasks stay readable while asking for sign-in.
        assert_eq!(store.google_tasks("list-1").unwrap().len(), 4);
        server.stop().await;
    }

    #[test]
    fn client_id_prefers_build_env_when_nothing_is_saved() {
        let saved: Option<String> = None;
        let fallback =
            saved.map(|s: String| s.trim().to_owned()).filter(|s| !s.is_empty()).or_else(build_client_id);
        // Without a build-time env var in tests this is None; when set it is
        // the trimmed value.
        if let Some(env) = option_env!("QUAY_GOOGLE_CLIENT_ID") {
            assert_eq!(fallback.as_deref(), Some(env.trim()));
        } else {
            assert_eq!(fallback, None);
        }
    }

    #[test]
    fn _secret_is_not_debug_printed() {
        let s = SecretString::from("mock-github-token");
        assert!(!format!("{s:?}").contains("mock-github-token"));
        assert_eq!(s.expose_secret(), "mock-github-token");
    }
}
