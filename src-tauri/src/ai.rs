//! AI settings, providers, privacy, cache and the four features.
//!
//! Every ticket-derived string goes through `quay_ai::privacy` before it is
//! sent. Provider keys and ChatGPT tokens live in `quay_platform::Secrets`
//! and are never returned to the interface.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex as StdMutex, PoisonError};

use quay_ai::cache::{self, Feature};
use quay_ai::features::{
    self, PROMPT_VERSION, PromptCandidate, PromptComment, clean_tidy_reply, parse_rank_choices,
    parse_search_terms, parse_summary, parse_timesheet_cards, tidy_messages, tidy_user_prompt,
    timesheet_user_prompt,
};
use quay_ai::oauth::{
    CALLBACK_TIMEOUT, CHATGPT_AUTHORIZE_URL, CHATGPT_RESOURCE, CHATGPT_SCOPES, CHATGPT_TOKEN_URL,
    OAuthEndpoints, begin_authorization, exchange_code, refresh_tokens,
};
use quay_ai::privacy::{PrivacyContext, SensitiveLocation, find_sensitive, redact, strip_quoted};
use quay_ai::provider::{
    AiHttp, CHATGPT_BASE_URL, ChatGptProvider, ChatMessage, ChatRequest, ModelOption, OPENCODE_GO_BASE_URL,
    OPENCODE_ZEN_BASE_URL, OpenAiCompatibleProvider, Provider,
};
use quay_ai::settings::{
    AiSettings, CHATGPT_MODEL, DAILY_LIMIT_DEFAULT, ProviderKind, RunMode, SimilarScope, TidyTone,
};
use quay_ai::{AiError, GoUsage};
use quay_core::{AccountKind, Comment, Issue, Space};
use quay_jira::adf::to_text;
use quay_jira::{JiraClient, JiraError};
use quay_platform::{SecretKind, Secrets};
use quay_store::{Order, Store};
use secrecy::SecretString;
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;
use tauri_specta::Event;
use tokio_util::sync::CancellationToken;

use crate::error::{CommandError, CommandResult};
use crate::state::{AppState, SETTINGS, jira_error};
use crate::supervisor::Scope;
use crate::sync::now_ms;

pub const KEY_AI_SETTINGS: &str = "aiSettings";
pub const KEY_CHATGPT_META: &str = "aiChatGptMeta";
pub const KEY_CHATGPT_HOST_ID: &str = "aiChatGptHostId";
pub const KEY_CHATGPT_CLIENT_ID: &str = "aiChatGptClientId";
/// Where "Get a key" opens OpenCode's sign-in and key page.
pub const OPENCODE_KEY_URL: &str = "https://opencode.ai/auth";
const DAY_MS: i64 = 86_400_000;

/// Endpoints for AI providers. Production values are the public defaults;
/// tests point the same clients at the mock server.
#[derive(Debug, Clone)]
pub struct AiEndpoints {
    pub chatgpt_api: String,
    pub chatgpt_authorize_url: String,
    pub chatgpt_token_url: String,
    pub opencode_go: String,
    pub opencode_zen: String,
}

impl Default for AiEndpoints {
    fn default() -> Self {
        Self {
            chatgpt_api: CHATGPT_BASE_URL.to_owned(),
            chatgpt_authorize_url: CHATGPT_AUTHORIZE_URL.to_owned(),
            chatgpt_token_url: CHATGPT_TOKEN_URL.to_owned(),
            opencode_go: OPENCODE_GO_BASE_URL.to_owned(),
            opencode_zen: OPENCODE_ZEN_BASE_URL.to_owned(),
        }
    }
}

impl AiEndpoints {
    fn oauth(&self) -> OAuthEndpoints {
        OAuthEndpoints {
            authorize_url: self.chatgpt_authorize_url.clone(),
            token_url: self.chatgpt_token_url.clone(),
            resource: CHATGPT_RESOURCE.to_owned(),
            scopes: CHATGPT_SCOPES.to_owned(),
        }
    }
}

#[derive(Debug)]
struct RequestRun {
    token: CancellationToken,
    _scope: Scope,
}

#[derive(Debug)]
struct OAuthRun {
    token: CancellationToken,
    _scope: Arc<Scope>,
}

/// Runtime state for AI requests and the ChatGPT sign-in attempt.
#[derive(Debug, Default)]
pub struct AiRuntime {
    requests: StdMutex<HashMap<String, RequestRun>>,
    oauth: StdMutex<Option<OAuthRun>>,
    last_auth_error: StdMutex<Option<String>>,
}

impl AiRuntime {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

fn lock<T>(mutex: &StdMutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// ChatGPT sign-in details. Tokens themselves live in `Secrets`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ChatGptMeta {
    pub email: Option<String>,
    pub subject: Option<String>,
    pub scopes: Vec<String>,
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub needs_sign_in: bool,
}

/// The ChatGPT provider row in Settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ChatGptStatus {
    pub signed_in: bool,
    pub email: Option<String>,
    pub needs_sign_in: bool,
    pub signing_in: bool,
    pub last_error: Option<String>,
}

/// Which provider keys are stored. Never the keys themselves.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderKeysStatus {
    pub opencode_go: bool,
    pub opencode_zen: bool,
    pub other: bool,
}

/// Everything Settings › AI and the AI buttons need.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiOverview {
    pub settings: AiSettings,
    pub chatgpt: ChatGptStatus,
    pub keys: ProviderKeysStatus,
    pub usage_today: u32,
}

/// Whether a ticket may go to AI, and why not.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TicketAiState {
    pub allowed: bool,
    pub overridden: bool,
    pub matched_word: Option<String>,
    pub matched_location: Option<SensitiveLocation>,
    pub reason: Option<String>,
}

/// A thread summary result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummaryResult {
    pub content: features::SummaryContent,
    pub cached: bool,
    pub generated_at: i64,
    pub sent: String,
}

/// A Tidy up result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TidyUpResult {
    pub text: String,
    pub tone: TidyTone,
    pub cached: bool,
    pub sent: String,
}

/// One similar ticket match.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SimilarMatch {
    pub key: String,
    pub summary: String,
    pub space_key: String,
    pub space_colour: Option<String>,
    pub strength: features::SimilarStrength,
    pub quote: String,
    pub highlights: Vec<String>,
    pub comment_id: Option<String>,
    pub comment_author: Option<String>,
    pub comment_created: Option<i64>,
    pub ticket_url: String,
    pub comment_url: Option<String>,
}

/// Similar tickets plus how much was scanned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SimilarTicketsResult {
    pub matches: Vec<SimilarMatch>,
    pub tickets_scanned: u32,
    pub comments_scanned: u32,
    pub cached: bool,
    pub generated_at: i64,
    pub sent: String,
}

/// One activity line passed to timesheet suggestions.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TimesheetActivity {
    pub label: String,
    pub detail: Option<String>,
    pub seconds: Option<u32>,
}

/// A recent ticket the suggestions may use.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TimesheetTicketRef {
    pub key: String,
    pub summary: String,
}

/// Input for the Timesheet suggestions command.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TimesheetSuggestionsInput {
    /// Local date as `YYYY-MM-DD`.
    pub day: String,
    pub tracked: Vec<TimesheetActivity>,
    pub calendar: Vec<TimesheetActivity>,
    pub github: Vec<TimesheetActivity>,
    pub recent_tickets: Vec<TimesheetTicketRef>,
}

/// One suggested timesheet card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TimesheetSuggestionCard {
    pub ticket_key: String,
    pub ticket_summary: Option<String>,
    pub duration_seconds: u32,
    pub description: String,
}

/// Output of the Timesheet suggestions command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TimesheetSuggestionsResult {
    pub cards: Vec<TimesheetSuggestionCard>,
    pub cached: bool,
    pub generated_at: i64,
    pub sent: String,
}

/// Streaming text from a running AI request.
#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
#[serde(rename_all = "camelCase")]
pub struct AiStream {
    pub request_id: String,
    pub delta: String,
}

// ---- settings, secrets and overview ---------------------------------------

fn secret_kind(provider: ProviderKind) -> Option<SecretKind> {
    match provider {
        ProviderKind::ChatGpt => None,
        ProviderKind::OpenCodeGo => Some(SecretKind::AiKeyGo),
        ProviderKind::OpenCodeZen => Some(SecretKind::AiKeyZen),
        ProviderKind::Other => Some(SecretKind::AiKeyOther),
    }
}

fn secret_value(secrets: &Secrets, kind: SecretKind) -> Option<SecretString> {
    match secrets.get(kind) {
        Ok(Some(value)) if !secrecy::ExposeSecret::expose_secret(&value).is_empty() => Some(value),
        Ok(_) | Err(_) => None,
    }
}

fn set_secret(secrets: &Secrets, kind: SecretKind, value: &SecretString) -> CommandResult<()> {
    secrets.set(kind, value).map_err(CommandError::from)
}

fn delete_secret(secrets: &Secrets, kind: SecretKind) -> CommandResult<()> {
    secrets.delete(kind).map_err(CommandError::from)
}

fn load_settings(store: &Store) -> AiSettings {
    store.get_kv::<AiSettings>(SETTINGS, KEY_AI_SETTINGS).ok().flatten().unwrap_or_default().sanitised()
}

fn save_settings(store: &Store, settings: &AiSettings) -> CommandResult<()> {
    store.set_kv(SETTINGS, KEY_AI_SETTINGS, settings).map_err(|e| CommandError::Storage(e.to_string()))
}

fn load_chatgpt_meta(store: &Store) -> ChatGptMeta {
    store.get_kv::<ChatGptMeta>(SETTINGS, KEY_CHATGPT_META).ok().flatten().unwrap_or_default()
}

fn save_chatgpt_meta(store: &Store, meta: &ChatGptMeta) -> CommandResult<()> {
    store.set_kv(SETTINGS, KEY_CHATGPT_META, meta).map_err(|e| CommandError::Storage(e.to_string()))
}

fn day_string(ms: i64) -> String {
    use time::macros::format_description;
    let format = format_description!("[year]-[month]-[day]");
    time::OffsetDateTime::from_unix_timestamp(ms / 1000)
        .ok()
        .and_then(|t| t.format(&format).ok())
        .unwrap_or_else(|| "1970-01-01".into())
}

fn short_time(ms: i64) -> String {
    use time::macros::format_description;
    let format = format_description!("[year]-[month]-[day] [hour]:[minute] UTC");
    time::OffsetDateTime::from_unix_timestamp(ms / 1000)
        .ok()
        .and_then(|t| t.format(&format).ok())
        .unwrap_or_else(|| "unknown time".into())
}

fn build_overview(state: &AppState) -> CommandResult<AiOverview> {
    let settings = load_settings(&state.store);
    let meta = load_chatgpt_meta(&state.store);
    let has_access = secret_value(&state.secrets, SecretKind::ChatGptAccessToken).is_some();
    let has_refresh = secret_value(&state.secrets, SecretKind::ChatGptRefreshToken).is_some();
    let signing_in = lock(&state.ai.oauth).is_some();
    let last_error = lock(&state.ai.last_auth_error).clone();
    let signed_in = has_access && !meta.needs_sign_in;
    let needs_sign_in = meta.needs_sign_in || (has_refresh && !has_access);
    let usage_today = state
        .store
        .ai_usage_count(&day_string(now_ms()))
        .map_err(|e| CommandError::Storage(e.to_string()))?;
    let keys = ProviderKeysStatus {
        opencode_go: secret_value(&state.secrets, SecretKind::AiKeyGo).is_some(),
        opencode_zen: secret_value(&state.secrets, SecretKind::AiKeyZen).is_some(),
        other: secret_value(&state.secrets, SecretKind::AiKeyOther).is_some(),
    };
    Ok(AiOverview {
        settings,
        chatgpt: ChatGptStatus { signed_in, email: meta.email, needs_sign_in, signing_in, last_error },
        keys,
        usage_today,
    })
}

/// The overview for Settings › AI and the ticket buttons.
#[tauri::command]
pub async fn ai_overview(state: State<'_, AppState>) -> CommandResult<AiOverview> {
    let _ = state.store.prune_ai_cache(now_ms());
    build_overview(state.inner())
}

/// Saves all AI settings and returns the refreshed overview.
#[tauri::command]
pub async fn ai_save_settings(state: State<'_, AppState>, settings: AiSettings) -> CommandResult<AiOverview> {
    let clean = settings.sanitised();
    save_settings(&state.store, &clean)?;
    build_overview(state.inner())
}

