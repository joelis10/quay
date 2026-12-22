//! Tauri commands. Each one is picked up by `collect_commands!` in `lib.rs`
//! and gets a typed TypeScript binding in `src/bindings.ts`.

use quay_core::Status;
use quay_core::dashboard::Dashboard;
use quay_core::filter::PanelFilter;
use quay_core::tempo::TempoWeek;
use quay_store::IssueQuery;
use secrecy::SecretString;
use serde::Serialize;
use specta::Type;
use tauri::{AppHandle, State};

use crate::error::{CommandError, CommandResult};
use crate::panels::{self, PanelRows, SpaceSummary};
use crate::state::{AppState, Connection, TempoConnection, UI, count_query, panel_query};
use crate::sync::{SyncStatus, now_ms};

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub platform: Platform,
}

#[derive(Debug, Clone, Copy, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum Platform {
    Macos,
    Linux,
    Other,
}

impl Platform {
    #[must_use]
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::Macos
        } else if cfg!(target_os = "linux") {
            Self::Linux
        } else {
            Self::Other
        }
    }
}

/// Basic facts about the running app. The interface uses `platform` for
/// window chrome (macOS draws traffic lights over the sidebar).
#[tauri::command]
pub fn app_info() -> CommandResult<AppInfo> {
    Ok(AppInfo { version: env!("CARGO_PKG_VERSION").to_owned(), platform: Platform::current() })
}

/// The connected Jira site, or `null` before setup.
#[tauri::command]
pub async fn connection(state: State<'_, AppState>) -> CommandResult<Option<Connection>> {
    state.connection().await
}

/// Checks the credentials against Jira, stores the token in the keychain
/// and starts syncing. `site` may be a bare host or any URL on the site.
#[tauri::command]
pub async fn connect_jira(
    app: AppHandle,
    state: State<'_, AppState>,
    site: String,
    email: String,
    token: String,
) -> CommandResult<Connection> {
    if site.trim().is_empty() || email.trim().is_empty() || token.trim().is_empty() {
        return Err(CommandError::Invalid("Site, email and token are all needed".into()));
    }
    state.connect(&app, &site, &email, SecretString::from(token.trim().to_owned())).await
}

/// Stops syncing and forgets the token. Cached data stays until pruned.
#[tauri::command]
pub async fn disconnect_jira(app: AppHandle, state: State<'_, AppState>) -> CommandResult<()> {
    state.disconnect(&app).await
}

/// The connected Tempo account, or `null` before Tempo setup.
#[tauri::command]
pub async fn tempo_connection(state: State<'_, AppState>) -> CommandResult<Option<TempoConnection>> {
    state.tempo_connection().await
}

/// Validates the Tempo token against today's worklogs, stores it in the
/// keychain and starts Tempo sync. Needs a Jira connection first.
#[tauri::command]
pub async fn connect_tempo(
    app: AppHandle,
    state: State<'_, AppState>,
    token: String,
) -> CommandResult<TempoConnection> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err(CommandError::Invalid("A Tempo token is needed".into()));
    }
    state.connect_tempo(&app, SecretString::from(trimmed.to_owned())).await
}

/// Stops Tempo sync, forgets the Tempo token and settings and clears worklogs.
#[tauri::command]
pub async fn disconnect_tempo(app: AppHandle, state: State<'_, AppState>) -> CommandResult<()> {
    state.disconnect_tempo(&app).await
}

fn tempo_sync_error(e: crate::tempo::TempoSyncError) -> CommandError {
    use crate::tempo::TempoSyncError;
    match e {
        TempoSyncError::Tempo(e) => crate::state::tempo_error(e),
        TempoSyncError::Jira(e) => crate::state::jira_error(e),
        TempoSyncError::Store(e) => CommandError::Storage(e.to_string()),
        TempoSyncError::Clock => CommandError::Invalid("The system clock is out of range".into()),
        TempoSyncError::Task => CommandError::Storage("task failed".into()),
    }
}