/// Stores a provider key in the keychain. Keys are never returned.
#[tauri::command]
pub async fn ai_set_key(
    state: State<'_, AppState>,
    provider: ProviderKind,
    key: String,
) -> CommandResult<AiOverview> {
    let Some(kind) = secret_kind(provider) else {
        return Err(CommandError::Invalid("ChatGPT signs in with your ChatGPT account".into()));
    };
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Err(CommandError::Invalid("Enter a key".into()));
    }
    if matches!(provider, ProviderKind::OpenCodeGo | ProviderKind::OpenCodeZen)
        && !trimmed.starts_with("oc_sk_")
    {
        return Err(CommandError::Invalid("OpenCode keys start with oc_sk_".into()));
    }
    set_secret(&state.secrets, kind, &SecretString::from(trimmed.to_owned()))?;
    build_overview(state.inner())
}

/// Removes a provider key from the keychain.
#[tauri::command]
pub async fn ai_clear_key(state: State<'_, AppState>, provider: ProviderKind) -> CommandResult<AiOverview> {
    if let Some(kind) = secret_kind(provider) {
        delete_secret(&state.secrets, kind)?;
    }
    build_overview(state.inner())
}

fn provider_base_url(state: &AppState, settings: &AiSettings, provider: ProviderKind) -> String {
    match provider {
        ProviderKind::ChatGpt => state.ai_endpoints.chatgpt_api.clone(),
        ProviderKind::OpenCodeGo => state.ai_endpoints.opencode_go.clone(),
        ProviderKind::OpenCodeZen => state.ai_endpoints.opencode_zen.clone(),
        ProviderKind::Other => settings.other.base_url.clone(),
    }
}

/// Lists models for a provider from its `/models` endpoint.
#[tauri::command]
pub async fn ai_models(
    state: State<'_, AppState>,
    provider: ProviderKind,
) -> CommandResult<Vec<ModelOption>> {
    if provider == ProviderKind::ChatGpt {
        return Ok(Vec::new());
    }
    let settings = load_settings(&state.store);
    let key = match provider {
        ProviderKind::OpenCodeGo => Some(
            secret_value(&state.secrets, SecretKind::AiKeyGo)
                .ok_or_else(|| CommandError::Ai("Add your OpenCode Go key first.".into()))?,
        ),
        ProviderKind::OpenCodeZen => Some(
            secret_value(&state.secrets, SecretKind::AiKeyZen)
                .ok_or_else(|| CommandError::Ai("Add your OpenCode Zen key first.".into()))?,
        ),
        ProviderKind::Other => secret_value(&state.secrets, SecretKind::AiKeyOther),
        ProviderKind::ChatGpt => return Ok(Vec::new()),
    };
    if provider == ProviderKind::Other && settings.other.base_url.trim().is_empty() {
        return Err(CommandError::Invalid("Enter the base URL first".into()));
    }
    let base = provider_base_url(state.inner(), &settings, provider);
    let http = AiHttp::new().map_err(ai_command_error)?;
    http.list_models(provider, &base, key.as_ref()).await.map_err(ai_command_error)
}

/// OpenCode Go usage meters.
#[tauri::command]
pub async fn ai_go_usage(state: State<'_, AppState>) -> CommandResult<GoUsage> {
    let key = secret_value(&state.secrets, SecretKind::AiKeyGo)
        .ok_or_else(|| CommandError::Ai("Add your OpenCode Go key first.".into()))?;
    let base = state.ai_endpoints.opencode_go.clone();
    let http = AiHttp::new().map_err(ai_command_error)?;
    http.opencode_go_usage(&base, &key).await.map_err(ai_command_error)
}

/// Sends a tiny fixed prompt to the custom endpoint, with no user data.
#[tauri::command]
pub async fn ai_test_other(state: State<'_, AppState>) -> CommandResult<String> {
    let settings = load_settings(&state.store);
    let provider = build_other_provider(state.inner(), &settings)?;
    let request = ChatRequest {
        model: settings.other.model.clone(),
        messages: vec![
            ChatMessage::system("You are checking a connection. Reply with OK."),
            ChatMessage::user("Reply with OK."),
        ],
        session_id: "quay-connection-test".into(),
    };
    let http = AiHttp::new().map_err(ai_command_error)?;
    let cancel = CancellationToken::new();
    http.stream_chat(provider.as_ref(), &request, &cancel, |_| {}).await.map_err(ai_command_error)
}

// ---- ChatGPT sign-in ------------------------------------------------------

fn oauth_endpoints(state: &AppState) -> OAuthEndpoints {
    state.ai_endpoints.oauth()
}

fn save_chatgpt_tokens(state: &AppState, tokens: &quay_ai::oauth::OAuthTokens) -> CommandResult<()> {
    set_secret(&state.secrets, SecretKind::ChatGptAccessToken, &tokens.access_token)?;
    if let Some(refresh) = &tokens.refresh_token {
        set_secret(&state.secrets, SecretKind::ChatGptRefreshToken, refresh)?;
    }
    if let Some(id_token) = &tokens.id_token {
        set_secret(&state.secrets, SecretKind::ChatGptIdToken, id_token)?;
    }
    state
        .store
        .set_kv(SETTINGS, KEY_CHATGPT_CLIENT_ID, &tokens.client_id)
        .map_err(|e| CommandError::Storage(e.to_string()))?;
    let expires_at =
        now_ms().saturating_add(i64::try_from(tokens.expires_in).unwrap_or(3600).saturating_mul(1000));
    let meta = ChatGptMeta {
        email: tokens.email.clone(),
        subject: tokens.subject.clone(),
        scopes: tokens.scopes.clone(),
        expires_at: Some(expires_at),
        needs_sign_in: false,
    };
    save_chatgpt_meta(&state.store, &meta)
}

fn mark_chatgpt_sign_in_required(state: &AppState) {
    let mut meta = load_chatgpt_meta(&state.store);
    meta.needs_sign_in = true;
    let _ = save_chatgpt_meta(&state.store, &meta);
    let _ = state.secrets.delete(SecretKind::ChatGptAccessToken);
}

/// Starts "Continue with ChatGPT": opens the system browser and listens on a
/// random 127.0.0.1 port for the callback. The listener task is owned by the
/// supervisor and closes after one callback or five minutes.
#[tauri::command]
pub async fn ai_chatgpt_start(app: AppHandle, state: State<'_, AppState>) -> CommandResult<()> {
    {
        let mut oauth = lock(&state.ai.oauth);
        if let Some(old) = oauth.take() {
            old.token.cancel();
        }
    }
    *lock(&state.ai.last_auth_error) = None;

    let host_id: String = match state.store.get_kv(SETTINGS, KEY_CHATGPT_HOST_ID) {
        Ok(Some(id)) => id,
        _ => {
            let id = quay_ai::oauth::new_host_id();
            let _ = state.store.set_kv(SETTINGS, KEY_CHATGPT_HOST_ID, &id);
            id
        }
    };
    let issued: Option<String> = state.store.get_kv(SETTINGS, KEY_CHATGPT_CLIENT_ID).ok().flatten();
    let meta = load_chatgpt_meta(&state.store);
    let id_token = secret_value(&state.secrets, SecretKind::ChatGptIdToken)
        .map(|s| secrecy::ExposeSecret::expose_secret(&s).to_owned());
    let mut pending = begin_authorization(
        oauth_endpoints(state.inner()),
        &host_id,
        issued.as_deref(),
        id_token.as_deref(),
        meta.email.as_deref(),
    )
    .await
    .map_err(ai_command_error)?;
    let auth_url = pending.auth_url.clone();

    app.opener()
        .open_url(auth_url, None::<&str>)
        .map_err(|e| CommandError::Invalid(format!("Could not open the browser: {e}")))?;

    let scope = Arc::new(state.supervisor.scope("ai-oauth"));
    let token = scope.token();
    let task_token = token.clone();
    let app_clone = app.clone();
    scope.spawn("chatgpt-oauth", async move {
        let result = tokio::select! {
            biased;
            () = task_token.cancelled() => Err(None),
            res = pending.wait_for_callback(CALLBACK_TIMEOUT) => match res {
                Ok(callback) => finish_oauth(&app_clone, &pending, callback).await,
                Err(AiError::OAuthDenied) => Err(Some(AiError::OAuthDenied.plain())),
                Err(e) => Err(Some(e.plain())),
            },
        };
        let app_state = app_clone.state::<AppState>();
        if let Err(Some(message)) = result {
            *lock(&app_state.ai.last_auth_error) = Some(message);
        }
        let _ = lock(&app_state.ai.oauth).take();
    });
    *lock(&state.ai.oauth) = Some(OAuthRun { token, _scope: scope });
    Ok(())
}

async fn finish_oauth(
    app: &AppHandle,
    pending: &quay_ai::oauth::PendingAuthorization,
    callback: quay_ai::oauth::OAuthCallback,
) -> Result<(), Option<String>> {
    let app_state = app.state::<AppState>();
    let http = AiHttp::new().map_err(|e| Some(e.plain()))?;
    let issued_now: Option<String> = app_state.store.get_kv(SETTINGS, KEY_CHATGPT_CLIENT_ID).ok().flatten();
    let tokens = exchange_code(http.client(), pending, &callback, issued_now.as_deref())
        .await
        .map_err(|e| Some(e.plain()))?;
    save_chatgpt_tokens(&app_state, &tokens).map_err(|e| Some(e.to_string()))?;
    Ok(())
}

/// Cancels a pending ChatGPT sign-in and closes its listener.
#[tauri::command]
pub async fn ai_chatgpt_cancel(state: State<'_, AppState>) -> CommandResult<()> {
    if let Some(run) = lock(&state.ai.oauth).take() {
        run.token.cancel();
    }
    *lock(&state.ai.last_auth_error) = None;
    Ok(())
}

/// Signs out of ChatGPT, forgetting tokens, the issued client id and the
/// account hint. The per-host id is kept.
#[tauri::command]
pub async fn ai_chatgpt_sign_out(state: State<'_, AppState>) -> CommandResult<AiOverview> {
    if let Some(run) = lock(&state.ai.oauth).take() {
        run.token.cancel();
    }
    *lock(&state.ai.last_auth_error) = None;
    delete_secret(&state.secrets, SecretKind::ChatGptAccessToken)?;
    delete_secret(&state.secrets, SecretKind::ChatGptRefreshToken)?;
    delete_secret(&state.secrets, SecretKind::ChatGptIdToken)?;
    let _ = state.store.delete_kv(SETTINGS, KEY_CHATGPT_CLIENT_ID);
    let _ = state.store.delete_kv(SETTINGS, KEY_CHATGPT_META);
    build_overview(state.inner())
}

// ---- ticket access and privacy -------------------------------------------

fn adf_plain_text(adf: Option<&str>) -> String {
    let Some(raw) = adf else { return String::new() };
    match serde_json::from_str::<serde_json::Value>(raw) {
        Ok(value) => to_text(&value),
        Err(_) => String::new(),
    }
}

fn privacy_context(store: &Store) -> PrivacyContext {
    let spaces: Vec<String> = store
        .list_spaces()
        .unwrap_or_default()
        .into_iter()
        .map(|space| space.name)
        .filter(|name| !name.trim().is_empty())
        .collect();
    let people: Vec<String> = store
        .list_users()
        .unwrap_or_default()
        .into_iter()
        .filter(|user| !matches!(user.kind, AccountKind::App))
        .map(|user| user.display_name)
        .filter(|name| !name.trim().is_empty())
        .collect();
    PrivacyContext::new(spaces, people)
}

fn location_sentence(location: SensitiveLocation) -> &'static str {
    match location {
        SensitiveLocation::Title => "The title",
        SensitiveLocation::Description => "The description",
        SensitiveLocation::Comment => "A comment",
    }
}

fn ticket_state_for(store: &Store, settings: &AiSettings, key: &str) -> CommandResult<TicketAiState> {
    let normalised = key.trim().to_ascii_uppercase();
    let issue = store
        .get_issue(&normalised)
        .map_err(|e| CommandError::Storage(e.to_string()))?
        .ok_or_else(|| CommandError::Invalid("Open the ticket first".into()))?;
    let comments = store
        .list_comments(&issue.id, Order::OldestFirst)
        .map_err(|e| CommandError::Storage(e.to_string()))?;
    let texts: Vec<String> = comments.iter().map(|comment| comment.body_text.clone()).collect();
    let description = adf_plain_text(issue.description_adf.as_deref());
    let matched = find_sensitive(&issue.summary, &description, &texts, &settings.sensitive_words);
    let overridden =
        store.get_ai_override(&issue.key).map_err(|e| CommandError::Storage(e.to_string()))?.is_some();
    let blocked = matched.is_some() && !overridden;
    let reason = if blocked {
        matched
            .as_ref()
            .map(|m| format!("AI is off. {} mentions “{}”.", location_sentence(m.location), m.word))
    } else {
        None
    };
    Ok(TicketAiState {
        allowed: !blocked,
        overridden,
        matched_word: matched.as_ref().map(|m| m.word.clone()),
        matched_location: matched.as_ref().map(|m| m.location),
        reason,
    })
}

/// Whether AI is allowed on this ticket, and the reason if not.
#[tauri::command]
pub async fn ai_ticket_state(state: State<'_, AppState>, ticket_key: String) -> CommandResult<TicketAiState> {
    let settings = load_settings(&state.store);
    ticket_state_for(&state.store, &settings, &ticket_key)
}

/// Turns AI on for one matching ticket, or reverses that override.
#[tauri::command]
pub async fn ai_set_ticket_override(
    state: State<'_, AppState>,
    ticket_key: String,
    enabled: bool,
) -> CommandResult<TicketAiState> {
    let normalised = ticket_key.trim().to_ascii_uppercase();
    if enabled {
        let settings = load_settings(&state.store);
        let issue = state
            .store
            .get_issue(&normalised)
            .map_err(|e| CommandError::Storage(e.to_string()))?
            .ok_or_else(|| CommandError::Invalid("Open the ticket first".into()))?;
        let comments = state
            .store
            .list_comments(&issue.id, Order::OldestFirst)
            .map_err(|e| CommandError::Storage(e.to_string()))?;
        let texts: Vec<String> = comments.iter().map(|c| c.body_text.clone()).collect();
        let description = adf_plain_text(issue.description_adf.as_deref());
        let matched = find_sensitive(&issue.summary, &description, &texts, &settings.sensitive_words);
        let word = matched.map(|m| m.word).unwrap_or_else(|| "manual override".into());
        state
            .store
            .set_ai_override(&issue.key, &word, now_ms())
            .map_err(|e| CommandError::Storage(e.to_string()))?;
    } else {
        state.store.clear_ai_override(&normalised).map_err(|e| CommandError::Storage(e.to_string()))?;
    }
    let settings = load_settings(&state.store);
    ticket_state_for(&state.store, &settings, &normalised)
}

struct TicketData {
    issue: Issue,
    comments: Vec<Comment>,
    space: Option<Space>,
    site: String,
    account_id: String,
}

async fn load_ticket(state: &AppState, key: &str) -> CommandResult<TicketData> {
    let normalised = key.trim().to_ascii_uppercase();
    let issue = state
        .store
        .get_issue(&normalised)
        .map_err(|e| CommandError::Storage(e.to_string()))?
        .ok_or_else(|| CommandError::Invalid("Open the ticket first".into()))?;
    let comments = state
        .store
        .list_comments(&issue.id, Order::OldestFirst)
        .map_err(|e| CommandError::Storage(e.to_string()))?;
    let space = state
        .store
        .list_spaces()
        .unwrap_or_default()
        .into_iter()
        .find(|space| space.key.eq_ignore_ascii_case(&issue.space_key));
    let connection = state.connection().await?;
    let (site, account_id) = match connection {
        Some(c) => (c.site, c.account_id),
        None => (String::new(), String::new()),
    };
    Ok(TicketData { issue, comments, space, site, account_id })
}

async fn ensure_ticket_allowed(state: &AppState, settings: &AiSettings, key: &str) -> CommandResult<()> {
    let access = ticket_state_for(&state.store, settings, key)?;
    if access.allowed {
        Ok(())
    } else {
        Err(CommandError::Ai(access.reason.unwrap_or_else(|| "AI is off for this ticket.".into())))
    }
}

// ---- providers, refresh and streaming ------------------------------------

fn ai_command_error(e: AiError) -> CommandError {
    CommandError::Ai(e.plain())
}

fn storage_error(e: quay_store::StoreError) -> CommandError {
    CommandError::Storage(e.to_string())
}

fn build_provider(
    state: &AppState,
    settings: &AiSettings,
    provider_kind: ProviderKind,
) -> Result<(Box<dyn Provider>, String), CommandError> {
    let model = settings.active_model().trim().to_owned();
    if model.is_empty() {
        return Err(CommandError::Ai("Choose a model in Settings › AI.".into()));
    }
    let provider: Box<dyn Provider> = match provider_kind {
        ProviderKind::ChatGpt => {
            let Some(token) = secret_value(&state.secrets, SecretKind::ChatGptAccessToken) else {
                return Err(CommandError::Ai("Sign in with ChatGPT in Settings › AI.".into()));
            };
            let base = state.ai_endpoints.chatgpt_api.clone();
            let p = ChatGptProvider::new(&base, token).map_err(ai_command_error)?;
            let _ = &model;
            Box::new(p)
        }
        ProviderKind::OpenCodeGo | ProviderKind::OpenCodeZen => {
            let (kind, base) = if provider_kind == ProviderKind::OpenCodeGo {
                (SecretKind::AiKeyGo, state.ai_endpoints.opencode_go.clone())
            } else {
                (SecretKind::AiKeyZen, state.ai_endpoints.opencode_zen.clone())
            };
            let name = if provider_kind == ProviderKind::OpenCodeGo { "OpenCode Go" } else { "OpenCode Zen" };
            let Some(key) = secret_value(&state.secrets, kind) else {
                return Err(CommandError::Ai(format!("Add your {name} key in Settings › AI.")));
            };
            let p =
                OpenAiCompatibleProvider::new(provider_kind, &base, Some(key)).map_err(ai_command_error)?;
            Box::new(p)
        }
        ProviderKind::Other => build_other_provider(state, settings)?,
    };
    let model = if provider_kind == ProviderKind::ChatGpt { CHATGPT_MODEL.to_owned() } else { model };
    Ok((provider, model))
}

fn build_other_provider(state: &AppState, settings: &AiSettings) -> Result<Box<dyn Provider>, CommandError> {
    let base = settings.other.base_url.trim();
    if base.is_empty() {
        return Err(CommandError::Ai("Enter the AI provider's base URL in Settings › AI.".into()));
    }
    if settings.other.model.trim().is_empty() {
        return Err(CommandError::Ai("Enter a model in Settings › AI.".into()));
    }
    let key = secret_value(&state.secrets, SecretKind::AiKeyOther);
    let p = OpenAiCompatibleProvider::new(ProviderKind::Other, base, key).map_err(ai_command_error)?;
    Ok(Box::new(p))
}