/// The Monday to Sunday Tempo week containing `date` (`YYYY-MM-DD`). Weeks
/// inside the background sync window come straight from the cache; older or
/// future weeks are fetched from Tempo for that range on demand. The
/// interface passes its local date so no time zone is needed.
#[tauri::command]
pub async fn tempo_week(state: State<'_, AppState>, date: String) -> CommandResult<TempoWeek> {
    let tempo = state.tempo_client().await?;
    let (jira, account_id) = if tempo.is_some() {
        let (connection, jira) = state.live_session().await?;
        (Some(jira), connection.account_id)
    } else {
        let account_id =
            state.connection().await?.map(|connection| connection.account_id).unwrap_or_default();
        (None, account_id)
    };
    let target = state.tempo_daily_target().await?;
    let week = crate::tempo::load_tempo_week(
        &state.store,
        jira.as_ref(),
        tempo.as_ref(),
        &account_id,
        target,
        now_ms(),
        &date,
    )
    .await
    .map_err(tempo_sync_error)?;
    week.ok_or_else(|| CommandError::Invalid("Date must use the YYYY-MM-DD format".into()))
}

/// One cached ticket choice for the Log time picker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CachedTicket {
    pub key: String,
    pub summary: String,
    pub space_key: String,
    pub space_colour: Option<String>,
}

/// Recent cached tickets matching a key or summary, newest first. Reads only
/// the local cache; typing an uncached key is still allowed when logging.
#[tauri::command]
pub async fn cached_tickets(
    state: State<'_, AppState>,
    query: String,
    limit: u32,
) -> CommandResult<Vec<CachedTicket>> {
    let needle = query.trim().to_lowercase();
    let limit = usize::try_from(limit.clamp(1, 50)).unwrap_or(20);
    let store = state.store.clone();
    tokio::task::spawn_blocking(move || -> quay_store::Result<Vec<CachedTicket>> {
        let issues = store.list_issues(&IssueQuery { limit: Some(500), ..Default::default() })?;
        let colours = crate::panels::colour_map(&store.list_spaces()?);
        let mut out = Vec::new();
        for issue in issues {
            if !needle.is_empty()
                && !issue.key.to_lowercase().contains(&needle)
                && !issue.summary.to_lowercase().contains(&needle)
            {
                continue;
            }
            let colour = colours.get(&issue.space_key).cloned();
            out.push(CachedTicket {
                key: issue.key,
                summary: issue.summary,
                space_key: issue.space_key,
                space_colour: colour,
            });
            if out.len() >= limit {
                break;
            }
        }
        Ok(out)
    })
    .await
    .map_err(|_| CommandError::Storage("task failed".into()))?
    .map_err(|e| CommandError::Storage(e.to_string()))
}

/// One cached ticket in the sidebar jump results.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JumpSearchTicket {
    pub key: String,
    pub summary: String,
    pub status: Status,
    pub space_colour: Option<String>,
}

/// One cached Space in the sidebar jump results.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JumpSearchSpace {
    pub key: String,
    pub name: String,
    pub colour: Option<String>,
}

/// Ranked results for the sidebar jump field: tickets before Spaces.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JumpSearchResult {
    pub tickets: Vec<JumpSearchTicket>,
    pub spaces: Vec<JumpSearchSpace>,
}

/// Searches cached tickets and Spaces for the sidebar jump field. Reads only
/// the local cache; matching and ranking live in `quay_store::rank_jump`.
#[tauri::command]
pub async fn search_jump(
    state: State<'_, AppState>,
    query: String,
    limit: u32,
    space_limit: u32,
    current_space: Option<String>,
) -> CommandResult<JumpSearchResult> {
    let ticket_limit = limit.clamp(1, 50);
    let space_limit = space_limit.clamp(0, 20);
    let store = state.store.clone();
    tokio::task::spawn_blocking(move || -> quay_store::Result<JumpSearchResult> {
        let spaces = store.list_spaces()?;
        let colours = crate::panels::colour_map(&spaces);
        let ranked = store.search_jump(&query, current_space.as_deref(), ticket_limit, space_limit)?;
        Ok(JumpSearchResult {
            tickets: ranked
                .tickets
                .into_iter()
                .map(|ticket| JumpSearchTicket {
                    key: ticket.key,
                    summary: ticket.summary,
                    status: ticket.status,
                    space_colour: colours.get(&ticket.space_key).cloned(),
                })
                .collect(),
            spaces: ranked
                .spaces
                .into_iter()
                .map(|space| JumpSearchSpace {
                    colour: colours.get(&space.key).cloned(),
                    key: space.key,
                    name: space.name,
                })
                .collect(),
        })
    })
    .await
    .map_err(|_| CommandError::Storage("task failed".into()))?
    .map_err(|e| CommandError::Storage(e.to_string()))
}