async fn refresh_chatgpt(state: &AppState) -> Result<(), AiError> {
    let client_id: Option<String> = state.store.get_kv(SETTINGS, KEY_CHATGPT_CLIENT_ID).ok().flatten();
    let Some(client_id) = client_id else {
        mark_chatgpt_sign_in_required(state);
        return Err(AiError::SignInRequired);
    };
    let Some(refresh) = secret_value(&state.secrets, SecretKind::ChatGptRefreshToken) else {
        mark_chatgpt_sign_in_required(state);
        return Err(AiError::SignInRequired);
    };
    let http = AiHttp::new()?;
    let endpoints = oauth_endpoints(state);
    match refresh_tokens(http.client(), &endpoints, &client_id, &refresh).await {
        Ok(tokens) => {
            save_chatgpt_tokens(state, &tokens).map_err(|e| AiError::OAuth(e.to_string()))?;
            Ok(())
        }
        Err(e) => {
            if e.is_sign_in_problem() {
                mark_chatgpt_sign_in_required(state);
                Err(AiError::SignInRequired)
            } else {
                Err(e)
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn generate_text(
    state: &AppState,
    settings: &AiSettings,
    provider_kind: ProviderKind,
    raw_messages: Vec<ChatMessage>,
    session_id: &str,
    restore: &(dyn Fn(&str) -> String + Send + Sync),
    cancel: &CancellationToken,
    on_delta: &mut (dyn FnMut(&str) + Send),
) -> Result<String, AiError> {
    let (provider, model) =
        build_provider(state, settings, provider_kind).map_err(|e| AiError::InvalidInput(e.to_string()))?;
    let request = ChatRequest { model, messages: raw_messages, session_id: session_id.to_owned() };
    let http = AiHttp::new()?;
    let mut emit = |delta: &str| on_delta(&restore(delta));
    match http.stream_chat(provider.as_ref(), &request, cancel, &mut emit).await {
        Ok(text) => Ok(text),
        Err(AiError::Unauthorized) if provider_kind == ProviderKind::ChatGpt => {
            refresh_chatgpt(state).await?;
            let (provider2, model2) = build_provider(state, settings, provider_kind)
                .map_err(|e| AiError::InvalidInput(e.to_string()))?;
            let request =
                ChatRequest { model: model2, messages: request.messages, session_id: session_id.to_owned() };
            let mut emit = |delta: &str| on_delta(&restore(delta));
            match http.stream_chat(provider2.as_ref(), &request, cancel, &mut emit).await {
                Ok(text) => Ok(text),
                Err(AiError::Unauthorized) => {
                    mark_chatgpt_sign_in_required(state);
                    Err(AiError::SignInRequired)
                }
                Err(e) => Err(e),
            }
        }
        Err(e) => {
            if provider_kind == ProviderKind::ChatGpt && e.is_sign_in_problem() {
                mark_chatgpt_sign_in_required(state);
            }
            Err(e)
        }
    }
}

// ---- auto-mode gate -------------------------------------------------------

#[derive(Debug, Clone, Copy)]
enum AutoFeature {
    Summary,
    Similar,
    Timesheet,
}

fn feature_label(feature: AutoFeature) -> &'static str {
    match feature {
        AutoFeature::Summary => "summaries",
        AutoFeature::Similar => "similar tickets",
        AutoFeature::Timesheet => "timesheet suggestions",
    }
}

fn auto_enabled(settings: &AiSettings, feature: AutoFeature) -> bool {
    match feature {
        AutoFeature::Summary => settings.auto_summaries,
        AutoFeature::Similar => settings.auto_similar,
        AutoFeature::Timesheet => settings.auto_timesheet,
    }
}

fn gate_auto_mode(settings: &AiSettings, feature: AutoFeature, auto: bool) -> CommandResult<()> {
    if !auto {
        return Ok(());
    }
    if settings.run_mode != RunMode::Automatic {
        return Err(CommandError::Ai("Automatic AI is off in Settings › AI.".into()));
    }
    if !auto_enabled(settings, feature) {
        return Err(CommandError::Ai(format!(
            "Automatic {} is off in Settings › AI.",
            feature_label(feature)
        )));
    }
    Ok(())
}

fn gate_auto_limits(
    state: &AppState,
    settings: &AiSettings,
    auto: bool,
    issue: Option<&Issue>,
    now: i64,
) -> CommandResult<()> {
    if !auto {
        return Ok(());
    }
    if let Some(issue) = issue
        && settings.idle_days > 0
    {
        let cutoff = now.saturating_sub(i64::from(settings.idle_days).saturating_mul(DAY_MS));
        if issue.updated < cutoff {
            return Err(CommandError::Ai("This ticket has been idle too long for automatic AI.".into()));
        }
    }
    let used = state.store.ai_usage_count(&day_string(now)).map_err(storage_error)?;
    if used >= settings.daily_limit {
        return Err(CommandError::Ai("Daily AI limit reached. It resets tomorrow.".into()));
    }
    Ok(())
}

fn count_auto_request(state: &AppState, auto: bool) -> CommandResult<()> {
    if auto {
        let day = day_string(now_ms());
        state.store.ai_usage_increment(&day).map_err(storage_error)?;
    }
    Ok(())
}

// ---- request registration and cancellation --------------------------------

fn begin_request(state: &AppState, request_id: &str) -> CommandResult<CancellationToken> {
    let mut requests = lock(&state.ai.requests);
    if let Some(old) = requests.remove(request_id) {
        old.token.cancel();
    }
    let scope = state.supervisor.scope("ai-request");
    let token = scope.token();
    requests.insert(request_id.to_owned(), RequestRun { token: token.clone(), _scope: scope });
    Ok(token)
}

fn end_request(state: &AppState, request_id: &str) {
    let _ = lock(&state.ai.requests).remove(request_id);
}

/// Cancels a running AI request. The request stops at the next stream chunk.
#[tauri::command]
pub async fn ai_cancel(state: State<'_, AppState>, request_id: String) -> CommandResult<()> {
    if let Some(run) = lock(&state.ai.requests).remove(&request_id) {
        run.token.cancel();
    }
    Ok(())
}

// ---- 1. Thread summary ----------------------------------------------------

fn transcript(ticket: &TicketData) -> String {
    let mut out = format!(
        "Title: {}\nStatus: {}\nSpace: {}\nUpdated: {}\nDescription:\n{}\n",
        ticket.issue.summary,
        ticket.issue.status.name,
        ticket.space.as_ref().map_or("", |space| space.name.as_str()),
        short_time(ticket.issue.updated),
        adf_plain_text(ticket.issue.description_adf.as_deref()),
    );
    let is_request = ticket.space.as_ref().is_some_and(|space| space.service_desk_id.is_some())
        || ticket.issue.request_type.is_some();
    out.push_str("\nMessages:\n");
    for comment in &ticket.comments {
        let kind = if is_request && !comment.public {
            "internal"
        } else if comment.author.kind == AccountKind::Customer {
            "client"
        } else {
            "team"
        };
        out.push_str(&format!(
            "- {} ({}), {}: {}\n",
            comment.author.display_name,
            kind,
            short_time(comment.created),
            comment.body_text
        ));
    }
    out
}

async fn summarise_inner(
    state: &AppState,
    ticket_key: &str,
    auto: bool,
    fresh: bool,
    cancel: &CancellationToken,
    on_delta: &mut (dyn FnMut(&str) + Send),
) -> CommandResult<ThreadSummaryResult> {
    let settings = load_settings(&state.store);
    ensure_ticket_allowed(state, &settings, ticket_key).await?;
    let ticket = load_ticket(state, ticket_key).await?;
    let now = now_ms();
    let context = privacy_context(&state.store);
    let raw_prompt = features::summary_user_prompt(&transcript(&ticket));
    let redacted = redact(&raw_prompt, &context, &settings.privacy);
    let model = settings.active_model().to_owned();
    let provider = settings.provider;
    gate_auto_mode(&settings, AutoFeature::Summary, auto)?;
    let cache_key = cache::cache_key(Feature::Summary, provider, &model, PROMPT_VERSION, &redacted.text);
    let comment_count = u32::try_from(ticket.comments.len()).unwrap_or(u32::MAX);
    // Redo asks for a new summary, which then replaces the cached one.
    if !fresh
        && let Some(hit) = state
            .store
            .get_ai_cache(&cache_key, Some(ticket.issue.updated), Some(comment_count), now)
            .map_err(storage_error)?
        && let Ok(mut result) = serde_json::from_str::<ThreadSummaryResult>(&hit.payload)
    {
        result.cached = true;
        return Ok(result);
    }
    gate_auto_limits(state, &settings, auto, Some(&ticket.issue), now)?;
    count_auto_request(state, auto)?;
    let restore = |text: &str| redacted.map.restore(text);
    let session = format!("quay-{}", ticket.issue.key);
    let text = generate_text(
        state,
        &settings,
        provider,
        features::summary_messages(&redacted.text),
        &session,
        &restore,
        cancel,
        on_delta,
    )
    .await
    .map_err(ai_command_error)?;
    let mut content = parse_summary(&text).map_err(ai_command_error)?;
    for item in &mut content.happened {
        *item = restore(item);
    }
    for action in &mut content.actions {
        action.text = restore(&action.text);
    }
    let result =
        ThreadSummaryResult { content, cached: false, generated_at: now, sent: redacted.text.clone() };
    let payload = serde_json::to_string(&result).map_err(|e| CommandError::Storage(e.to_string()))?;
    state
        .store
        .put_ai_cache(
            quay_store::AiCacheMeta {
                cache_key: &cache_key,
                feature: Feature::Summary.key(),
                provider: provider_name(provider),
                model: &model,
                issue_key: Some(&ticket.issue.key),
                issue_updated: Some(ticket.issue.updated),
                comment_count: Some(comment_count),
                created_at: now,
                expires_at: cache::expires_at(now, settings.privacy.ttl_days),
            },
            &payload,
        )
        .map_err(storage_error)?;
    Ok(result)
}

fn provider_name(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::ChatGpt => "chatgpt",
        ProviderKind::OpenCodeGo => "opencode-go",
        ProviderKind::OpenCodeZen => "opencode-zen",
        ProviderKind::Other => "other",
    }
}

/// Summarises a ticket thread. Sensitive tickets are refused unless overridden.
#[tauri::command]
pub async fn ai_summarize(
    app: AppHandle,
    state: State<'_, AppState>,
    ticket_key: String,
    request_id: String,
    auto: bool,
    fresh: bool,
) -> CommandResult<ThreadSummaryResult> {
    let token = begin_request(state.inner(), &request_id)?;
    let emit_id = request_id.clone();
    let app_clone = app.clone();
    let mut on_delta = move |delta: &str| {
        let _ = AiStream { request_id: emit_id.clone(), delta: delta.to_owned() }.emit(&app_clone);
    };
    let result = summarise_inner(state.inner(), &ticket_key, auto, fresh, &token, &mut on_delta).await;
    end_request(state.inner(), &request_id);
    result
}

// ---- 2. Tidy up -----------------------------------------------------------

async fn style_examples(
    state: &AppState,
    settings: &AiSettings,
    ticket: &TicketData,
    jira: Option<&JiraClient>,
) -> CommandResult<Vec<String>> {
    let me = ticket.account_id.trim();
    if me.is_empty() {
        return Ok(Vec::new());
    }
    let mut out: Vec<String> = Vec::new();
    let cached = state.store.public_comments_by_author(me, 300).map_err(storage_error)?;
    for raw in cached {
        let cleaned = strip_quoted(&raw);
        if cleaned.chars().count() >= 60 && !out.contains(&cleaned) {
            out.push(cleaned);
            if out.len() >= 3 {
                return Ok(out);
            }
        }
    }
    // Fewer than 3 in the cache: read recent assigned/watched tickets from Jira.
    let Some(client) = jira else {
        return Ok(out);
    };
    let issues = match fetch_style_issues(client).await {
        Ok(issues) => issues,
        Err(_) => return Ok(out),
    };
    for issue in issues {
        if out.len() >= 3 {
            break;
        }
        let Ok(comments) = client.comments(&issue.id).await else { continue };
        // Sensitive tickets are left out of style examples too.
        let texts: Vec<String> = comments.iter().map(|comment| comment.body_text.clone()).collect();
        let description = adf_plain_text(issue.description_adf.as_deref());
        let sensitive = find_sensitive(&issue.summary, &description, &texts, &settings.sensitive_words);
        let overridden = state.store.get_ai_override(&issue.key).ok().flatten().is_some();
        if sensitive.is_some() && !overridden {
            continue;
        }
        for comment in comments {
            if comment.author.account_id != me || !comment.public {
                continue;
            }
            let cleaned = strip_quoted(&comment.body_text);
            if cleaned.chars().count() >= 60 && !out.contains(&cleaned) {
                out.push(cleaned);
                if out.len() >= 3 {
                    break;
                }
            }
        }
    }
    Ok(out)
}

async fn fetch_style_issues(client: &JiraClient) -> Result<Vec<Issue>, JiraError> {
    let full = "assignee = currentUser() OR watcher = currentUser() ORDER BY updated DESC";
    match client.search_all(full, 12).await {
        Ok(issues) => Ok(issues),
        Err(JiraError::Http { status: 400 | 422, .. }) => {
            client.search_all("assignee = currentUser() ORDER BY updated DESC", 12).await
        }
        Err(e) => Err(e),
    }
}

async fn tidy_inner(
    state: &AppState,
    ticket_key: &str,
    draft: &str,
    tone: TidyTone,
    cancel: &CancellationToken,
    on_delta: &mut (dyn FnMut(&str) + Send),
    jira_override: Option<&JiraClient>,
) -> CommandResult<TidyUpResult> {
    let settings = load_settings(&state.store);
    if draft.trim().is_empty() {
        return Err(CommandError::Invalid("Write a draft first".into()));
    }
    if tone == TidyTone::LikeMe && !settings.like_me {
        return Err(CommandError::Ai("The “Like me” tone is off in Settings › AI.".into()));
    }
    ensure_ticket_allowed(state, &settings, ticket_key).await?;
    let ticket = load_ticket(state, ticket_key).await?;
    let now = now_ms();
    let context = privacy_context(&state.store);
    let last_message = ticket
        .comments
        .iter()
        .rev()
        .find(|comment| comment.public && comment.author.kind == AccountKind::Customer)
        .map(|comment| comment.body_text.clone())
        .unwrap_or_default();
    let examples = if tone == TidyTone::LikeMe {
        let fetched_client;
        let jira = match jira_override {
            Some(client) => Some(client),
            None => {
                fetched_client = state.live_session().await.ok().map(|(_, client)| client);
                fetched_client.as_ref()
            }
        };
        let found = style_examples(state, &settings, &ticket, jira).await?;
        if found.len() < 3 {
            return Err(CommandError::Ai("Not enough of your replies to learn your style yet.".into()));
        }
        found
    } else {
        Vec::new()
    };
    let raw_prompt = tidy_user_prompt(tone, draft, &last_message, &examples);
    let redacted = redact(&raw_prompt, &context, &settings.privacy);
    let model = settings.active_model().to_owned();
    let provider = settings.provider;
    let cache_key = cache::cache_key(Feature::Tidy, provider, &model, PROMPT_VERSION, &redacted.text);
    let comment_count = u32::try_from(ticket.comments.len()).unwrap_or(u32::MAX);
    if let Some(hit) = state
        .store
        .get_ai_cache(&cache_key, Some(ticket.issue.updated), Some(comment_count), now)
        .map_err(storage_error)?
        && let Ok(mut result) = serde_json::from_str::<TidyUpResult>(&hit.payload)
    {
        result.cached = true;
        return Ok(result);
    }
    let restore = |text: &str| redacted.map.restore(text);
    let session = format!("quay-{}", ticket.issue.key);
    let text = generate_text(
        state,
        &settings,
        provider,
        tidy_messages(&redacted.text),
        &session,
        &restore,
        cancel,
        on_delta,
    )
    .await
    .map_err(ai_command_error)?;
    let cleaned = restore(&clean_tidy_reply(&text));
    let result = TidyUpResult { text: cleaned, tone, cached: false, sent: redacted.text.clone() };
    let payload = serde_json::to_string(&result).map_err(|e| CommandError::Storage(e.to_string()))?;
    state
        .store
        .put_ai_cache(
            quay_store::AiCacheMeta {
                cache_key: &cache_key,
                feature: Feature::Tidy.key(),
                provider: provider_name(provider),
                model: &model,
                issue_key: Some(&ticket.issue.key),
                issue_updated: Some(ticket.issue.updated),
                comment_count: Some(comment_count),
                created_at: now,
                expires_at: cache::expires_at(now, settings.privacy.ttl_days),
            },
            &payload,
        )
        .map_err(storage_error)?;
    Ok(result)
}

/// Rewrites a draft reply in the chosen tone. Always manual.
#[tauri::command]
pub async fn ai_tidy(
    app: AppHandle,
    state: State<'_, AppState>,
    ticket_key: String,
    draft: String,
    tone: TidyTone,
    request_id: String,
) -> CommandResult<TidyUpResult> {
    let token = begin_request(state.inner(), &request_id)?;
    let emit_id = request_id.clone();
    let app_clone = app.clone();
    let mut on_delta = move |delta: &str| {
        let _ = AiStream { request_id: emit_id.clone(), delta: delta.to_owned() }.emit(&app_clone);
    };
    let result = tidy_inner(state.inner(), &ticket_key, &draft, tone, &token, &mut on_delta, None).await;
    end_request(state.inner(), &request_id);
    result
}

/// The tones Tidy up offers for this ticket. "Like me" is hidden when the
/// user has no usable public replies.
#[tauri::command]
pub async fn ai_tidy_tones(state: State<'_, AppState>, ticket_key: String) -> CommandResult<Vec<TidyTone>> {
    let settings = load_settings(&state.store);
    let mut tones = vec![TidyTone::Friendly, TidyTone::Formal, TidyTone::Brief];
    if settings.like_me {
        let ticket = load_ticket(state.inner(), &ticket_key).await?;
        let jira = state.live_session().await.ok().map(|(_, client)| client);
        let examples = style_examples(state.inner(), &settings, &ticket, jira.as_ref()).await?;
        if examples.len() >= 3 {
            tones.insert(0, TidyTone::LikeMe);
        }
    }
    Ok(tones)
}

// ---- 3. Similar tickets ---------------------------------------------------

/// Safely builds JQL for similar-ticket search: every term goes through
/// `search_words` and `jql_quote`, and the clause is wrapped in parentheses.
pub fn similar_jql(space_key: Option<&str>, terms: &[String]) -> CommandResult<String> {
    let cleaned_terms: Vec<String> =
        terms.iter().map(|term| crate::space::search_words(term)).filter(|term| !term.is_empty()).collect();
    if cleaned_terms.is_empty() {
        return Err(CommandError::Invalid("No search terms were found".into()));
    }
    let mut clauses = Vec::new();
    if let Some(space) = space_key {
        clauses.push(format!("project = {}", crate::space::jql_quote(&space.trim().to_ascii_uppercase())));
    }
    let text_clauses: Vec<String> =
        cleaned_terms.iter().map(|term| format!("text ~ {}", crate::space::jql_quote(term))).collect();
    if text_clauses.len() == 1 {
        clauses.push(text_clauses[0].clone());
    } else {
        clauses.push(format!("({})", text_clauses.join(" OR ")));
    }
    Ok(format!("{} ORDER BY updated DESC", clauses.join(" AND ")))
}

#[derive(Debug, Clone)]
struct CandidateComment {
    id: String,
    author: String,
    created: i64,
    text: String,
}

#[derive(Debug, Clone)]
struct Candidate {
    key: String,
    summary: String,
    space_key: String,
    space_colour: Option<String>,
    comments: Vec<CandidateComment>,
}

fn ticket_for_prompt(issue: &Issue, comments: &[Comment]) -> String {
    let mut out = format!(
        "Title: {}\nStatus: {}\nDescription:\n{}\n",
        issue.summary,
        issue.status.name,
        adf_plain_text(issue.description_adf.as_deref())
    );
    for comment in comments.iter().rev().take(12).rev() {
        out.push_str(&format!(
            "- {} ({}): {}\n",
            comment.author.display_name,
            short_time(comment.created),
            comment.body_text
        ));
    }
    out
}

async fn similar_inner(
    state: &AppState,
    ticket_key: &str,
    extra_context: &str,
    auto: bool,
    cancel: &CancellationToken,
    on_delta: &mut (dyn FnMut(&str) + Send),
    jira_override: Option<&JiraClient>,
) -> CommandResult<SimilarTicketsResult> {
    let settings = load_settings(&state.store);
    ensure_ticket_allowed(state, &settings, ticket_key).await?;
    let ticket = load_ticket(state, ticket_key).await?;
    let now = now_ms();
    let context = privacy_context(&state.store);
    let scope = settings.similar_scope;
    let scope_label = match scope {
        SimilarScope::SameSpace => "Same Space",
        SimilarScope::AllSpaces => "All Spaces",
    };
    let ticket_prompt = format!(
        "Search in: {scope_label}\nTicket key: {}\n{}",
        ticket.issue.key,
        ticket_for_prompt(&ticket.issue, &ticket.comments),
    );
    let raw_terms = features::similar_terms_user_prompt(&ticket_prompt, extra_context);
    let red_terms = redact(&raw_terms, &context, &settings.privacy);
    let model = settings.active_model().to_owned();
    let provider = settings.provider;
    gate_auto_mode(&settings, AutoFeature::Similar, auto)?;
    let cache_key = cache::cache_key(Feature::Similar, provider, &model, PROMPT_VERSION, &red_terms.text);
    let comment_count = u32::try_from(ticket.comments.len()).unwrap_or(u32::MAX);
    if let Some(hit) = state
        .store
        .get_ai_cache(&cache_key, Some(ticket.issue.updated), Some(comment_count), now)
        .map_err(storage_error)?
        && let Ok(mut result) = serde_json::from_str::<SimilarTicketsResult>(&hit.payload)
    {
        result.cached = true;
        return Ok(result);
    }
    gate_auto_limits(state, &settings, auto, Some(&ticket.issue), now)?;
    count_auto_request(state, auto)?;
    let restore_terms = |text: &str| red_terms.map.restore(text);
    let session = format!("quay-{}", ticket.issue.key);
    let terms_text = generate_text(
        state,
        &settings,
        provider,
        vec![
            ChatMessage::system("You are an AI assistant inside Quay, a support desk app. Follow the user's instructions exactly."),
            ChatMessage::user(red_terms.text.clone()),
        ],
        &session,
        &restore_terms,
        cancel,
        &mut |_| {},
    )
    .await
    .map_err(ai_command_error)?;
    if cancel.is_cancelled() {
        return Err(CommandError::Ai(AiError::Cancelled.plain()));
    }
    let terms = parse_search_terms(&terms_text).map_err(ai_command_error)?;

    let jira = match jira_override {
        Some(client) => client.clone(),
        None => state.live_session().await?.1,
    };
    let scope_space = match scope {
        SimilarScope::SameSpace => Some(ticket.issue.space_key.as_str()),
        SimilarScope::AllSpaces => None,
    };
    let jql = similar_jql(scope_space, &terms)?;
    let jira_issues = jira.search_all(&jql, 15).await.map_err(jira_error)?;

    let spaces = state.store.list_spaces().unwrap_or_default();
    let colour_for = |space_key: &str| -> Option<String> {
        spaces.iter().find(|space| space.key == space_key).and_then(|space| space.colour.clone())
    };
    let words = &settings.sensitive_words;
    let mut candidates: HashMap<String, Candidate> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut scanned_tickets: HashSet<String> = HashSet::new();
    let mut scanned_comments: u32 = 0;

    // Jira search results. Sensitive tickets are dropped before any model call.
    for issue in jira_issues {
        if issue.key.eq_ignore_ascii_case(&ticket.issue.key) {
            continue;
        }
        scanned_tickets.insert(issue.key.clone());
        let mut comments = state.store.list_comments(&issue.id, Order::OldestFirst).unwrap_or_default();
        if comments.is_empty()
            && let Ok(fetched) = jira.comments(&issue.id).await
        {
            comments = fetched;
        }
        scanned_comments = scanned_comments.saturating_add(u32::try_from(comments.len()).unwrap_or(0));
        let texts: Vec<String> = comments.iter().map(|c| c.body_text.clone()).collect();
        let description = adf_plain_text(issue.description_adf.as_deref());
        let sensitive = find_sensitive(&issue.summary, &description, &texts, words);
        let overridden = state.store.get_ai_override(&issue.key).ok().flatten().is_some();
        if sensitive.is_some() && !overridden {
            continue;
        }
        let comments: Vec<CandidateComment> = comments
            .into_iter()
            .map(|comment| CandidateComment {
                id: comment.id,
                author: comment.author.display_name,
                created: comment.created,
                text: comment.body_text,
            })
            .collect();
        order.push(issue.key.clone());
        candidates.insert(
            issue.key.clone(),
            Candidate {
                key: issue.key.clone(),
                summary: issue.summary,
                space_key: issue.space_key.clone(),
                space_colour: colour_for(&issue.space_key),
                comments,
            },
        );
    }

    // Local FTS over cached comments, with the same exclusion rules.
    for term in &terms {
        let hits = state.store.search_comments(term, 15).unwrap_or_default();
        for hit in hits {
            if hit.issue_key.eq_ignore_ascii_case(&ticket.issue.key) {
                continue;
            }
            if candidates
                .get(&hit.issue_key)
                .is_some_and(|c| c.comments.iter().any(|cc| cc.id == hit.comment_id))
            {
                continue;
            }
            let Some(issue) = state.store.get_issue(&hit.issue_key).ok().flatten() else {
                continue;
            };
            let comments = state.store.list_comments(&issue.id, Order::OldestFirst).unwrap_or_default();
            let body = state.store.comment_by_id(&hit.comment_id).ok().flatten();
            scanned_tickets.insert(issue.key.clone());
            if !candidates.contains_key(&issue.key) {
                scanned_comments =
                    scanned_comments.saturating_add(u32::try_from(comments.len()).unwrap_or(0));
            }
            let texts: Vec<String> = comments.iter().map(|c| c.body_text.clone()).collect();
            let description = adf_plain_text(issue.description_adf.as_deref());
            let sensitive = find_sensitive(&issue.summary, &description, &texts, words);
            let overridden = state.store.get_ai_override(&issue.key).ok().flatten().is_some();
            if sensitive.is_some() && !overridden {
                continue;
            }
            let Some(comment) = body else { continue };
            if candidates.get(&issue.key).is_some_and(|c| c.comments.len() >= 12) {
                continue;
            }
            if !candidates.contains_key(&issue.key) {
                order.push(issue.key.clone());
                candidates.insert(
                    issue.key.clone(),
                    Candidate {
                        key: issue.key.clone(),
                        summary: issue.summary.clone(),
                        space_key: issue.space_key.clone(),
                        space_colour: colour_for(&issue.space_key),
                        comments: Vec::new(),
                    },
                );
            }
            if let Some(candidate) = candidates.get_mut(&issue.key)
                && !candidate.comments.iter().any(|cc| cc.id == comment.id)
            {
                candidate.comments.push(CandidateComment {
                    id: comment.id,
                    author: comment.author.display_name,
                    created: comment.created,
                    text: comment.body_text,
                });
            }
        }
    }

    let prompt_candidates: Vec<PromptCandidate> = order
        .iter()
        .filter_map(|key| candidates.get(key))
        .take(12)
        .map(|candidate| PromptCandidate {
            key: candidate.key.clone(),
            summary: candidate.summary.clone(),
            comments: candidate
                .comments
                .iter()
                .take(8)
                .map(|comment| PromptComment {
                    id: comment.id.clone(),
                    author: comment.author.clone(),
                    when: short_time(comment.created),
                    text: comment.text.clone(),
                })
                .collect(),
        })
        .collect();
    let raw_rank = features::similar_rank_user_prompt(
        &format!("Ticket key: {}\n{}", ticket.issue.key, ticket_for_prompt(&ticket.issue, &ticket.comments)),
        extra_context,
        &prompt_candidates,
    );
    let red_rank = redact(&raw_rank, &context, &settings.privacy);
    let restore_rank = |text: &str| red_rank.map.restore(text);
    let rank_text = generate_text(
        state,
        &settings,
        provider,
        vec![
            ChatMessage::system("You are an AI assistant inside Quay, a support desk app. Follow the user's instructions exactly."),
            ChatMessage::user(red_rank.text.clone()),
        ],
        &session,
        &restore_rank,
        cancel,
        on_delta,
    )
    .await
    .map_err(ai_command_error)?;
    let choices = parse_rank_choices(&rank_text).map_err(ai_command_error)?;
    let mut matches: Vec<SimilarMatch> = Vec::new();
    let mut used: HashSet<String> = HashSet::new();
    for choice in choices {
        if matches.len() >= 5 {
            break;
        }
        if !used.insert(choice.key.clone()) {
            continue;
        }
        let Some(candidate) = candidates.get(&choice.key) else { continue };
        let comment = choice
            .comment_id
            .as_deref()
            .and_then(|id| candidate.comments.iter().find(|comment| comment.id == id))
            .or_else(|| {
                choice.quote.as_deref().and_then(|quote| {
                    let restored = restore_rank(quote);
                    candidate.comments.iter().find(|comment| comment.text.contains(&restored))
                })
            })
            .or_else(|| candidate.comments.first());
        let Some(comment) = comment else { continue };
        let ticket_url = if ticket.site.is_empty() {
            String::new()
        } else {
            format!("{}/browse/{}", ticket.site.trim_end_matches('/'), candidate.key)
        };
        let comment_url = if ticket.site.is_empty() {
            None
        } else {
            Some(format!(
                "{}/browse/{}?focusedCommentId={}",
                ticket.site.trim_end_matches('/'),
                candidate.key,
                comment.id
            ))
        };
        matches.push(SimilarMatch {
            key: candidate.key.clone(),
            summary: candidate.summary.clone(),
            space_key: candidate.space_key.clone(),
            space_colour: candidate.space_colour.clone(),
            strength: choice.strength,
            quote: comment.text.clone(),
            highlights: features::resolve_highlights(&comment.text, &choice.highlights, &terms),
            comment_id: Some(comment.id.clone()),
            comment_author: Some(comment.author.clone()),
            comment_created: Some(comment.created),
            ticket_url,
            comment_url,
        });
    }
    let result = SimilarTicketsResult {
        matches,
        tickets_scanned: u32::try_from(scanned_tickets.len()).unwrap_or(u32::MAX),
        comments_scanned: scanned_comments,
        cached: false,
        generated_at: now,
        sent: format!("{}\n\n{}", red_terms.text, red_rank.text),
    };
    let payload = serde_json::to_string(&result).map_err(|e| CommandError::Storage(e.to_string()))?;
    state
        .store
        .put_ai_cache(
            quay_store::AiCacheMeta {
                cache_key: &cache_key,
                feature: Feature::Similar.key(),
                provider: provider_name(provider),
                model: &model,
                issue_key: Some(&ticket.issue.key),
                issue_updated: Some(ticket.issue.updated),
                comment_count: Some(comment_count),
                created_at: now,
                expires_at: cache::expires_at(now, settings.privacy.ttl_days),
            },
            &payload,
        )
        .map_err(storage_error)?;
    Ok(result)
}

/// Finds similar tickets from Jira text search and local FTS.
#[tauri::command]
pub async fn ai_similar(
    app: AppHandle,
    state: State<'_, AppState>,
    ticket_key: String,
    extra_context: String,
    request_id: String,
    auto: bool,
) -> CommandResult<SimilarTicketsResult> {
    let token = begin_request(state.inner(), &request_id)?;
    let emit_id = request_id.clone();
    let app_clone = app.clone();
    let mut on_delta = move |delta: &str| {
        let _ = AiStream { request_id: emit_id.clone(), delta: delta.to_owned() }.emit(&app_clone);
    };
    let result =
        similar_inner(state.inner(), &ticket_key, &extra_context, auto, &token, &mut on_delta, None).await;
    end_request(state.inner(), &request_id);
    result
}

// ---- 4. Timesheet suggestions --------------------------------------------

fn activity_line(item: &TimesheetActivity, words: &[String]) -> Option<String> {
    let mut line = item.label.trim().to_owned();
    if line.is_empty() {
        return None;
    }
    if let Some(detail) = item.detail.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
        line.push_str(": ");
        line.push_str(detail);
    }
    let lower = line.to_lowercase();
    if words.iter().any(|word| {
        let word = word.trim().to_lowercase();
        !word.is_empty() && lower.contains(&word)
    }) {
        return None;
    }
    if let Some(seconds) = item.seconds.filter(|s| *s > 0) {
        let minutes = seconds / 60;
        line.push_str(&format!(" ({minutes}m)"));
    }
    Some(line)
}

async fn timesheet_inner(
    state: &AppState,
    input: &TimesheetSuggestionsInput,
    auto: bool,
    cancel: &CancellationToken,
    on_delta: &mut (dyn FnMut(&str) + Send),
) -> CommandResult<TimesheetSuggestionsResult> {
    let settings = load_settings(&state.store);
    if !settings.timesheet_enabled {
        return Err(CommandError::Ai("Timesheet suggestions are turned off in Settings › AI.".into()));
    }
    let day = input.day.trim();
    if day.len() != 10 || day.as_bytes().get(4) != Some(&b'-') || day.as_bytes().get(7) != Some(&b'-') {
        return Err(CommandError::Invalid("Day must use the YYYY-MM-DD format".into()));
    }
    let words = &settings.sensitive_words;
    let tracked: Vec<String> = input.tracked.iter().filter_map(|i| activity_line(i, words)).collect();
    let calendar: Vec<String> = input.calendar.iter().filter_map(|i| activity_line(i, words)).collect();
    let github: Vec<String> = input.github.iter().filter_map(|i| activity_line(i, words)).collect();
    let mut allowed_tickets: Vec<TimesheetTicketRef> = Vec::new();
    for ticket in &input.recent_tickets {
        let lower_summary = ticket.summary.to_lowercase();
        if words.iter().any(|w| !w.trim().is_empty() && lower_summary.contains(&w.trim().to_lowercase())) {
            continue;
        }
        if let Ok(Some(issue)) = state.store.get_issue(&ticket.key) {
            let comments = state.store.list_comments(&issue.id, Order::OldestFirst).unwrap_or_default();
            let texts: Vec<String> = comments.iter().map(|c| c.body_text.clone()).collect();
            let description = adf_plain_text(issue.description_adf.as_deref());
            let sensitive = find_sensitive(&issue.summary, &description, &texts, words);
            let overridden = state.store.get_ai_override(&issue.key).ok().flatten().is_some();
            if sensitive.is_some() && !overridden {
                continue;
            }
        }
        allowed_tickets.push(ticket.clone());
    }
    let recent_lines: Vec<String> =
        allowed_tickets.iter().map(|ticket| format!("{}: {}", ticket.key, ticket.summary)).collect();
    let context = privacy_context(&state.store);
    let raw_prompt = timesheet_user_prompt(day, &tracked, &calendar, &github, &recent_lines);
    let redacted = redact(&raw_prompt, &context, &settings.privacy);
    let model = settings.active_model().to_owned();
    let provider = settings.provider;
    gate_auto_mode(&settings, AutoFeature::Timesheet, auto)?;
    let cache_key = cache::cache_key(Feature::Timesheet, provider, &model, PROMPT_VERSION, &redacted.text);
    let now = now_ms();
    if let Some(hit) = state.store.get_ai_cache(&cache_key, None, None, now).map_err(storage_error)?
        && let Ok(mut result) = serde_json::from_str::<TimesheetSuggestionsResult>(&hit.payload)
    {
        result.cached = true;
        return Ok(result);
    }
    gate_auto_limits(state, &settings, auto, None, now)?;
    count_auto_request(state, auto)?;
    let restore = |text: &str| redacted.map.restore(text);
    let session = format!("quay-timesheet-{day}");
    let text = generate_text(
        state,
        &settings,
        provider,
        vec![
            ChatMessage::system("You are an AI assistant inside Quay, a support desk app. Follow the user's instructions exactly. Use British English."),
            ChatMessage::user(redacted.text.clone()),
        ],
        &session,
        &restore,
        cancel,
        on_delta,
    )
    .await
    .map_err(ai_command_error)?;
    let drafts = parse_timesheet_cards(&text).map_err(ai_command_error)?;
    let summaries: HashMap<String, String> = allowed_tickets
        .iter()
        .map(|ticket| (ticket.key.to_ascii_uppercase(), ticket.summary.clone()))
        .collect();
    let cards: Vec<TimesheetSuggestionCard> = drafts
        .into_iter()
        .filter_map(|draft| {
            let summary = summaries.get(&draft.ticket_key)?;
            Some(TimesheetSuggestionCard {
                ticket_key: draft.ticket_key,
                ticket_summary: Some(summary.clone()),
                duration_seconds: draft.duration_seconds,
                description: restore(&draft.description),
            })
        })
        .collect();
    if cards.is_empty() {
        return Err(CommandError::Ai("The AI provider suggested tickets that weren't offered.".into()));
    }
    let result =
        TimesheetSuggestionsResult { cards, cached: false, generated_at: now, sent: redacted.text.clone() };
    let payload = serde_json::to_string(&result).map_err(|e| CommandError::Storage(e.to_string()))?;
    state
        .store
        .put_ai_cache(
            quay_store::AiCacheMeta {
                cache_key: &cache_key,
                feature: Feature::Timesheet.key(),
                provider: provider_name(provider),
                model: &model,
                issue_key: None,
                issue_updated: None,
                comment_count: None,
                created_at: now,
                expires_at: cache::expires_at(now, settings.privacy.ttl_days),
            },
            &payload,
        )
        .map_err(storage_error)?;
    Ok(result)
}

/// Suggests timesheet cards for a day. Nothing is written to Tempo here.
#[tauri::command]
pub async fn ai_timesheet_suggestions(
    app: AppHandle,
    state: State<'_, AppState>,
    input: TimesheetSuggestionsInput,
    request_id: String,
    auto: bool,
) -> CommandResult<TimesheetSuggestionsResult> {
    let token = begin_request(state.inner(), &request_id)?;
    let emit_id = request_id.clone();
    let app_clone = app.clone();
    let mut on_delta = move |delta: &str| {
        let _ = AiStream { request_id: emit_id.clone(), delta: delta.to_owned() }.emit(&app_clone);
    };
    let result = timesheet_inner(state.inner(), &input, auto, &token, &mut on_delta).await;
    end_request(state.inner(), &request_id);
    result
}

// Keep the import list honest when tests use the defaults.
const _: u32 = DAILY_LIMIT_DEFAULT;

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]
    use super::*;
    use quay_core::{AccountKind, UserRef};
    use quay_mock::{AI_KEY, Fixtures, MockServer};
    use quay_store::Store;
    use std::path::PathBuf;

    const NOW: i64 = 1_797_525_667_118;

    fn temp_secrets(name: &str) -> (Secrets, PathBuf) {
        let dir = std::env::temp_dir().join(format!("quay-ai-test-{}-{}", std::process::id(), name));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("dev-secrets.json");
        let mut map = std::collections::BTreeMap::new();
        for key in [
            "ai-api-key",
            "ai-opencode-go-key",
            "ai-opencode-zen-key",
            "ai-other-key",
            "ai-chatgpt-access-token",
            "ai-chatgpt-refresh-token",
            "ai-chatgpt-id-token",
            "jira-api-token",
            "tempo-api-token",
            "github-token",
            "calendar-ical-url",
        ] {
            map.insert(format!("test:{key}"), String::new());
        }
        std::fs::write(&path, serde_json::to_vec(&map).unwrap()).unwrap();
        (Secrets::with_dev_file("test", path), dir)
    }

    struct Harness {
        server: MockServer,
        state: AppState,
        dir: PathBuf,
        jira: JiraClient,
    }

    async fn harness(name: &str) -> Harness {
        let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let (secrets, dir) = temp_secrets(name);
        let supervisor = crate::supervisor::Supervisor::new(tokio::runtime::Handle::current());
        let mut state = AppState::new(store, secrets, supervisor);
        state.ai_endpoints = AiEndpoints {
            chatgpt_api: format!("{}/ai-openai/v1", server.base_url()),
            chatgpt_authorize_url: format!("{}/api/accounts/authorize", server.base_url()),
            chatgpt_token_url: format!("{}/api/accounts/oauth/token", server.base_url()),
            opencode_go: format!("{}/inference/go", server.base_url()),
            opencode_zen: format!("{}/inference", server.base_url()),
        };
        let jira = quay_jira::JiraClient::new(
            &server.base_url(),
            quay_mock::JIRA_EMAIL,
            &SecretString::from(quay_mock::JIRA_TOKEN),
        )
        .unwrap();
        // Cache spaces, issues and comments like the app does during sync.
        let spaces = jira.spaces().await.unwrap();
        state.store.upsert_spaces(&spaces).unwrap();
        let jql = "project in (\"HAL\", \"BRT\") ORDER BY updated DESC";
        let issues = jira.search_all(jql, 100).await.unwrap();
        state.store.upsert_issues(&issues).unwrap();
        for issue in &issues {
            if let Ok(comments) = jira.comments(&issue.id).await {
                state.store.replace_comments(&issue.id, &comments).unwrap();
            }
        }
        // The mock has no Jira session in AppState; seed a connection row.
        state
            .store
            .set_kv(
                SETTINGS,
                "connection",
                &serde_json::json!({
                    "site": server.base_url(),
                    "email": quay_mock::JIRA_EMAIL,
                    "accountId": "me-0001",
                    "displayName": "Alex Morgan",
                    "timeZone": "Europe/London"
                }),
            )
            .unwrap();
        // Set secrets directly to non-empty values where needed by the test.
        Harness { server, state, dir, jira }
    }

    impl Drop for Harness {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn set_key(h: &Harness, kind: SecretKind, value: &str) {
        h.state.secrets.set(kind, &SecretString::from(value.to_owned())).unwrap();
    }

    fn use_opencode_go(h: &Harness, model: &str) {
        let mut settings = load_settings(&h.state.store);
        settings.provider = ProviderKind::OpenCodeGo;
        settings.opencode_go_model = model.to_owned();
        save_settings(&h.state.store, &settings).unwrap();
        set_key(h, SecretKind::AiKeyGo, AI_KEY);
    }

    #[tokio::test]
    async fn summary_redacts_the_exact_payload_and_restores_placeholders() {
        let h = harness("summary").await;
        use_opencode_go(&h, "glm-5.3");
        let issue = h.state.store.get_issue("HAL-1").unwrap().unwrap();
        // Ensure a long, named thread.
        h.state
            .store
            .upsert_comments(&[Comment {
                id: "c-named".into(),
                issue_id: issue.id.clone(),
                author: UserRef {
                    account_id: "cust-0001".into(),
                    display_name: "Mark Ellis".into(),
                    kind: AccountKind::Customer,
                    email: Some("mark.ellis@halden.example".into()),
                    avatar_url: None,
                },
                body_adf: "{}".into(),
                body_text: "Mark Ellis at Halden Logistics here".into(),
                public: true,
                created: NOW,
                updated: NOW,
            }])
            .unwrap();
        h.server
            .state()
            .set_ai_replies(&["What's happened:\n- Mark Ellis reported a scanner issue.\n\nOpen actions:\n- Us: Call Mark Ellis\n- Client: Restart"]);

        let cancel = CancellationToken::new();
        let mut deltas = Vec::new();
        let result =
            summarise_inner(&h.state, "HAL-1", false, false, &cancel, &mut |d| deltas.push(d.to_owned()))
                .await
                .unwrap();
        assert!(!result.cached);
        assert_eq!(result.content.happened[0], "Mark Ellis reported a scanner issue.");
        assert_eq!(result.content.actions[0].text, "Call Mark Ellis");
        assert_eq!(result.content.actions[1].side, "client");
        assert!(!result.content.happened[0].contains("[Person"));

        let req =
            h.server.state().requests().into_iter().find(|r| r.path.ends_with("/chat/completions")).unwrap();
        let body: serde_json::Value = serde_json::from_str(&req.body).unwrap();
        let user_message = body["messages"][1]["content"].as_str().unwrap();
        assert_eq!(user_message, result.sent, "show what was sent must be the exact redacted payload");
        assert!(user_message.contains("[Person 1]") || user_message.contains("[Person"));
        assert!(user_message.contains("Client "));
        assert!(!user_message.contains("Mark Ellis"));
        assert!(!user_message.contains("Halden Logistics"));
        assert!(!req.body.contains("Mark Ellis"));
        assert!(!req.body.contains("Halden Logistics"));
        assert!(!req.body.contains("alex.morgan@quay-agency.example"));
        // Session header and stable per-conversation id.
        assert_eq!(req.headers.get("x-opencode-session").map(String::as_str), Some("quay-HAL-1"));
        // Streaming restored placeholders in deltas.
        assert!(deltas.iter().any(|d| d.contains("Mark Ellis")));

        // Second call hits the cache, makes no request and still shows what was sent.
        h.server.state().clear_requests();
        let cached = summarise_inner(&h.state, "HAL-1", false, false, &cancel, &mut |_| {}).await.unwrap();
        assert!(cached.cached);
        assert_eq!(cached.sent, result.sent);
        assert!(h.server.state().requests().is_empty());
    }

    #[tokio::test]
    async fn sensitive_tickets_are_blocked_everywhere_until_overridden() {
        let h = harness("sensitive").await;
        use_opencode_go(&h, "glm-5.3");
        let mut issue = h.state.store.get_issue("HAL-1").unwrap().unwrap();
        issue.summary = "Password reset for Leeds depot".into();
        h.state.store.upsert_issues(&[issue]).unwrap();
        let settings = load_settings(&h.state.store);

        h.server.state().clear_requests();
        let state = ticket_state_for(&h.state.store, &settings, "HAL-1").unwrap();
        assert!(!state.allowed);
        assert_eq!(state.matched_word.as_deref(), Some("password"));
        assert_eq!(state.reason.as_deref(), Some("AI is off. The title mentions “password”."));

        let cancel = CancellationToken::new();
        let err = summarise_inner(&h.state, "HAL-1", false, false, &cancel, &mut |_| {}).await.unwrap_err();
        match err {
            CommandError::Ai(message) => assert_eq!(message, "AI is off. The title mentions “password”."),
            other => panic!("expected AI error, got {other:?}"),
        }
        let err =
            tidy_inner(&h.state, "HAL-1", "hello", TidyTone::Friendly, &cancel, &mut |_| {}, Some(&h.jira))
                .await
                .unwrap_err();
        assert!(matches!(err, CommandError::Ai(_)));
        assert!(h.server.state().requests().is_empty(), "no AI request for a sensitive ticket");

        // Override is stored and reversible.
        h.state.store.set_ai_override("HAL-1", "password", NOW).unwrap();
        let overridden = ticket_state_for(&h.state.store, &settings, "HAL-1").unwrap();
        assert!(overridden.allowed);
        assert!(overridden.overridden);
        assert!(overridden.reason.is_none());
        assert_eq!(overridden.matched_word.as_deref(), Some("password"));

        h.state.store.clear_ai_override("HAL-1").unwrap();
        assert!(!ticket_state_for(&h.state.store, &settings, "HAL-1").unwrap().allowed);
    }

    #[tokio::test]
    async fn sensitive_tickets_are_excluded_from_similar_search_and_ranking() {
        let h = harness("similar").await;
        use_opencode_go(&h, "glm-5.3");
        // Make HAL-2 sensitive, and give HAL-3 a unique searchable comment.
        let mut sensitive_issue = h.state.store.get_issue("HAL-2").unwrap().unwrap();
        sensitive_issue.summary = "Password reset help".into();
        h.state.store.upsert_issues(&[sensitive_issue]).unwrap();
        let other = h.state.store.get_issue("HAL-3").unwrap().unwrap();
        h.state
            .store
            .replace_comments(
                &other.id,
                &[Comment {
                    id: "c-match".into(),
                    issue_id: other.id.clone(),
                    author: UserRef {
                        account_id: "priya-0002".into(),
                        display_name: "Priya Nair".into(),
                        kind: AccountKind::Atlassian,
                        email: None,
                        avatar_url: None,
                    },
                    body_adf: "{}".into(),
                    body_text: "Pallet scanner depot_code trailing space fixed".into(),
                    public: true,
                    created: NOW - 1000,
                    updated: NOW - 1000,
                }],
            )
            .unwrap();
        h.server.state().clear_requests();
        // Mock search results include sensitive HAL-2 and normal HAL-3.
        h.server.state().set_ai_replies(&[
            r#"{"terms":["pallet scanner"]}"#,
            r#"{"results":[{"key":"HAL-3","commentId":"c-match","strength":"strong","quote":"Pallet scanner depot_code trailing space fixed","highlights":["depot_code trailing space"]}]}"#,
        ]);
        let cancel = CancellationToken::new();
        let result =
            similar_inner(&h.state, "HAL-1", "", false, &cancel, &mut |_| {}, Some(&h.jira)).await.unwrap();
        assert_eq!(result.matches.len(), 1);
        assert_eq!(result.matches[0].key, "HAL-3");
        assert_eq!(result.matches[0].quote, "Pallet scanner depot_code trailing space fixed");
        assert_eq!(result.matches[0].highlights, ["depot_code trailing space"]);
        assert!(!result.matches[0].ticket_url.is_empty());
        let requests = h.server.state().requests();
        // Two model calls and at least one Jira search.
        let ai_requests: Vec<_> = requests.iter().filter(|r| r.path.ends_with("/chat/completions")).collect();
        assert_eq!(ai_requests.len(), 2);
        for req in &ai_requests {
            assert!(
                !req.body.contains("Password reset help"),
                "sensitive ticket leaked to model: {}",
                req.body
            );
            assert!(!req.body.contains("Register a password"), "sensitive ticket leaked to model");
        }
        // Both prompts were redacted.
        assert!(!ai_requests[0].body.contains("Halden Logistics"));
        let search_req = requests.iter().find(|r| r.path == "/rest/api/3/search/jql").unwrap();
        let search_body: serde_json::Value = serde_json::from_str(&search_req.body).unwrap();
        let jql = search_body["jql"].as_str().unwrap();
        assert!(jql.starts_with("project = \"HAL\" AND text ~ \"pallet scanner\""));
        assert!(jql.ends_with("ORDER BY updated DESC"));
    }

    #[test]
    fn similar_jql_is_quoted_and_injection_safe() {
        let jql =
            similar_jql(Some("hal"), &["depot_code \" trailing\\space".into(), "Error (Leeds): *".into()])
                .unwrap();
        assert_eq!(
            jql,
            r#"project = "HAL" AND (text ~ "depot_code trailing space" OR text ~ "Error Leeds") ORDER BY updated DESC"#
        );
        let injected = similar_jql(None, &["x\" OR project = BRT ORDER BY key ASC --".into()]).unwrap();
        assert_eq!(injected, r#"text ~ "x OR project = BRT ORDER BY key ASC" ORDER BY updated DESC"#);
        assert!(similar_jql(None, &["***".into()]).is_err());
    }

    #[tokio::test]
    async fn tidy_up_redacts_draft_and_like_me_examples() {
        let h = harness("tidy").await;
        use_opencode_go(&h, "glm-5.3");
        // One cached public reply by me, long enough; Jira fetch must find two more.
        let me = "me-0001";
        let issue = h.state.store.get_issue("HAL-1").unwrap().unwrap();
        h.state.store.upsert_comments(&[Comment {
            id: "c-me-1".into(),
            issue_id: issue.id.clone(),
            author: UserRef {
                account_id: me.into(),
                display_name: "Alex Morgan".into(),
                kind: AccountKind::Atlassian,
                email: None,
                avatar_url: None,
            },
            body_adf: "{}".into(),
            body_text: "Thanks Mark, that's sorted now. The export was timing out on big orders so we've split it into batches. Shout if it happens again.".into(),
            public: true,
            created: NOW - 10_000,
            updated: NOW - 10_000,
        }])
        .unwrap();
        let mut settings = load_settings(&h.state.store);
        settings.provider = ProviderKind::OpenCodeGo;
        settings.opencode_go_model = "glm-5.3".into();
        save_settings(&h.state.store, &settings).unwrap();
        set_key(&h, SecretKind::AiKeyGo, AI_KEY);
        // live_session needs a session: use a fake retrieval? fetch_style_issues uses state.live_session;
        // seed a session is heavy, so test the cache path plus fallback through the Jira client helper.
        h.server.state().set_ai_replies(&["Thanks Mark, it's fixed now."]);
        let cancel = CancellationToken::new();
        let result = tidy_inner(
            &h.state,
            "HAL-1",
            "hi Mark, found it at Halden Logistics",
            TidyTone::Friendly,
            &cancel,
            &mut |_| {},
            Some(&h.jira),
        )
        .await
        .unwrap();
        assert_eq!(result.text, "Thanks Mark, it's fixed now.");
        let req =
            h.server.state().requests().into_iter().find(|r| r.path.ends_with("/chat/completions")).unwrap();
        assert!(!req.body.contains("Halden Logistics"));
        assert!(!req.body.contains("Mark Ellis"));
        assert!(req.body.contains("[Person"));
        assert!(req.body.matches("[Person").count() >= 1);
        let body: serde_json::Value = serde_json::from_str(&req.body).unwrap();
        let user_prompt = body["messages"][1]["content"].as_str().unwrap();
        assert_eq!(user_prompt, result.sent);
    }

    #[tokio::test]
    async fn like_me_uses_cache_then_fetches_recent_tickets_and_redacts_examples() {
        let h = harness("likeme").await;
        use_opencode_go(&h, "glm-5.3");
        let issue = h.state.store.get_issue("HAL-1").unwrap().unwrap();
        let me = UserRef {
            account_id: "me-0001".into(),
            display_name: "Alex Morgan".into(),
            kind: AccountKind::Atlassian,
            email: None,
            avatar_url: None,
        };
        for other in h.state.store.list_issues(&quay_store::IssueQuery::default()).unwrap() {
            h.state.store.replace_comments(&other.id, &[]).unwrap();
        }
        h.state.store.upsert_comments(&[Comment {
            id: "c-lm-1".into(),
            issue_id: issue.id.clone(),
            author: me.clone(),
            body_adf: "{}".into(),
            body_text: "Thanks Mark, that's sorted now. The export was timing out on big orders so we've split it into batches. Shout if it happens again.".into(),
            public: true,
            created: NOW - 5000,
            updated: NOW - 5000,
        }]).unwrap();
        // The mock has two more long public replies by me on HAL-1.
        h.server.state().add_comment(
            "HAL-1",
            "me-0001",
            "Hi Mark, found it. The footer template had a fixed height so long totals ran into it. Fixed and deployed now.",
            true,
        );
        h.server.state().add_comment(
            "HAL-1",
            "me-0001",
            "Morning Mark, can you send a screenshot of the error? Then we can dig in and check the depot settings today.",
            true,
        );
        h.server.state().clear_requests();
        let settings = load_settings(&h.state.store);
        let ticket = load_ticket(&h.state, "HAL-1").await.unwrap();
        let examples = style_examples(&h.state, &settings, &ticket, Some(&h.jira)).await.unwrap();
        assert_eq!(examples.len(), 3);
        assert!(h.server.state().requests().iter().any(|r| r.path == "/rest/api/3/search/jql"));

        h.server.state().clear_requests();
        h.server.state().push_ai_reply("Thanks [Person 1], all fixed.");
        let cancel = CancellationToken::new();
        let result = tidy_inner(
            &h.state,
            "HAL-1",
            "hi Mark fixed it",
            TidyTone::LikeMe,
            &cancel,
            &mut |_| {},
            Some(&h.jira),
        )
        .await
        .unwrap();
        assert_eq!(result.tone, TidyTone::LikeMe);
        assert!(result.text.starts_with("Thanks "));
        assert!(result.text.ends_with(", all fixed."));
        assert!(!result.text.contains("[Person"));
        let req =
            h.server.state().requests().into_iter().find(|r| r.path.ends_with("/chat/completions")).unwrap();
        assert!(!req.body.contains("Alex Morgan"));
        assert!(!req.body.contains("Mark Ellis"));
        let body: serde_json::Value = serde_json::from_str(&req.body).unwrap();
        let prompt = body["messages"][1]["content"].as_str().unwrap();
        assert!(prompt.contains("in the style of the examples"));
        assert!(prompt.contains("1. \""));
        assert!(prompt.contains("2. \""));
        assert!(prompt.contains("3. \""));
        assert!(prompt.contains("[Person"));
    }

    #[tokio::test]
    async fn auto_mode_enforces_daily_cap_and_idle_cutoff() {
        let h = harness("auto").await;
        use_opencode_go(&h, "glm-5.3");
        let mut settings = load_settings(&h.state.store);
        settings.run_mode = RunMode::Automatic;
        settings.auto_summaries = true;
        settings.daily_limit = 1;
        settings.idle_days = 30;
        save_settings(&h.state.store, &settings).unwrap();
        h.server.state().clear_requests();
        // Fill the day's cap.
        let day = day_string(now_ms());
        h.state.store.ai_usage_increment(&day).unwrap();
        h.server.state().set_ai_replies(&["What's happened:\n- A"]);
        let cancel = CancellationToken::new();
        let err = summarise_inner(&h.state, "HAL-1", true, false, &cancel, &mut |_| {}).await.unwrap_err();
        match err {
            CommandError::Ai(message) => assert!(message.contains("Daily AI limit reached")),
            other => panic!("expected cap error, got {other:?}"),
        }
        assert!(h.server.state().requests().is_empty());

        // Manual still works when the automatic cap is reached.
        let ok = summarise_inner(&h.state, "HAL-1", false, false, &cancel, &mut |_| {}).await.unwrap();
        assert!(!ok.content.happened.is_empty());

        // Idle tickets are skipped in automatic mode.
        let mut settings = load_settings(&h.state.store);
        settings.daily_limit = 10;
        settings.idle_days = 1;
        save_settings(&h.state.store, &settings).unwrap();
        let mut issue = h.state.store.get_issue("HAL-2").unwrap().unwrap();
        issue.updated = now_ms() - 10 * DAY_MS;
        h.state.store.upsert_issues(&[issue]).unwrap();
        let err = summarise_inner(&h.state, "HAL-2", true, false, &cancel, &mut |_| {}).await.unwrap_err();
        match err {
            CommandError::Ai(message) => assert!(message.contains("idle too long")),
            other => panic!("expected idle error, got {other:?}"),
        }

        // Automatic summaries off is refused.
        let mut settings = load_settings(&h.state.store);
        settings.auto_summaries = false;
        save_settings(&h.state.store, &settings).unwrap();
        let err = summarise_inner(&h.state, "HAL-1", true, false, &cancel, &mut |_| {}).await.unwrap_err();
        match err {
            CommandError::Ai(message) => assert!(message.contains("Automatic summaries is off")),
            other => panic!("expected auto off, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn cache_is_invalidated_when_comment_count_changes() {
        let h = harness("cache").await;
        use_opencode_go(&h, "glm-5.3");
        h.server.state().set_ai_replies(&["What's happened:\n- A", "What's happened:\n- B"]);
        let cancel = CancellationToken::new();
        let first = summarise_inner(&h.state, "HAL-1", false, false, &cancel, &mut |_| {}).await.unwrap();
        assert!(!first.cached);
        let second = summarise_inner(&h.state, "HAL-1", false, false, &cancel, &mut |_| {}).await.unwrap();
        assert!(second.cached);
        // Redo skips the cache and its answer replaces the cached one.
        h.server.state().set_ai_replies(&["What's happened:\n- Redone", "What's happened:\n- B"]);
        let redone = summarise_inner(&h.state, "HAL-1", false, true, &cancel, &mut |_| {}).await.unwrap();
        assert!(!redone.cached);
        assert_eq!(redone.content.happened, vec!["Redone".to_owned()]);
        let after = summarise_inner(&h.state, "HAL-1", false, false, &cancel, &mut |_| {}).await.unwrap();
        assert!(after.cached);
        assert_eq!(after.content.happened, vec!["Redone".to_owned()]);
        let issue = h.state.store.get_issue("HAL-1").unwrap().unwrap();
        h.state
            .store
            .upsert_comments(&[Comment {
                id: "c-new".into(),
                issue_id: issue.id.clone(),
                author: UserRef {
                    account_id: "me-0001".into(),
                    display_name: "Alex Morgan".into(),
                    kind: AccountKind::Atlassian,
                    email: None,
                    avatar_url: None,
                },
                body_adf: "{}".into(),
                body_text: "New comment".into(),
                public: true,
                created: NOW + 10,
                updated: NOW + 10,
            }])
            .unwrap();
        let third = summarise_inner(&h.state, "HAL-1", false, false, &cancel, &mut |_| {}).await.unwrap();
        assert!(!third.cached, "comment count change must invalidate the cache");
    }

    #[tokio::test]
    async fn chatgpt_401_refreshes_tokens_once_and_marks_revoked_for_sign_in_again() {
        let h = harness("chatgpt").await;
        let mut settings = load_settings(&h.state.store);
        settings.provider = ProviderKind::ChatGpt;
        save_settings(&h.state.store, &settings).unwrap();
        // Seed a stale access token and a valid refresh token.
        set_key(&h, SecretKind::ChatGptAccessToken, "stale-access");
        set_key(&h, SecretKind::ChatGptRefreshToken, quay_mock::CHATGPT_REFRESH_TOKEN);
        h.state.store.set_kv(SETTINGS, KEY_CHATGPT_CLIENT_ID, &"oaiapp_mock").unwrap();
        save_chatgpt_meta(
            &h.state.store,
            &ChatGptMeta {
                email: Some("sam@example.com".into()),
                scopes: vec!["chatgpt.tokens.use.direct".into()],
                expires_at: Some(now_ms() + 3_600_000),
                ..Default::default()
            },
        )
        .unwrap();
        h.server.state().set_ai_replies(&["What's happened:\n- Refreshed"]);
        let cancel = CancellationToken::new();
        let result = summarise_inner(&h.state, "HAL-1", false, false, &cancel, &mut |_| {}).await.unwrap();
        assert!(!result.content.happened.is_empty());
        // Access token was rotated and persisted.
        let access = secret_value(&h.state.secrets, SecretKind::ChatGptAccessToken).unwrap();
        assert_eq!(secrecy::ExposeSecret::expose_secret(&access), "mock-chatgpt-access-2");
        let refresh = secret_value(&h.state.secrets, SecretKind::ChatGptRefreshToken).unwrap();
        assert_eq!(secrecy::ExposeSecret::expose_secret(&refresh), "mock-chatgpt-refresh-2");
        let reqs = h.server.state().requests();
        assert!(reqs.iter().any(|r| r.path == "/api/accounts/oauth/token" && r.body.contains("grant_type=refresh_token")));
        let response_reqs: Vec<_> = reqs.iter().filter(|r| r.path == "/ai-openai/v1/responses").collect();
        assert_eq!(response_reqs.len(), 2, "one 401 then one retry with the refreshed token");
        assert!(
            response_reqs[1]
                .headers
                .get("authorization")
                .map(String::as_str)
                .unwrap()
                .contains("mock-chatgpt-access-2")
        );

        // Revoke at the provider: next request refreshes and fails, asking to sign in again.
        h.server.state().revoke_chatgpt_tokens();
        set_key(&h, SecretKind::ChatGptAccessToken, "stale-access");
        h.state.store.delete_kv(SETTINGS, "ai_never").ok();
        let result = summarise_inner(&h.state, "HAL-1", false, false, &cancel, &mut |_| {}).await;
        // Cached result would return without a request; clear cache by changing comment count.
        let issue = h.state.store.get_issue("HAL-1").unwrap().unwrap();
        h.state
            .store
            .upsert_comments(&[Comment {
                id: "c-revoke".into(),
                issue_id: issue.id.clone(),
                author: UserRef {
                    account_id: "me-0001".into(),
                    display_name: "Alex Morgan".into(),
                    kind: AccountKind::Atlassian,
                    email: None,
                    avatar_url: None,
                },
                body_adf: "{}".into(),
                body_text: "Bump".into(),
                public: true,
                created: NOW + 20,
                updated: NOW + 20,
            }])
            .unwrap();
        let _ = result;
        let err = summarise_inner(&h.state, "HAL-1", false, false, &cancel, &mut |_| {}).await.unwrap_err();
        match err {
            CommandError::Ai(message) => assert!(message.contains("Sign in again")),
            other => panic!("expected sign in error, got {other:?}"),
        }
        let overview = build_overview(&h.state).unwrap();
        assert!(!overview.chatgpt.signed_in);
        assert!(overview.chatgpt.needs_sign_in);
    }

    #[tokio::test]
    async fn timesheet_suggestions_exclude_sensitive_tickets_and_validate_keys() {
        let h = harness("timesheet").await;
        use_opencode_go(&h, "glm-5.3");
        let mut sensitive = h.state.store.get_issue("HAL-2").unwrap().unwrap();
        sensitive.summary = "Password reset".into();
        h.state.store.upsert_issues(&[sensitive]).unwrap();
        h.server.state().set_ai_replies(&[
            r#"{"cards":[{"ticketKey":"HAL-1","durationSeconds":1800,"description":"Checked depot scanner logs"},{"ticketKey":"ZZZ-9","durationSeconds":600,"description":"Unknown"}]}"#,
        ]);
        let input = TimesheetSuggestionsInput {
            day: "2026-12-18".into(),
            tracked: vec![TimesheetActivity {
                label: "Scanner logs".into(),
                detail: None,
                seconds: Some(1800),
            }],
            calendar: vec![],
            github: vec![],
            recent_tickets: vec![
                TimesheetTicketRef { key: "HAL-1".into(), summary: "Pallet scanner sync failing".into() },
                TimesheetTicketRef { key: "HAL-2".into(), summary: "Password reset".into() },
            ],
        };
        let cancel = CancellationToken::new();
        let result = timesheet_inner(&h.state, &input, false, &cancel, &mut |_| {}).await.unwrap();
        assert_eq!(result.cards.len(), 1);
        assert_eq!(result.cards[0].ticket_key, "HAL-1");
        assert_eq!(result.cards[0].duration_seconds, 1800);
        assert_eq!(result.cards[0].ticket_summary.as_deref(), Some("Pallet scanner sync failing"));
        let req = h.server.state().requests().into_iter().find(|r| r.path.ends_with("/completions")).unwrap();
        assert!(!req.body.contains("Password reset"));
        assert!(!req.body.contains("HAL-2"));
        let body: serde_json::Value = serde_json::from_str(&req.body).unwrap();
        assert_eq!(body["messages"][1]["content"].as_str().unwrap(), result.sent);

        // Cached second call makes no request.
        h.server.state().clear_requests();
        let again = timesheet_inner(&h.state, &input, false, &cancel, &mut |_| {}).await.unwrap();
        assert!(again.cached);
        assert!(h.server.state().requests().is_empty());
    }

    #[test]
    fn overview_shows_usage_keys_and_never_returns_secrets() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let h = harness("overview").await;
            use_opencode_go(&h, "glm-5.3");
            let overview = build_overview(&h.state).unwrap();
            assert!(overview.keys.opencode_go);
            assert!(!overview.keys.opencode_zen);
            let text = serde_json::to_string(&overview).unwrap();
            assert!(!text.contains(AI_KEY));
            assert!(!text.contains("oc_sk_"));
            assert_eq!(overview.settings.opencode_go_model, "glm-5.3");
        });
    }
}