/// The daily Tempo target in seconds, defaulting to 7h 30m.
#[tauri::command]
pub async fn tempo_daily_target(state: State<'_, AppState>) -> CommandResult<u32> {
    state.tempo_daily_target().await
}

/// Sets the daily Tempo target in seconds, clamped to one day, and refreshes
/// Tempo panels.
#[tauri::command]
pub async fn set_tempo_daily_target(
    app: AppHandle,
    state: State<'_, AppState>,
    seconds: u32,
) -> CommandResult<()> {
    state.set_tempo_daily_target(&app, seconds).await
}

#[tauri::command]
pub fn sync_status(state: State<'_, AppState>) -> CommandResult<SyncStatus> {
    Ok(state.sync_status())
}

/// Polls Jira now instead of waiting for the next tick.
#[tauri::command]
pub async fn sync_now(state: State<'_, AppState>) -> CommandResult<()> {
    let engine = {
        let session = state.session.lock().await;
        let session = session.as_ref().ok_or(CommandError::NotConnected)?;
        session.poke_tempo();
        session.engine.clone()
    };
    engine.poke();
    Ok(())
}

/// Spaces with their colours and sidebar counts.
#[tauri::command]
pub async fn spaces(state: State<'_, AppState>) -> CommandResult<Vec<SpaceSummary>> {
    let q = count_query(&state.count_statuses().await?);
    state.db(move |s| panels::space_summaries(s, &q)).await
}

/// Statuses counted next to each Space (tickets assigned to me in these).
#[tauri::command]
pub async fn space_count_statuses(state: State<'_, AppState>) -> CommandResult<Vec<String>> {
    state.count_statuses().await
}

#[tauri::command]
pub async fn set_space_count_statuses(
    state: State<'_, AppState>,
    statuses: Vec<String>,
) -> CommandResult<()> {
    let clean: Vec<String> =
        statuses.into_iter().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect();
    state.set_count_statuses(clean).await?;
    state.rewatch().await
}

/// Every dashboard, starting with a starter dashboard on a new install.
#[tauri::command]
pub async fn dashboards(state: State<'_, AppState>) -> CommandResult<Vec<Dashboard>> {
    state.dashboards().await
}

/// Saves all dashboards and updates what the sync loop watches.
#[tauri::command]
pub async fn save_dashboards(state: State<'_, AppState>, dashboards: Vec<Dashboard>) -> CommandResult<()> {
    state.save_dashboards(dashboards).await?;
    state.rewatch().await
}

/// Rows for a ticket panel, from the cache. Cheap: call it whenever a
/// `CacheChanged` event mentions the panel's query or one of its keys.
#[tauri::command]
pub async fn panel_rows(
    state: State<'_, AppState>,
    filter: PanelFilter,
    limit: u32,
) -> CommandResult<PanelRows> {
    let me = state.connection().await?.map(|c| c.account_id).unwrap_or_default();
    let domains = state.client_domains().await?;
    let query = panel_query(&filter);
    let store = state.store.clone();
    tokio::task::spawn_blocking(move || {
        panels::rows(
            &store,
            &filter,
            &query,
            &me,
            &domains,
            now_ms(),
            usize::try_from(limit).unwrap_or(usize::MAX),
        )
    })
    .await
    .map_err(|_| CommandError::Storage("task failed".into()))?
    .map_err(|e| match e {
        panels::PanelError::Filter(f) => CommandError::Invalid(f.to_string()),
        panels::PanelError::Store(s) => CommandError::Storage(s.to_string()),
    })
}

/// The JQL a panel filter syncs, for showing in the filter editor.
#[tauri::command]
pub fn panel_jql(filter: PanelFilter) -> CommandResult<String> {
    Ok(panel_query(&filter))
}

/// A remembered interface preference (JSON text), such as sidebar order or
/// the ticket activity filter.
#[tauri::command]
pub async fn ui_state(state: State<'_, AppState>, key: String) -> CommandResult<Option<String>> {
    let v: Option<serde_json::Value> = state.db(move |s| s.get_kv(UI, &format!("pref:{key}"))).await?;
    Ok(v.map(|v| v.to_string()))
}

#[tauri::command]
pub async fn set_ui_state(state: State<'_, AppState>, key: String, value: String) -> CommandResult<()> {
    let v: serde_json::Value =
        serde_json::from_str(&value).map_err(|e| CommandError::Invalid(format!("not JSON: {e}")))?;
    state.db(move |s| s.set_kv(UI, &format!("pref:{key}"), &v)).await
}
