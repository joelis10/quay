//! Local activity tracking: settings, recorder, rules, retention and commands.
//!
//! Activity never leaves this computer. Window titles are stored only in the
//! local SQLite database and are never logged, sent to Jira/Tempo, or passed
//! to AI suggestions.

use std::collections::{BTreeSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, PoisonError};
use std::time::{Duration, Instant};

use quay_core::activity::{
    ActivityRule, ActivityRuleDraft, ActivityRuleKind, ActivitySpan, RecentActivityApp, RecentActivitySite,
    activity_allowed_with_site, normalise_site,
};
use quay_platform::activity::{
    AccessibilityPermission, ActivityEvent, ActivitySession, ActivityWatcher, AppInfo, BrowserKind,
    IdleState, PauseReason, ShortcutStyle, browser_kind,
};
use quay_platform::browsers::InstalledBrowser;
use quay_store::{NewActivitySpan, Store};
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager, Runtime, State};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;

use crate::error::{CommandError, CommandResult};
use crate::supervisor::Supervisor;
use crate::sync::{CacheChanged, now_ms};

const SETTINGS_SCOPE: &str = "settings";
const KEY_TRACKING: &str = "trackingSettings";
/// Ownership marker for the Linux desktop accessibility switch Quay changed
/// (persisted before writing `IsEnabled` and cleared after restoring).
const KEY_A11Y_OWNED: &str = "a11yIsEnabledOwned";
const RESTART_HINTS_TTL: Duration = Duration::from_secs(10);
const RESTART_PROBE_TIMEOUT: Duration = Duration::from_millis(350);
const DAY_MS: i64 = 86_400_000;
const MIN_SPAN_MS: i64 = 3_000;
const EVENT_QUEUE_CAPACITY: usize = 256;
const PENDING_CAPACITY: usize = 1024;
const FLUSH_INTERVAL_MS: i64 = 15_000;
const FLUSH_BATCH: usize = 32;
const ACTIVITY_EMIT_INTERVAL_MS: i64 = 5_000;
const IDLE_RESUME_MS: i64 = 2_000;
const DAILY_PRUNE: Duration = Duration::from_secs(24 * 60 * 60);
const RECORDER_TICK: Duration = Duration::from_secs(1);

pub const IDLE_PAUSE_OPTIONS: [u32; 3] = [5, 10, 15];
pub const RETENTION_OPTIONS: [u32; 3] = [7, 30, 90];
pub const SHORTEST_ACTIVITY_OPTIONS: [u32; 4] = [30, 60, 120, 300];
pub const DEFAULT_SHORTEST_ACTIVITY_SECONDS: u32 = 60;
pub const DEFAULT_QUAY_APP_ID: &str = "app.quay.desktop";

/// How Quay records activity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TrackingMode {
    /// Record whenever Quay runs.
    Automatic,
    /// Record only after the shortcut (or header button) turns it on.
    OnDemand,
    /// Watcher stopped, nothing recorded.
    Off,
}

/// Settings under Settings › Timesheet › Tracking.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TrackingSettings {
    pub mode: TrackingMode,
    /// Display form, e.g. `⌥⌘T` on macOS or `Ctrl+Alt+T` elsewhere.
    pub shortcut: String,
    pub idle_pause_minutes: u32,
    pub retention_days: u32,
    /// Shortest span shown as its own card in the Activity lane, in seconds.
    /// Display-level only: storage keeps its 3 s floor.
    pub shortest_activity_seconds: u32,
    /// Browser app ids switched off in Settings › Browsers. Absent in older
    /// saved settings, which load with every browser on.
    #[serde(default)]
    pub disabled_browsers: Vec<String>,
    /// Linux: read Firefox/Zen addresses through AT-SPI while tracking.
    /// Turns on the desktop's persisted accessibility support while
    /// recording. Absent in older saved settings (off).
    #[serde(default)]
    pub read_browser_sites: bool,
    /// Linux: look Chromium browsers' pages up in their own history while
    /// tracking. Absent in older saved settings (off).
    #[serde(default)]
    pub read_chromium_history: bool,
}

/// What Quay is showing, so time spent in Quay on a ticket is recorded as that
/// ticket instead of Quay as a plain app.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ActivityContext {
    pub ticket_key: String,
    pub summary: String,
}

/// Whether idle pause can read the platform's idle source.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum IdlePauseState {
    Available,
    Unavailable,
    TransientError,
}

impl From<IdleState> for IdlePauseState {
    fn from(value: IdleState) -> Self {
        match value {
            IdleState::Seconds(_) => Self::Available,
            IdleState::Unavailable => Self::Unavailable,
            IdleState::TransientError => Self::TransientError,
        }
    }
}

/// Whether window titles can be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AccessibilityState {
    Allowed,
    NotAllowed,
    Unsupported,
}

impl From<AccessibilityPermission> for AccessibilityState {
    fn from(value: AccessibilityPermission) -> Self {
        match value {
            AccessibilityPermission::Allowed => Self::Allowed,
            AccessibilityPermission::NotAllowed => Self::NotAllowed,
            AccessibilityPermission::Unsupported => Self::Unsupported,
        }
    }
}

/// Current tracking state for the header button and Settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TrackingStatus {
    pub mode: TrackingMode,
    pub recording: bool,
    pub supported: bool,
    pub accessibility: AccessibilityState,
    /// Present when the platform reports an idle-source state; `unavailable`
    /// means idle pause cannot work on this session (not a transient error).
    pub idle_pause: Option<IdlePauseState>,
}

/// What Quay can read for a browser kind on this platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum BrowserCapability {
    /// URLs and sites are read through Accessibility on macOS.
    Sites,
    /// Only window titles (and sites literally present in them on Linux).
    TitlesOnly,
}

/// Browser family reported to Settings › Browsers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum BrowserFamily {
    Safari,
    Chromium,
    Firefox,
    WebKit,
    Ladybird,
}

impl From<BrowserKind> for BrowserFamily {
    fn from(value: BrowserKind) -> Self {
        match value {
            BrowserKind::Safari => Self::Safari,
            BrowserKind::Chromium => Self::Chromium,
            BrowserKind::Firefox => Self::Firefox,
            BrowserKind::WebKit => Self::WebKit,
            BrowserKind::Ladybird => Self::Ladybird,
        }
    }
}

impl BrowserFamily {
    #[must_use]
    pub fn capability(self) -> BrowserCapability {
        browser_capability(self, cfg!(target_os = "macos"))
    }
}

/// Which platform's URL reader rules apply to a capability tag.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CapabilityPlatform {
    Macos,
    Linux,
    Other,
}

/// Platform of the running app for capability tags.
#[must_use]
pub fn current_capability_platform() -> CapabilityPlatform {
    if cfg!(target_os = "macos") {
        CapabilityPlatform::Macos
    } else if cfg!(target_os = "linux") {
        CapabilityPlatform::Linux
    } else {
        CapabilityPlatform::Other
    }
}

/// Capability tag for a browser kind. macOS reads URLs through Accessibility
/// for Chromium, Safari and Firefox. Linux reads Firefox-family addresses
/// through AT-SPI and Chromium pages from the browser's own history, each with
/// its own switch; WebKitGTK (Orion GTK) and Ladybird stay titles-only.
/// Other platforms have no reader.
#[must_use]
pub fn browser_capability_for(
    family: BrowserFamily,
    platform: CapabilityPlatform,
    read_browser_sites: bool,
    read_chromium_history: bool,
) -> BrowserCapability {
    match platform {
        CapabilityPlatform::Macos => browser_capability(family, true),
        CapabilityPlatform::Linux => {
            if (read_browser_sites && family == BrowserFamily::Firefox)
                || (read_chromium_history && family == BrowserFamily::Chromium)
            {
                BrowserCapability::Sites
            } else {
                BrowserCapability::TitlesOnly
            }
        }
        CapabilityPlatform::Other => BrowserCapability::TitlesOnly,
    }
}

/// Capability tag for a browser kind. URLs are only read on macOS (the AX
/// path) for Chromium, Safari and Firefox; Ladybird and generic WebKit are
/// tags-only for now, and Linux uses `browser_capability_for`.
#[must_use]
pub fn browser_capability(family: BrowserFamily, urls_supported: bool) -> BrowserCapability {
    if urls_supported
        && matches!(family, BrowserFamily::Chromium | BrowserFamily::Safari | BrowserFamily::Firefox)
    {
        BrowserCapability::Sites
    } else {
        BrowserCapability::TitlesOnly
    }
}

/// One installed browser for Settings › Browsers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InstalledBrowserInfo {
    pub app_id: String,
    pub name: String,
    pub kind: BrowserFamily,
    /// 64x64 PNG as a data URL, or `None` when no icon was found.
    pub icon: Option<String>,
    pub capability: BrowserCapability,
    /// Linux Firefox family: the browser is running on the accessibility bus
    /// without a readable address bar yet (opened before "Read sites in
    /// Firefox and Zen" was switched on), so it needs a restart.
    pub needs_restart: bool,
}

fn png_data_url(bytes: &[u8]) -> String {
    use base64::Engine;
    format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

fn browser_info_with(
    browser: InstalledBrowser,
    platform: CapabilityPlatform,
    read_browser_sites: bool,
    read_chromium_history: bool,
    needs_restart: bool,
) -> InstalledBrowserInfo {
    let kind = BrowserFamily::from(browser.kind);
    InstalledBrowserInfo {
        app_id: browser.app_id,
        name: browser.name,
        kind,
        icon: browser.icon_png.as_deref().map(png_data_url),
        capability: browser_capability_for(kind, platform, read_browser_sites, read_chromium_history),
        needs_restart,
    }
}

#[cfg(test)]
fn browser_info(browser: InstalledBrowser) -> InstalledBrowserInfo {
    browser_info_with(browser, current_capability_platform(), false, false, false)
}

/// The stretch of activity currently being recorded, if any, for the tray.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CurrentActivity {
    pub app_id: String,
    pub app_name: String,
    pub title: Option<String>,
    /// The page's site when a browser is frontmost.
    pub site: Option<String>,
    /// The ticket being viewed when Quay itself is frontmost.
    pub ticket_key: Option<String>,
    pub ticket_summary: Option<String>,
    /// When the open span started, in epoch milliseconds.
    pub started: i64,
}

impl From<OpenInfo> for CurrentActivity {
    fn from(info: OpenInfo) -> Self {
        Self {
            app_id: info.app_id,
            app_name: info.app_name,
            title: info.title,
            site: info.site,
            ticket_key: info.ticket_key,
            ticket_summary: info.ticket_summary,
            started: info.started,
        }
    }
}

/// The current-activity snapshot tagged with the recorder generation that
/// published it, so a stopping task cannot clear a newer task's value.
#[derive(Debug, Clone, Default)]
struct CurrentSlot {
    generation: u64,
    activity: Option<CurrentActivity>,
}

impl CurrentSlot {
    fn publish(&mut self, generation: u64, activity: Option<CurrentActivity>) {
        if self.generation == generation {
            self.activity = activity;
        }
    }
}

/// Emitted when the mode, recording state or accessibility permission changes.
#[derive(Debug, Clone, Serialize, Deserialize, Type, tauri_specta::Event)]
#[serde(rename_all = "camelCase")]
pub struct TrackingStatusChanged {
    pub status: TrackingStatus,
}

/// Default shortcut display text for this platform.
#[must_use]
pub fn default_shortcut() -> String {
    ShortcutStyle::current().default_activity_shortcut().to_owned()
}

impl Default for TrackingSettings {
    fn default() -> Self {
        Self {
            mode: TrackingMode::Off,
            shortcut: default_shortcut(),
            idle_pause_minutes: 5,
            retention_days: 30,
            shortest_activity_seconds: DEFAULT_SHORTEST_ACTIVITY_SECONDS,
            disabled_browsers: Vec::new(),
            read_browser_sites: false,
            read_chromium_history: false,
        }
    }
}

/// Parsed shortcut: modifiers plus one key, independent of display format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ShortcutKeys {
    ctrl: bool,
    alt: bool,
    shift: bool,
    meta: bool,
    code: Code,
}

impl ShortcutKeys {
    fn display(self, style: ShortcutStyle) -> String {
        let key = key_label(self.code);
        style.format_activity_shortcut(self.ctrl, self.alt, self.shift, self.meta, &key)
    }

    fn shortcut(self) -> Shortcut {
        let mut modifiers = Modifiers::empty();
        if self.ctrl {
            modifiers |= Modifiers::CONTROL;
        }
        if self.alt {
            modifiers |= Modifiers::ALT;
        }
        if self.shift {
            modifiers |= Modifiers::SHIFT;
        }
        if self.meta {
            modifiers |= Modifiers::SUPER;
        }
        Shortcut::new(Some(modifiers), self.code)
    }
}

fn key_label(code: Code) -> String {
    match code {
        Code::KeyA => "A".into(),
        Code::KeyB => "B".into(),
        Code::KeyC => "C".into(),
        Code::KeyD => "D".into(),
        Code::KeyE => "E".into(),
        Code::KeyF => "F".into(),
        Code::KeyG => "G".into(),
        Code::KeyH => "H".into(),
        Code::KeyI => "I".into(),
        Code::KeyJ => "J".into(),
        Code::KeyK => "K".into(),
        Code::KeyL => "L".into(),
        Code::KeyM => "M".into(),
        Code::KeyN => "N".into(),
        Code::KeyO => "O".into(),
        Code::KeyP => "P".into(),
        Code::KeyQ => "Q".into(),
        Code::KeyR => "R".into(),
        Code::KeyS => "S".into(),
        Code::KeyT => "T".into(),
        Code::KeyU => "U".into(),
        Code::KeyV => "V".into(),
        Code::KeyW => "W".into(),
        Code::KeyX => "X".into(),
        Code::KeyY => "Y".into(),
        Code::KeyZ => "Z".into(),
        Code::Digit0 => "0".into(),
        Code::Digit1 => "1".into(),
        Code::Digit2 => "2".into(),
        Code::Digit3 => "3".into(),
        Code::Digit4 => "4".into(),
        Code::Digit5 => "5".into(),
        Code::Digit6 => "6".into(),
        Code::Digit7 => "7".into(),
        Code::Digit8 => "8".into(),
        Code::Digit9 => "9".into(),
        Code::F1 => "F1".into(),
        Code::F2 => "F2".into(),
        Code::F3 => "F3".into(),
        Code::F4 => "F4".into(),
        Code::F5 => "F5".into(),
        Code::F6 => "F6".into(),
        Code::F7 => "F7".into(),
        Code::F8 => "F8".into(),
        Code::F9 => "F9".into(),
        Code::F10 => "F10".into(),
        Code::F11 => "F11".into(),
        Code::F12 => "F12".into(),
        _ => "?".into(),
    }
}

fn key_code(token: &str) -> Option<Code> {
    let upper = token.to_ascii_uppercase();
    if upper.len() == 1 {
        let chars = upper.chars().next()?;
        if chars.is_ascii_alphabetic() {
            return Some(match chars {
                'A' => Code::KeyA,
                'B' => Code::KeyB,
                'C' => Code::KeyC,
                'D' => Code::KeyD,
                'E' => Code::KeyE,
                'F' => Code::KeyF,
                'G' => Code::KeyG,
                'H' => Code::KeyH,
                'I' => Code::KeyI,
                'J' => Code::KeyJ,
                'K' => Code::KeyK,
                'L' => Code::KeyL,
                'M' => Code::KeyM,
                'N' => Code::KeyN,
                'O' => Code::KeyO,
                'P' => Code::KeyP,
                'Q' => Code::KeyQ,
                'R' => Code::KeyR,
                'S' => Code::KeyS,
                'T' => Code::KeyT,
                'U' => Code::KeyU,
                'V' => Code::KeyV,
                'W' => Code::KeyW,
                'X' => Code::KeyX,
                'Y' => Code::KeyY,
                'Z' => Code::KeyZ,
                _ => return None,
            });
        }
        if chars.is_ascii_digit() {
            return Some(match chars {
                '0' => Code::Digit0,
                '1' => Code::Digit1,
                '2' => Code::Digit2,
                '3' => Code::Digit3,
                '4' => Code::Digit4,
                '5' => Code::Digit5,
                '6' => Code::Digit6,
                '7' => Code::Digit7,
                '8' => Code::Digit8,
                '9' => Code::Digit9,
                _ => return None,
            });
        }
    }
    match upper.as_str() {
        "F1" => Some(Code::F1),
        "F2" => Some(Code::F2),
        "F3" => Some(Code::F3),
        "F4" => Some(Code::F4),
        "F5" => Some(Code::F5),
        "F6" => Some(Code::F6),
        "F7" => Some(Code::F7),
        "F8" => Some(Code::F8),
        "F9" => Some(Code::F9),
        "F10" => Some(Code::F10),
        "F11" => Some(Code::F11),
        "F12" => Some(Code::F12),
        _ => None,
    }
}

fn take_shortcut_token(
    token: &str,
    ctrl: &mut bool,
    alt: &mut bool,
    shift: &mut bool,
    meta: &mut bool,
    code: &mut Option<Code>,
    example: &str,
) -> Result<(), String> {
    let token = token.trim();
    if token.is_empty() {
        return Ok(());
    }
    match token.to_lowercase().as_str() {
        "ctrl" | "control" | "⌃" => *ctrl = true,
        "alt" | "option" | "opt" | "⌥" => *alt = true,
        "shift" | "⇧" => *shift = true,
        "cmd" | "command" | "meta" | "super" | "win" | "⌘" => *meta = true,
        _ => {
            if code.is_some() {
                return Err(format!("Use one key with modifiers, like {example}"));
            }
            *code = Some(
                key_code(token).ok_or_else(|| format!("Use letters, digits or F1 to F12, like {example}"))?,
            );
        }
    }
    Ok(())
}

fn parse_shortcut(text: &str, style: ShortcutStyle) -> Result<ShortcutKeys, String> {
    let example = style.default_activity_shortcut();
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(format!("Enter a shortcut, like {example}"));
    }
    let mut ctrl = false;
    let mut alt = false;
    let mut shift = false;
    let mut meta = false;
    let mut code: Option<Code> = None;

    if trimmed.contains('+') || trimmed.contains(char::is_whitespace) {
        for token in trimmed.split(|ch: char| ch == '+' || ch.is_whitespace()) {
            take_shortcut_token(token, &mut ctrl, &mut alt, &mut shift, &mut meta, &mut code, example)?;
        }
    } else {
        // Symbol form with no separators, e.g. ⌥⌘T.
        let mut rest = String::new();
        for ch in trimmed.chars() {
            match ch {
                '⌃' => ctrl = true,
                '⌥' => alt = true,
                '⇧' => shift = true,
                '⌘' => meta = true,
                '+' | ' ' => {}
                other => rest.push(other),
            }
        }
        take_shortcut_token(&rest, &mut ctrl, &mut alt, &mut shift, &mut meta, &mut code, example)?;
    }

    let Some(code) = code else {
        return Err(format!("Add a key to the shortcut, like {example}"));
    };
    if !(ctrl || alt || shift || meta) {
        return Err(format!("Add a modifier, like {example}"));
    }
    Ok(ShortcutKeys { ctrl, alt, shift, meta, code })
}

fn normalise_shortcut_with_style(text: &str, style: ShortcutStyle) -> Result<String, String> {
    parse_shortcut(text, style).map(|keys| keys.display(style))
}

fn normalise_shortcut(text: &str, style: ShortcutStyle) -> Result<String, String> {
    normalise_shortcut_with_style(text, style)
}

fn platform_shortcut_style() -> ShortcutStyle {
    ShortcutStyle::current()
}

/// Validates and normalises settings for saving. Returns a plain error text.
pub fn normalise_settings(mut settings: TrackingSettings) -> Result<TrackingSettings, String> {
    settings.shortcut = normalise_shortcut(&settings.shortcut, platform_shortcut_style())?;
    if !IDLE_PAUSE_OPTIONS.contains(&settings.idle_pause_minutes) {
        settings.idle_pause_minutes = 5;
    }
    if !RETENTION_OPTIONS.contains(&settings.retention_days) {
        settings.retention_days = 30;
    }
    if !SHORTEST_ACTIVITY_OPTIONS.contains(&settings.shortest_activity_seconds) {
        settings.shortest_activity_seconds = DEFAULT_SHORTEST_ACTIVITY_SECONDS;
    }
    settings.disabled_browsers = normalise_disabled_browsers(settings.disabled_browsers);
    Ok(settings)
}

fn disabled_browser_keys(list: &[String]) -> BTreeSet<String> {
    list.iter().map(|id| id.trim().to_ascii_lowercase()).filter(|id| !id.is_empty()).collect()
}

fn browser_disabled(disabled: &BTreeSet<String>, app_id: &str) -> bool {
    disabled.contains(&app_id.trim().to_ascii_lowercase())
}

/// Trims, drops empty and over-long ids, and removes duplicates
/// case-insensitively while keeping the first spelling.
fn normalise_disabled_browsers(list: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for id in list {
        let id = id.trim();
        if id.is_empty() || id.len() > 200 {
            continue;
        }
        let key = id.to_ascii_lowercase();
        if seen.insert(key) {
            out.push(id.to_owned());
        }
    }
    out
}

fn load_settings(store: &Store) -> TrackingSettings {
    let saved: Option<TrackingSettings> = store.get_kv(SETTINGS_SCOPE, KEY_TRACKING).ok().flatten();
    match saved {
        Some(saved) => {
            let shortcut = normalise_shortcut(&saved.shortcut, platform_shortcut_style())
                .unwrap_or_else(|_| default_shortcut());
            TrackingSettings {
                mode: saved.mode,
                shortcut,
                idle_pause_minutes: if IDLE_PAUSE_OPTIONS.contains(&saved.idle_pause_minutes) {
                    saved.idle_pause_minutes
                } else {
                    5
                },
                retention_days: if RETENTION_OPTIONS.contains(&saved.retention_days) {
                    saved.retention_days
                } else {
                    30
                },
                shortest_activity_seconds: if SHORTEST_ACTIVITY_OPTIONS
                    .contains(&saved.shortest_activity_seconds)
                {
                    saved.shortest_activity_seconds
                } else {
                    DEFAULT_SHORTEST_ACTIVITY_SECONDS
                },
                disabled_browsers: normalise_disabled_browsers(saved.disabled_browsers),
                read_browser_sites: saved.read_browser_sites,
                read_chromium_history: saved.read_chromium_history,
            }
        }
        None => TrackingSettings::default(),
    }
}

#[derive(Debug, Clone)]
struct QueuedEvent {
    event: ActivityEvent,
    at: i64,
}

#[derive(Default)]
struct EventQueueState {
    events: VecDeque<QueuedEvent>,
    overflowed_at: Option<i64>,
}

/// Bounded event sink from the platform watcher to the recorder task. Events
/// stay in order; only consecutive title changes for the same app coalesce.
/// If the queue overflows, later events are dropped and the recorder fails
/// safe (closes the open span at the overflow time and stops recording)
/// rather than attributing time to the wrong activity.
struct EventSink {
    state: StdMutex<EventQueueState>,
    wake: mpsc::Sender<()>,
    capacity: usize,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl EventSink {
    fn new(wake: mpsc::Sender<()>, clock: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        Self::with_capacity(wake, clock, EVENT_QUEUE_CAPACITY)
    }

    fn with_capacity(
        wake: mpsc::Sender<()>,
        clock: Arc<dyn Fn() -> i64 + Send + Sync>,
        capacity: usize,
    ) -> Self {
        Self { state: StdMutex::new(EventQueueState::default()), wake, capacity: capacity.max(1), clock }
    }

    fn push(&self, event: ActivityEvent) {
        let now = (self.clock)();
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.overflowed_at.is_some() {
            return;
        }
        if let ActivityEvent::TitleChanged { app_id, .. } = &event
            && let Some(last) = state.events.back_mut()
            && let ActivityEvent::TitleChanged { app_id: last_app, .. } = &mut last.event
            && last_app == app_id
        {
            last.event = event;
            last.at = now;
            drop(state);
            self.wake();
            return;
        }
        if state.events.len() >= self.capacity {
            state.overflowed_at = Some(now);
            drop(state);
            self.wake();
            return;
        }
        state.events.push_back(QueuedEvent { event, at: now });
        drop(state);
        self.wake();
    }

    fn wake(&self) {
        let _ = self.wake.try_send(());
    }

    fn take_all(&self) -> (Vec<QueuedEvent>, Option<i64>) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let events = state.events.drain(..).collect();
        let overflowed_at = state.overflowed_at;
        (events, overflowed_at)
    }

    #[cfg(test)]
    fn queued_len(&self) -> usize {
        self.state.lock().unwrap_or_else(PoisonError::into_inner).events.len()
    }
}

#[derive(Debug, Clone)]
struct Snapshot {
    app_id: String,
    app_name: String,
    title: Option<String>,
    url: Option<String>,
    site: Option<String>,
}

#[derive(Debug, Clone)]
struct OpenSpan {
    generation: u64,
    app_id: String,
    app_name: String,
    title: Option<String>,
    url: Option<String>,
    site: Option<String>,
    ticket_key: Option<String>,
    ticket_summary: Option<String>,
    started: i64,
}

#[derive(Debug, Clone)]
struct OpenInfo {
    generation: u64,
    started: i64,
    app_id: String,
    app_name: String,
    title: Option<String>,
    url: Option<String>,
    site: Option<String>,
    ticket_key: Option<String>,
    ticket_summary: Option<String>,
}

/// Pure recorder state: turns watcher events, idle ticks and rules into
/// completed spans. Rules are checked before any span is queued, so ignored
/// activity never reaches the store. Quay's own process is never recorded as
/// a plain app: only explicit ticket context becomes a ticket span.
struct RecorderCore {
    rules: Vec<ActivityRule>,
    /// Lowercased browser app ids switched off in Settings › Browsers,
    /// applied exactly like an ignore-app rule.
    disabled_browsers: BTreeSet<String>,
    idle_threshold_ms: i64,
    min_span_ms: i64,
    open: Option<OpenSpan>,
    pending: VecDeque<NewActivitySpan>,
    last_app: Option<Snapshot>,
    own_frontmost: Option<AppInfo>,
    own_pid: i32,
    own_app_id: String,
    context: Option<ActivityContext>,
    /// The last allowed non-Quay open span, kept for the tray popover while
    /// Quay's own window is frontmost without a ticket context.
    last_native: Option<OpenInfo>,
    /// While the tray popover is visible, Quay's own activation is treated as
    /// an overlay and the previous app keeps recording until the popover hides.
    overlay_active: bool,
    deferred_own: Option<AppInfo>,
    pause_reasons: BTreeSet<PauseReason>,
    idle_paused: bool,
    failed_safe: bool,
    open_generation: u64,
}

impl RecorderCore {
    fn new(rules: Vec<ActivityRule>, idle_pause_minutes: u32) -> Self {
        Self {
            rules,
            disabled_browsers: BTreeSet::new(),
            idle_threshold_ms: i64::from(idle_pause_minutes.max(1)) * 60_000,
            min_span_ms: MIN_SPAN_MS,
            open: None,
            pending: VecDeque::new(),
            last_app: None,
            own_frontmost: None,
            own_pid: std::process::id() as i32,
            own_app_id: DEFAULT_QUAY_APP_ID.into(),
            context: None,
            last_native: None,
            overlay_active: false,
            deferred_own: None,
            pause_reasons: BTreeSet::new(),
            idle_paused: false,
            failed_safe: false,
            open_generation: 0,
        }
    }

    fn with_own_identity(mut self, pid: i32, app_id: &str) -> Self {
        self.own_pid = pid;
        self.own_app_id = app_id.to_owned();
        self
    }

    fn with_context(mut self, context: Option<ActivityContext>) -> Self {
        self.context = context;
        self
    }

    fn with_overlay(mut self, active: bool) -> Self {
        self.overlay_active = active;
        self
    }

    fn with_disabled_browsers(mut self, disabled: Vec<String>) -> Self {
        self.disabled_browsers = disabled_browser_keys(&disabled);
        self
    }

    fn set_overlay(&mut self, active: bool, now: i64) {
        if self.overlay_active == active {
            return;
        }
        self.overlay_active = active;
        if !active && let Some(info) = self.deferred_own.take() {
            self.apply_own_frontmost(info, now);
        }
    }

    fn apply_own_frontmost(&mut self, info: AppInfo, now: i64) {
        let was_own = self.own_frontmost.is_some();
        self.last_app = None;
        self.own_frontmost = Some(info);
        if was_own {
            if self.open.as_ref().is_none_or(|open| open.ticket_key.is_none()) {
                self.close_open_at(now);
                self.start_open(now);
            }
        } else {
            self.close_open_at(now);
            self.start_open(now);
        }
    }

    fn is_own(&self, app_id: &str, pid: i32) -> bool {
        pid == self.own_pid
            || (!self.own_app_id.is_empty() && app_id.eq_ignore_ascii_case(&self.own_app_id))
            || app_id.eq_ignore_ascii_case(DEFAULT_QUAY_APP_ID)
    }

    fn allowed(&self, app_id: &str, title: &str, site: Option<&str>) -> bool {
        if browser_disabled(&self.disabled_browsers, app_id) {
            return false;
        }
        activity_allowed_with_site(&self.rules, app_id, title, site)
    }

    fn paused(&self) -> bool {
        !self.pause_reasons.is_empty()
    }

    fn start_open(&mut self, now: i64) {
        if self.paused() || self.idle_paused || self.failed_safe {
            return;
        }
        if let Some(own) = self.own_frontmost.clone() {
            let Some(context) = self.context.clone() else {
                self.open = None;
                return;
            };
            if !self.allowed(&own.app_id, &context.summary, None) {
                self.open = None;
                return;
            }
            self.open_generation = self.open_generation.wrapping_add(1);
            self.open = Some(OpenSpan {
                generation: self.open_generation,
                app_id: own.app_id,
                app_name: "Quay".into(),
                title: None,
                url: None,
                site: None,
                ticket_key: Some(context.ticket_key),
                ticket_summary: Some(context.summary),
                started: now,
            });
            return;
        }
        let Some(app) = &self.last_app else {
            self.open = None;
            return;
        };
        let title_text = app.title.as_deref().unwrap_or("");
        if !self.allowed(&app.app_id, title_text, app.site.as_deref()) {
            self.open = None;
            self.last_native = None;
            return;
        }
        self.open_generation = self.open_generation.wrapping_add(1);
        self.open = Some(OpenSpan {
            generation: self.open_generation,
            app_id: app.app_id.clone(),
            app_name: app.app_name.clone(),
            title: app.title.clone(),
            url: app.url.clone(),
            site: app.site.clone(),
            ticket_key: None,
            ticket_summary: None,
            started: now,
        });
        self.last_native = self.open_snapshot();
    }

    fn push_pending(&mut self, span: NewActivitySpan) {
        if self.pending.len() >= PENDING_CAPACITY {
            self.pending.pop_front();
        }
        self.pending.push_back(span);
    }

    fn restore_pending(&mut self, spans: Vec<NewActivitySpan>) {
        for span in spans.into_iter().rev() {
            self.pending.push_front(span);
        }
        while self.pending.len() > PENDING_CAPACITY {
            self.pending.pop_front();
        }
    }

    fn close_open_at(&mut self, end: i64) {
        let Some(span) = self.open.take() else { return };
        if end <= span.started {
            return;
        }
        if end - span.started < self.min_span_ms {
            return;
        }
        let title_text = span.title.as_deref().or(span.ticket_summary.as_deref()).unwrap_or("");
        if !self.allowed(&span.app_id, title_text, span.site.as_deref()) {
            return;
        }
        self.push_pending(NewActivitySpan {
            started: span.started,
            ended: end,
            app_id: span.app_id,
            app_name: span.app_name,
            title: span.title,
            url: span.url,
            site: span.site,
            ticket_key: span.ticket_key,
            ticket_summary: span.ticket_summary,
        });
    }

    fn handle_event(&mut self, event: ActivityEvent, now: i64) {
        match event {
            ActivityEvent::AppChanged(info) => {
                if self.is_own(&info.app_id, info.pid) {
                    if self.overlay_active {
                        self.deferred_own = Some(info);
                        return;
                    }
                    self.apply_own_frontmost(info, now);
                    return;
                }
                self.own_frontmost = None;
                self.deferred_own = None;
                if browser_kind(&info.app_id).is_some() {
                    // Browsers resolve title and page together in a
                    // BrowserSnapshot; never let this new span inherit an
                    // earlier page's title, URL or site.
                    self.close_open_at(now);
                    self.last_app = Some(Snapshot {
                        app_id: info.app_id,
                        app_name: info.app_name,
                        title: None,
                        url: None,
                        site: None,
                    });
                    self.start_open(now);
                    return;
                }
                let same_open = self
                    .open
                    .as_ref()
                    .is_some_and(|open| open.app_id == info.app_id && open.ticket_key.is_none());
                if same_open {
                    // Reactivating the same app: keep the open span; a title
                    // or page change follows through its own event if needed.
                    if let Some(open) = self.open.as_mut() {
                        open.app_name = info.app_name.clone();
                    }
                    let (title, url, site) = self
                        .last_app
                        .as_ref()
                        .filter(|app| app.app_id == info.app_id)
                        .map(|app| (app.title.clone(), app.url.clone(), app.site.clone()))
                        .unwrap_or((None, None, None));
                    self.last_app =
                        Some(Snapshot { app_id: info.app_id, app_name: info.app_name, title, url, site });
                    return;
                }
                let previous = self.last_app.take().filter(|app| app.app_id == info.app_id);
                self.close_open_at(now);
                self.last_app = Some(Snapshot {
                    app_id: info.app_id,
                    app_name: info.app_name,
                    title: previous.as_ref().and_then(|app| app.title.clone()),
                    url: previous.as_ref().and_then(|app| app.url.clone()),
                    site: previous.as_ref().and_then(|app| app.site.clone()),
                });
                self.start_open(now);
            }
            ActivityEvent::TitleChanged { app_id, title } => {
                let Some(app) = self.last_app.as_mut() else { return };
                if app.app_id != app_id {
                    return;
                }
                let title = if title.is_empty() { None } else { Some(title) };
                app.title = title.clone();
                let same_title =
                    self.open.as_ref().is_some_and(|open| open.app_id == app_id && open.title == title);
                if same_title {
                    return;
                }
                self.close_open_at(now);
                self.start_open(now);
            }
            ActivityEvent::PageChanged { app_id, page } => {
                let Some(app) = self.last_app.as_mut() else { return };
                if app.app_id != app_id {
                    return;
                }
                let (url, site) = match page {
                    Some(page) => (
                        page.url.filter(|value| !value.trim().is_empty()),
                        page.site.filter(|value| !value.trim().is_empty()),
                    ),
                    None => (None, None),
                };
                if app.url == url && app.site == site {
                    return;
                }
                app.url = url;
                app.site = site;
                self.close_open_at(now);
                self.start_open(now);
            }
            ActivityEvent::BrowserSnapshot { app_id, title, page, private, late_since_ms } => {
                let Some(app) = self.last_app.as_mut() else { return };
                if app.app_id != app_id {
                    return;
                }
                let title = if private {
                    None
                } else {
                    let trimmed = title.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                };
                let (url, site) = if private {
                    (None, None)
                } else {
                    match page {
                        Some(page) => (
                            page.url.filter(|value| !value.trim().is_empty()),
                            page.site.filter(|value| !value.trim().is_empty()),
                        ),
                        None => (None, None),
                    }
                };
                if app.title == title && app.url == url && app.site == site {
                    return;
                }
                app.title.clone_from(&title);
                app.url.clone_from(&url);
                app.site.clone_from(&site);
                let late = late_since_ms.filter(|_| {
                    self.open.as_ref().is_some_and(|open| open.app_id == app_id && open.ticket_key.is_none())
                });
                if let Some(since) = late
                    && let Some(open) = self.open.as_mut()
                {
                    if since.min(now) - open.started >= self.min_span_ms {
                        // Another page was showing before this one.
                        self.close_open_at(since.min(now));
                        self.start_open(since.min(now));
                        return;
                    }
                    // Rules see the whole stretch: a site that turns out to
                    // be ignored drops it.
                    open.title = title;
                    open.url = url;
                    open.site = site;
                    // A new generation replaces the row already stored.
                    self.open_generation = self.open_generation.wrapping_add(1);
                    open.generation = self.open_generation;
                    self.last_native = self.open_snapshot();
                    self.drop_blocked_open(now);
                    return;
                }
                self.close_open_at(now);
                self.start_open(now);
            }
            ActivityEvent::NoActiveWindow => {
                self.close_open_at(now);
                self.last_app = None;
                self.own_frontmost = None;
                self.deferred_own = None;
                self.last_native = None;
            }
            ActivityEvent::WatcherFailed { message } => {
                tracing::warn!("activity watcher failed: {message}");
                self.fail_safe(now);
            }
            ActivityEvent::Paused(reason) => {
                if self.pause_reasons.is_empty() {
                    self.close_open_at(now);
                    self.last_native = None;
                }
                self.pause_reasons.insert(reason);
            }
            ActivityEvent::Resumed(reason) => {
                let removed = self.pause_reasons.remove(&reason);
                if removed && self.pause_reasons.is_empty() {
                    self.start_open(now);
                }
            }
        }
    }

    fn tick(&mut self, now: i64, idle: IdleState) {
        if self.paused() || self.failed_safe {
            return;
        }
        let idle_seconds = match idle {
            IdleState::Seconds(seconds) => seconds,
            // MIT-SCREEN-SAVER is missing or the session has no idle source:
            // idle pause is unavailable (reported in status), not silently
            // replaced by some guessed threshold.
            IdleState::Unavailable => return,
            // Keep the prior idle state on a transient read failure.
            IdleState::TransientError => return,
        };
        let idle_ms = i64::try_from(idle_seconds)
            .ok()
            .and_then(|seconds| seconds.checked_mul(1_000))
            .unwrap_or(i64::MAX);
        if !self.idle_paused && idle_ms >= self.idle_threshold_ms {
            // Trim the idle time beyond the threshold off the open span.
            let excess = idle_ms.saturating_sub(self.idle_threshold_ms);
            let end = now.saturating_sub(excess);
            self.close_open_at(end);
            self.idle_paused = true;
        } else if self.idle_paused && idle_ms < IDLE_RESUME_MS {
            self.idle_paused = false;
            self.start_open(now);
        }
    }

    fn finish(&mut self, now: i64) {
        self.close_open_at(now);
    }

    fn fail_safe(&mut self, at: i64) {
        if self.failed_safe {
            return;
        }
        self.close_open_at(at);
        self.failed_safe = true;
    }

    fn span_allowed(&self, span: &NewActivitySpan) -> bool {
        let title = span.title.as_deref().or(span.ticket_summary.as_deref()).unwrap_or("");
        self.allowed(&span.app_id, title, span.site.as_deref())
    }

    fn set_rules(&mut self, rules: Vec<ActivityRule>, now: i64) {
        self.rules = rules;
        self.retain_allowed_pending();
        self.drop_blocked_open(now);
    }

    /// Applies browser tracking toggles to queued and open spans at once, the
    /// same way a rules change does: pending spans for a disabled browser are
    /// dropped and its open span is closed without being stored.
    fn set_disabled_browsers(&mut self, disabled: Vec<String>, now: i64) {
        self.set_disabled_browser_keys(disabled_browser_keys(&disabled), now);
    }

    fn set_disabled_browser_keys(&mut self, keys: BTreeSet<String>, now: i64) {
        if self.disabled_browsers == keys {
            return;
        }
        self.disabled_browsers = keys;
        self.retain_allowed_pending();
        self.drop_blocked_open(now);
    }

    fn set_idle_pause_minutes(&mut self, minutes: u32) {
        self.idle_threshold_ms = i64::from(minutes.max(1)) * 60_000;
    }

    fn retain_allowed_pending(&mut self) {
        let rules = &self.rules;
        let disabled = &self.disabled_browsers;
        self.pending.retain(|span| {
            if browser_disabled(disabled, &span.app_id) {
                return false;
            }
            let title = span.title.as_deref().or(span.ticket_summary.as_deref()).unwrap_or("");
            activity_allowed_with_site(rules, &span.app_id, title, span.site.as_deref())
        });
    }

    fn drop_blocked_open(&mut self, now: i64) {
        let blocked = self.open.as_ref().is_some_and(|open| {
            let title = open.title.as_deref().or(open.ticket_summary.as_deref()).unwrap_or("");
            !self.allowed(&open.app_id, title, open.site.as_deref())
        });
        if blocked {
            self.open = None;
        }
        if self.last_native.as_ref().is_some_and(|info| !self.open_info_allowed(info)) {
            self.last_native = None;
        }
        if self.open.is_none() && !self.paused() && !self.idle_paused && !self.failed_safe {
            self.start_open(now);
        }
    }

    fn set_context(&mut self, context: Option<ActivityContext>, now: i64) {
        if self.context == context {
            return;
        }
        self.context = context;
        if self.own_frontmost.is_some() {
            self.close_open_at(now);
            self.start_open(now);
        }
    }

    fn delete_range(&mut self, from: i64, to: i64, now: i64) {
        self.pending.retain(|span| !(span.ended > from && span.started < to));
        if self.open.as_ref().is_some_and(|open| open.started < to && now > from) {
            self.open = None;
            self.start_open(now);
        }
    }

    fn open_snapshot(&self) -> Option<OpenInfo> {
        self.open.as_ref().map(|open| OpenInfo {
            generation: open.generation,
            started: open.started,
            app_id: open.app_id.clone(),
            app_name: open.app_name.clone(),
            title: open.title.clone(),
            url: open.url.clone(),
            site: open.site.clone(),
            ticket_key: open.ticket_key.clone(),
            ticket_summary: open.ticket_summary.clone(),
        })
    }

    /// Snapshot for the tray popover. The popover overlay keeps the previous
    /// app open; when Quay is frontmost without a ticket context (for example
    /// its main window), the recorder stops that span but the popover still
    /// shows the last allowed app rather than "Nothing tracked yet". Other
    /// stopped states (paused, idle, off, no window) clear.
    fn tray_snapshot(&self) -> Option<OpenInfo> {
        if self.open.is_some() {
            return self.open_snapshot();
        }
        if self.own_frontmost.is_some()
            && self.context.is_none()
            && !self.paused()
            && !self.idle_paused
            && !self.failed_safe
        {
            return self.last_native.clone().filter(|info| self.open_info_allowed(info));
        }
        None
    }

    fn open_info_allowed(&self, info: &OpenInfo) -> bool {
        let title = info.title.as_deref().unwrap_or("");
        self.allowed(&info.app_id, title, info.site.as_deref())
    }

    fn pending_len(&self) -> usize {
        self.pending.len()
    }

    fn take_pending(&mut self) -> Vec<NewActivitySpan> {
        self.pending.drain(..).collect()
    }
}

/// Writes completed spans and reports whether any row was stored. On failure
/// the spans go back into the bounded pending buffer to retry next flush.
fn flush(store: &Store, core: &mut RecorderCore) -> bool {
    let spans = core.take_pending();
    if spans.is_empty() {
        return false;
    }
    match store.insert_activity_spans(&spans) {
        Ok(()) => true,
        Err(error) => {
            tracing::warn!("could not save activity spans: {error}");
            core.restore_pending(spans);
            false
        }
    }
}

/// Keeps one stored row for the open span so today's activity appears in the
/// day view while it is still being recorded. When the open span closes, the
/// snapshot row is removed and the final span is flushed (or dropped if it was
/// shorter than the minimum).
fn sync_open_snapshot(
    store: &Store,
    core: &mut RecorderCore,
    tracked: &mut Option<(u64, i64)>,
    now: i64,
) -> bool {
    let mut changed = false;
    let current = core.open_snapshot();
    if let Some((generation, row_id)) = *tracked {
        let same = current.as_ref().is_some_and(|info| info.generation == generation);
        if !same {
            if let Err(error) = store.delete_activity_span(row_id) {
                tracing::warn!("could not remove activity snapshot: {error}");
                return changed;
            }
            *tracked = None;
            changed = true;
            changed |= flush(store, core);
        }
    }
    let Some(info) = current else { return changed };
    match *tracked {
        Some((generation, row_id)) if generation == info.generation => {
            let ended = now.max(info.started.saturating_add(1));
            match store.update_activity_span_end(row_id, ended) {
                Ok(()) => changed = true,
                Err(error) => tracing::warn!("could not update activity snapshot: {error}"),
            }
        }
        Some(_) => {
            // Never insert a second snapshot row while the old one is tracked.
        }
        None => {
            if now - info.started >= MIN_SPAN_MS {
                let span = NewActivitySpan {
                    started: info.started,
                    ended: now,
                    app_id: info.app_id,
                    app_name: info.app_name,
                    title: info.title,
                    url: info.url,
                    site: info.site,
                    ticket_key: info.ticket_key,
                    ticket_summary: info.ticket_summary,
                };
                if !core.span_allowed(&span) {
                    return changed;
                }
                match store.insert_activity_span(&span) {
                    Ok(id) if id > 0 => {
                        *tracked = Some((info.generation, id));
                        changed = true;
                    }
                    Ok(_) => {}
                    Err(error) => tracing::warn!("could not store activity snapshot: {error}"),
                }
            }
        }
    }
    changed
}

fn prune(store: &Store, retention_days: u32, now: i64) {
    let cutoff = now.saturating_sub(i64::from(retention_days) * DAY_MS);
    if let Err(error) = store.prune_activity_before(cutoff) {
        tracing::warn!("could not prune activity: {error}");
    }
}

enum Control {
    DeleteRange { from: i64, to: i64, reply: tokio::sync::oneshot::Sender<()> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct ShortcutRegistration {
    desired: Option<Shortcut>,
    registered: Option<Shortcut>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShortcutAction {
    None,
    Change { unregister: Option<Shortcut>, register: Option<Shortcut> },
}

fn plan_shortcut_change(
    state: ShortcutRegistration,
    desired: Option<Shortcut>,
    is_registered: impl Fn(Shortcut) -> bool,
) -> (ShortcutRegistration, ShortcutAction) {
    let mut registered = state.registered;
    if let Some(current) = registered
        && !is_registered(current)
    {
        registered = None;
    }
    if registered == desired {
        return (ShortcutRegistration { desired, registered }, ShortcutAction::None);
    }
    let unregister = registered.filter(|old| Some(*old) != desired);
    let register = desired.filter(|next| Some(*next) != registered);
    (ShortcutRegistration { desired, registered }, ShortcutAction::Change { unregister, register })
}

type SharedDisabledBrowsers = Arc<StdMutex<BTreeSet<String>>>;

fn latest_disabled_browsers(shared: &SharedDisabledBrowsers) -> BTreeSet<String> {
    shared.lock().unwrap_or_else(PoisonError::into_inner).clone()
}

struct ActiveRun {
    cancel: CancellationToken,
    control: mpsc::Sender<Control>,
    rules: watch::Sender<Option<Vec<ActivityRule>>>,
    browsers: watch::Sender<Vec<String>>,
    idle_pause: watch::Sender<u32>,
    context: watch::Sender<Option<ActivityContext>>,
    overlay: watch::Sender<bool>,
    done: watch::Receiver<bool>,
}

/// Persists settings first, then applies OS state. If applying fails, restores
/// the previous persisted settings and OS state.
fn save_settings_transaction<P, A>(
    previous: &TrackingSettings,
    next: &TrackingSettings,
    persist: P,
    apply: A,
) -> Result<(), String>
where
    P: Fn(&TrackingSettings) -> Result<(), String>,
    A: Fn(&TrackingSettings) -> Result<(), String>,
{
    persist(next)?;
    if let Err(error) = apply(next) {
        if let Err(rollback) = persist(previous) {
            tracing::warn!("could not roll back tracking settings: {rollback}");
        }
        if let Err(rollback) = apply(previous) {
            tracing::warn!("could not restore tracking OS state: {rollback}");
        }
        return Err(error);
    }
    Ok(())
}

/// Short-lived cache for restart-hint detection results.
#[derive(Debug, Default)]
struct RestartHintCache {
    entry: Option<(String, Instant, Vec<String>)>,
}

impl RestartHintCache {
    fn get(&self, key: &str, now: Instant, ttl: Duration) -> Option<Vec<String>> {
        self.entry.as_ref().and_then(|(cached_key, at, ids)| {
            (cached_key == key && now.saturating_duration_since(*at) < ttl).then(|| ids.clone())
        })
    }

    fn set(&mut self, key: String, now: Instant, ids: Vec<String>) {
        self.entry = Some((key, now, ids));
    }
}

fn restart_probe_targets(
    browsers: &[InstalledBrowser],
    disabled: &[String],
    read_sites: bool,
    recording: bool,
) -> Vec<InstalledBrowser> {
    if !read_sites || !recording {
        return Vec::new();
    }
    let disabled: BTreeSet<String> = disabled.iter().map(|id| id.trim().to_ascii_lowercase()).collect();
    browsers
        .iter()
        .filter(|browser| {
            browser.kind == BrowserKind::Firefox && !disabled.contains(&browser.app_id.to_ascii_lowercase())
        })
        .cloned()
        .collect()
}

fn restart_probe_key(targets: &[InstalledBrowser]) -> String {
    let mut parts: Vec<String> =
        targets.iter().map(|b| format!("{}:{}", b.app_id.to_ascii_lowercase(), b.name)).collect();
    parts.sort();
    parts.join("\u{001f}")
}

fn stale_ownership_restore_now(settings: &TrackingSettings, supported: bool) -> bool {
    !settings.read_browser_sites || settings.mode != TrackingMode::Automatic || !supported
}

/// Owns tracking settings, the running recorder task and the global shortcut.
pub struct TrackingRuntime {
    store: Store,
    supervisor: Supervisor,
    watcher: Arc<ActivityWatcher>,
    settings: StdMutex<TrackingSettings>,
    on_demand_recording: StdMutex<bool>,
    active: StdMutex<Option<ActiveRun>>,
    context: StdMutex<Option<ActivityContext>>,
    popover_overlay: AtomicBool,
    run_lock: Arc<tokio::sync::Mutex<()>>,
    save_lock: tokio::sync::Mutex<()>,
    retired: StdMutex<Vec<watch::Receiver<bool>>>,
    shortcut: StdMutex<ShortcutRegistration>,
    retention_days: Arc<AtomicU32>,
    disabled_browsers: SharedDisabledBrowsers,
    browser_cache: StdMutex<Option<Vec<InstalledBrowser>>>,
    browser_lock: tokio::sync::Mutex<()>,
    restart_cache: StdMutex<RestartHintCache>,
    current: Arc<StdMutex<CurrentSlot>>,
    generation: AtomicU64,
    #[cfg(test)]
    test_event_sink: StdMutex<Option<Arc<EventSink>>>,
    #[cfg(test)]
    last_recorder_watcher: StdMutex<Option<Arc<ActivityWatcher>>>,
}

impl std::fmt::Debug for TrackingRuntime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TrackingRuntime").field("settings", &self.settings().mode).finish_non_exhaustive()
    }
}

impl TrackingRuntime {
    #[must_use]
    pub fn new(store: Store, supervisor: Supervisor) -> Self {
        let settings = load_settings(&store);
        let stale_owned: bool = store.get_kv(SETTINGS_SCOPE, KEY_A11Y_OWNED).ok().flatten().unwrap_or(false);
        let watcher = Arc::new(ActivityWatcher::new());
        let marker_store = store.clone();
        watcher.set_a11y_ownership_listener(Arc::new(move |owned| {
            marker_store
                .set_kv(SETTINGS_SCOPE, KEY_A11Y_OWNED, &owned)
                .map_err(|error| {
                    tracing::warn!("could not save accessibility ownership marker: {error}");
                    error
                })
                .is_ok()
        }));
        watcher.set_read_browser_sites(settings.read_browser_sites);
        watcher.set_disabled_browsers(&settings.disabled_browsers);
        if stale_owned {
            watcher.restore_stale_a11y_ownership(stale_ownership_restore_now(&settings, watcher.supported()));
        }
        let disabled_browsers = Arc::new(StdMutex::new(disabled_browser_keys(&settings.disabled_browsers)));
        let retention = Arc::new(AtomicU32::new(settings.retention_days));
        let _ =
            store.prune_activity_before(now_ms().saturating_sub(i64::from(settings.retention_days) * DAY_MS));
        let prune_store = store.clone();
        let prune_retention = retention.clone();
        // Cancelled by the root supervisor on shutdown.
        let prune_task = async move {
            loop {
                tokio::time::sleep(DAILY_PRUNE).await;
                let days = prune_retention.load(Ordering::Relaxed);
                prune(&prune_store, days, now_ms());
            }
        };
        supervisor.spawn("activity-retention", prune_task);
        Self {
            store,
            supervisor,
            watcher,
            settings: StdMutex::new(settings),
            on_demand_recording: StdMutex::new(false),
            active: StdMutex::new(None),
            context: StdMutex::new(None),
            popover_overlay: AtomicBool::new(false),
            run_lock: Arc::new(tokio::sync::Mutex::new(())),
            save_lock: tokio::sync::Mutex::new(()),
            retired: StdMutex::new(Vec::new()),
            shortcut: StdMutex::new(ShortcutRegistration::default()),
            retention_days: retention,
            disabled_browsers,
            browser_cache: StdMutex::new(None),
            browser_lock: tokio::sync::Mutex::new(()),
            restart_cache: StdMutex::new(RestartHintCache::default()),
            current: Arc::new(StdMutex::new(CurrentSlot::default())),
            generation: AtomicU64::new(0),
            #[cfg(test)]
            test_event_sink: StdMutex::new(None),
            #[cfg(test)]
            last_recorder_watcher: StdMutex::new(None),
        }
    }

    #[must_use]
    pub fn watcher(&self) -> &ActivityWatcher {
        self.watcher.as_ref()
    }

    #[must_use]
    pub fn settings(&self) -> TrackingSettings {
        self.settings.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    #[must_use]
    pub fn status(&self) -> TrackingStatus {
        let settings = self.settings();
        let supported = self.watcher.supported();
        let on_demand = *self.on_demand_recording.lock().unwrap_or_else(PoisonError::into_inner);
        TrackingStatus {
            mode: settings.mode,
            recording: recording_for(settings.mode, supported, on_demand),
            supported,
            accessibility: self.watcher.accessibility_permission().into(),
            idle_pause: Some(self.watcher.idle_state().into()),
        }
    }

    /// The app and window currently being recorded, for the tray popover.
    #[must_use]
    pub fn current_activity(&self) -> Option<CurrentActivity> {
        self.current.lock().unwrap_or_else(PoisonError::into_inner).activity.clone()
    }

    /// Installed browsers for Settings › Browsers. Discovery hops to the main
    /// thread once (NSWorkspace is not documented as thread-safe on macOS) and
    /// is cached until `refresh`. Capability tags and Linux restart hints are
    /// recomputed from the current settings on every read.
    pub async fn installed_browsers<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        refresh: bool,
    ) -> Vec<InstalledBrowserInfo> {
        let _guard = self.browser_lock.lock().await;
        let cached = self.browser_cache.lock().unwrap_or_else(PoisonError::into_inner).clone();
        let browsers = if !refresh && let Some(cached) = cached {
            cached
        } else {
            let (tx, rx) = tokio::sync::oneshot::channel();
            if let Err(error) = app.run_on_main_thread(move || {
                let browsers = quay_platform::browsers::installed_browsers();
                let _ = tx.send(browsers);
            }) {
                tracing::warn!("could not schedule browser discovery on the main thread: {error}");
                return self.browser_infos(cached.unwrap_or_default()).await;
            }
            match rx.await {
                Ok(browsers) => {
                    *self.browser_cache.lock().unwrap_or_else(PoisonError::into_inner) =
                        Some(browsers.clone());
                    browsers
                }
                Err(_) => {
                    tracing::warn!("browser discovery did not return from the main thread");
                    return self.browser_infos(cached.unwrap_or_default()).await;
                }
            }
        };
        self.browser_infos(browsers).await
    }

    async fn browser_infos(&self, browsers: Vec<InstalledBrowser>) -> Vec<InstalledBrowserInfo> {
        let settings = self.settings();
        let platform = current_capability_platform();
        let read_sites = settings.read_browser_sites;
        let read_history = settings.read_chromium_history;
        let targets = if platform == CapabilityPlatform::Linux {
            restart_probe_targets(&browsers, &settings.disabled_browsers, read_sites, self.should_record())
        } else {
            Vec::new()
        };
        let restart_ids: BTreeSet<String> = if targets.is_empty() {
            BTreeSet::new()
        } else {
            let key = restart_probe_key(&targets);
            let now = Instant::now();
            let cached = self.restart_cache.lock().unwrap_or_else(PoisonError::into_inner).get(
                &key,
                now,
                RESTART_HINTS_TTL,
            );
            let ids = if let Some(ids) = cached {
                ids
            } else {
                let probe = targets;
                // AT-SPI lookups are blocking D-Bus calls with a 300 ms
                // internal deadline; also bound the awaited blocking task.
                let ids = match tokio::time::timeout(
                    RESTART_PROBE_TIMEOUT,
                    tokio::task::spawn_blocking(move || {
                        quay_platform::browsers::browsers_needing_restart(&probe)
                    }),
                )
                .await
                {
                    Ok(Ok(ids)) => ids,
                    _ => Vec::new(),
                };
                self.restart_cache.lock().unwrap_or_else(PoisonError::into_inner).set(
                    key,
                    Instant::now(),
                    ids.clone(),
                );
                ids
            };
            ids.into_iter().map(|id| id.to_ascii_lowercase()).collect()
        };
        let mut list: Vec<InstalledBrowserInfo> = browsers
            .into_iter()
            .map(|browser| {
                let needs_restart = restart_ids.contains(&browser.app_id.to_ascii_lowercase());
                browser_info_with(browser, platform, read_sites, read_history, needs_restart)
            })
            .collect();
        list.sort_by(|a, b| {
            a.name
                .to_ascii_lowercase()
                .cmp(&b.name.to_ascii_lowercase())
                .then_with(|| a.app_id.cmp(&b.app_id))
        });
        list
    }

    #[cfg(test)]
    fn inject_test_event(&self, event: ActivityEvent) {
        let sink = self
            .test_event_sink
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
            .expect("recorder is running");
        sink.push(event);
    }

    fn next_generation(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::SeqCst).wrapping_add(1)
    }

    fn clear_current(&self) {
        let generation = self.next_generation();
        let mut slot = self.current.lock().unwrap_or_else(PoisonError::into_inner);
        slot.generation = generation;
        slot.activity = None;
    }

    fn should_record(&self) -> bool {
        let settings = self.settings();
        // Unit tests drive the recorder through `inject_test_event`, so they
        // don't depend on the machine having a display (headless Linux CI).
        if !cfg!(test) && !self.watcher.supported() {
            return false;
        }
        match settings.mode {
            TrackingMode::Automatic => true,
            TrackingMode::OnDemand => {
                *self.on_demand_recording.lock().unwrap_or_else(PoisonError::into_inner)
            }
            TrackingMode::Off => false,
        }
    }

    /// Applies saved settings at startup: registers the shortcut if needed,
    /// prunes old activity and starts recording when the mode asks for it.
    pub fn activate_from_saved<R: Runtime>(&self, app: &AppHandle<R>) {
        let settings = self.settings();
        prune(&self.store, settings.retention_days, now_ms());
        if let Err(error) = self.apply_shortcut(app, &settings) {
            tracing::warn!("could not register the tracking shortcut: {error}");
        }
        self.reconfigure(app);
    }

    /// Saves validated settings, updates the shortcut and watcher, and emits
    /// the returned settings and status. The whole save is serialised, and
    /// settings persist before OS state changes; any failure rolls back.
    pub async fn save_settings<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        incoming: TrackingSettings,
    ) -> Result<TrackingSettings, String> {
        let _save_guard = self.save_lock.lock().await;
        self.save_settings_locked(app, incoming).await
    }

    /// Changes only the mode, re-reading the latest saved settings inside the
    /// save lock so a stale snapshot cannot overwrite other settings.
    pub async fn set_mode<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        mode: TrackingMode,
    ) -> Result<TrackingSettings, String> {
        let _save_guard = self.save_lock.lock().await;
        let mut settings = self.settings();
        settings.mode = mode;
        self.save_settings_locked(app, settings).await
    }

    /// Changes only the disabled browser ids, re-reading the latest saved
    /// settings inside the save lock so stale snapshots cannot overwrite
    /// other fields or re-enable recording.
    pub async fn set_disabled_browsers<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        browsers: Vec<String>,
    ) -> Result<TrackingSettings, String> {
        let _save_guard = self.save_lock.lock().await;
        let mut settings = self.settings();
        settings.disabled_browsers = browsers;
        self.save_settings_locked(app, settings).await
    }

    /// Changes only the Linux browser address-reading switch, re-reading the
    /// latest saved settings inside the save lock.
    pub async fn set_read_browser_sites<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        enabled: bool,
    ) -> Result<TrackingSettings, String> {
        let _save_guard = self.save_lock.lock().await;
        let mut settings = self.settings();
        settings.read_browser_sites = enabled;
        self.save_settings_locked(app, settings).await
    }

    /// Changes only the Linux Chromium history switch, re-reading the latest
    /// saved settings inside the save lock.
    pub async fn set_read_chromium_history<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        enabled: bool,
    ) -> Result<TrackingSettings, String> {
        let _save_guard = self.save_lock.lock().await;
        let mut settings = self.settings();
        settings.read_chromium_history = enabled;
        self.save_settings_locked(app, settings).await
    }

    async fn save_settings_locked<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        incoming: TrackingSettings,
    ) -> Result<TrackingSettings, String> {
        let normalised = normalise_settings(incoming)?;
        let previous = self.settings();
        let was_recording = self.should_record();
        // Persist first, then apply OS state, rolling both back on failure.
        save_settings_transaction(
            &previous,
            &normalised,
            |settings| {
                self.store
                    .set_kv(SETTINGS_SCOPE, KEY_TRACKING, settings)
                    .map_err(|error| format!("could not save settings: {error}"))
            },
            |settings| self.apply_shortcut(app, settings),
        )?;
        *self.settings.lock().unwrap_or_else(PoisonError::into_inner) = normalised.clone();
        *self.disabled_browsers.lock().unwrap_or_else(PoisonError::into_inner) =
            disabled_browser_keys(&normalised.disabled_browsers);
        self.watcher.set_read_browser_sites(normalised.read_browser_sites);
        self.watcher.set_read_chromium_history(normalised.read_chromium_history);
        self.watcher.set_disabled_browsers(&normalised.disabled_browsers);
        self.retention_days.store(normalised.retention_days, Ordering::Relaxed);
        if normalised.retention_days < previous.retention_days {
            prune(&self.store, normalised.retention_days, now_ms());
        }
        if normalised.mode != TrackingMode::OnDemand || previous.mode != TrackingMode::OnDemand {
            // Entering or leaving On demand always starts with recording off.
            *self.on_demand_recording.lock().unwrap_or_else(PoisonError::into_inner) = false;
        }
        // Apply to the running recorder before any restart or stop so old
        // pending/open spans see the new set; RecorderState::drop also reads
        // the shared set at flush time.
        if let Some(run) = self.active.lock().unwrap_or_else(PoisonError::into_inner).as_ref() {
            if previous.disabled_browsers != normalised.disabled_browsers {
                run.browsers.send_replace(normalised.disabled_browsers.clone());
            }
            if previous.idle_pause_minutes != normalised.idle_pause_minutes {
                run.idle_pause.send_replace(normalised.idle_pause_minutes);
            }
        }
        let recording = self.should_record();
        if recording != was_recording {
            if recording {
                self.start_recorder(app.clone());
            } else {
                self.stop_recorder();
            }
        }
        self.emit_status(app);
        Ok(normalised)
    }

    /// Turns recording on or off for On demand mode.
    pub fn set_recording<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        recording: bool,
    ) -> Result<TrackingStatus, String> {
        if self.settings().mode != TrackingMode::OnDemand {
            return Err("Switch tracking to On demand first".into());
        }
        let changed = {
            let mut value = self.on_demand_recording.lock().unwrap_or_else(PoisonError::into_inner);
            let changed = *value != recording;
            *value = recording;
            changed
        };
        if changed {
            self.reconfigure(app);
            self.emit_status(app);
        }
        Ok(self.status())
    }

    /// Global shortcut toggles On demand recording.
    pub fn toggle_on_demand<R: Runtime>(&self, app: &AppHandle<R>) -> Result<TrackingStatus, String> {
        let current = self.status().recording;
        self.set_recording(app, !current)
    }

    /// Re-reads rules and passes them to the active recorder. On a store
    /// error the previous rules stay in force.
    pub fn reload_rules(&self) {
        let rules = match self.store.activity_rules() {
            Ok(rules) => rules,
            Err(error) => {
                tracing::warn!("could not reload activity rules; keeping previous rules: {error}");
                return;
            }
        };
        if let Some(run) = self.active.lock().unwrap_or_else(PoisonError::into_inner).as_ref() {
            run.rules.send_replace(Some(rules));
        }
    }

    /// Updates what Quay is showing so its ticket time is recorded instead of
    /// Quay as a plain app. Passing `None` clears the context.
    pub fn set_context(&self, context: Option<ActivityContext>) {
        *self.context.lock().unwrap_or_else(PoisonError::into_inner) = context.clone();
        if let Some(run) = self.active.lock().unwrap_or_else(PoisonError::into_inner).as_ref() {
            run.context.send_replace(context);
        }
    }

    /// Current ticket context reported by the interface.
    #[must_use]
    pub fn context(&self) -> Option<ActivityContext> {
        self.context.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// Marks the tray popover as an overlay over the previously active app.
    /// While it is visible, Quay's own activation does not close that app's
    /// span; hiding the popover reconciles the deferred own-frontmost state.
    pub fn set_popover_overlay(&self, active: bool) {
        self.popover_overlay.store(active, Ordering::Relaxed);
        if let Some(run) = self.active.lock().unwrap_or_else(PoisonError::into_inner).as_ref() {
            run.overlay.send_replace(active);
        }
    }

    /// Removes activity for one local day, including buffered spans in the
    /// active recorder so they aren't written back. Any stopped recorder is
    /// flushed before the database delete runs.
    pub async fn delete_day(&self, from: i64, to: i64) -> Result<(), String> {
        let _save_guard = self.save_lock.lock().await;
        let active = {
            let guard = self.active.lock().unwrap_or_else(PoisonError::into_inner);
            guard.as_ref().map(|run| (run.control.clone(), run.cancel.clone(), run.done.clone()))
        };
        if let Some((control, cancel, done)) = active {
            let (reply, rx) = tokio::sync::oneshot::channel();
            if control.send(Control::DeleteRange { from, to, reply }).await.is_ok() && rx.await.is_ok() {
                return Ok(());
            }
            cancel.cancel();
            wait_recorder_done(done).await;
        }
        let retired: Vec<_> = {
            let mut guard = self.retired.lock().unwrap_or_else(PoisonError::into_inner);
            guard.retain(|done| !*done.borrow());
            guard.clone()
        };
        for done in retired {
            wait_recorder_done(done).await;
        }
        self.retired.lock().unwrap_or_else(PoisonError::into_inner).retain(|done| !*done.borrow());
        self.store.delete_activity_day(from, to).map(|_| ()).map_err(|error| error.to_string())
    }

    fn emit_status<R: Runtime>(&self, app: &AppHandle<R>) {
        let event = TrackingStatusChanged { status: self.status() };
        if let Err(error) = tauri_specta::Event::emit(&event, app) {
            tracing::debug!("emit tracking status failed: {error}");
        }
    }

    fn register_shortcut<R: Runtime>(app: &AppHandle<R>, shortcut: Shortcut) -> Result<(), String> {
        app.global_shortcut()
            .on_shortcut(shortcut, |app: &AppHandle<R>, _shortcut: &Shortcut, event| {
                if event.state != ShortcutState::Pressed {
                    return;
                }
                let state = app.state::<crate::state::AppState>();
                if let Err(error) = state.tracking.toggle_on_demand(app) {
                    tracing::warn!("could not toggle tracking from the shortcut: {error}");
                }
            })
            .map_err(|error| format!("that shortcut isn't available ({error})"))
    }

    fn apply_shortcut<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        settings: &TrackingSettings,
    ) -> Result<(), String> {
        let desired = if settings.mode == TrackingMode::OnDemand {
            Some(parse_shortcut(&settings.shortcut, platform_shortcut_style())?.shortcut())
        } else {
            None
        };
        let mut guard = self.shortcut.lock().unwrap_or_else(PoisonError::into_inner);
        let state = *guard;
        let (planned, action) =
            plan_shortcut_change(state, desired, |shortcut| app.global_shortcut().is_registered(shortcut));
        let ShortcutAction::Change { unregister, register } = action else {
            *guard = planned;
            return Ok(());
        };
        let previous = planned.registered;
        if let Some(old) = unregister {
            if let Err(error) = app.global_shortcut().unregister(old) {
                tracing::debug!("could not unregister previous tracking shortcut: {error}");
            }
            if app.global_shortcut().is_registered(old) {
                *guard = ShortcutRegistration { desired, registered: Some(old) };
                return Err("could not change the shortcut".into());
            }
        }
        if let Some(next) = register {
            match Self::register_shortcut(app, next) {
                Ok(()) => {
                    *guard = ShortcutRegistration { desired, registered: Some(next) };
                    Ok(())
                }
                Err(error) => {
                    let restored = match previous {
                        Some(old) if Some(old) != Some(next) => match Self::register_shortcut(app, old) {
                            Ok(()) => Some(old),
                            Err(restore_error) => {
                                tracing::warn!("could not restore tracking shortcut: {restore_error}");
                                None
                            }
                        },
                        _ => None,
                    };
                    *guard = ShortcutRegistration { desired, registered: restored };
                    Err(error)
                }
            }
        } else {
            *guard = ShortcutRegistration { desired, registered: None };
            Ok(())
        }
    }

    fn reconfigure<R: Runtime>(&self, app: &AppHandle<R>) {
        if self.should_record() {
            self.start_recorder(app.clone());
        } else {
            self.stop_recorder();
        }
    }

    fn stop_recorder(&self) {
        let mut active = self.active.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(run) = active.take() {
            run.cancel.cancel();
            self.retired.lock().unwrap_or_else(PoisonError::into_inner).push(run.done);
        }
        self.clear_current();
        #[cfg(test)]
        {
            *self.test_event_sink.lock().unwrap_or_else(PoisonError::into_inner) = None;
        }
    }

    fn start_recorder<R: Runtime>(&self, app: AppHandle<R>) {
        self.stop_recorder();
        let settings = self.settings();
        let cancel = CancellationToken::new();
        let (control_tx, control_rx) = mpsc::channel(16);
        let (rules_tx, rules_rx) = watch::channel(None);
        let (browsers_tx, browsers_rx) = watch::channel(settings.disabled_browsers.clone());
        let (idle_pause_tx, idle_pause_rx) = watch::channel(settings.idle_pause_minutes);
        let (context_tx, context_rx) = watch::channel(self.context());
        let overlay = self.popover_overlay.load(Ordering::Relaxed);
        let (overlay_tx, overlay_rx) = watch::channel(overlay);
        let (done_tx, done_rx) = watch::channel(false);
        let generation = self.next_generation();
        {
            let mut slot = self.current.lock().unwrap_or_else(PoisonError::into_inner);
            slot.generation = generation;
            slot.activity = None;
        }
        let current = self.current.clone();
        let publish_current: PublishCurrent = Arc::new(move |generation: u64, info: Option<OpenInfo>| {
            let next = info.map(CurrentActivity::from);
            current.lock().unwrap_or_else(PoisonError::into_inner).publish(generation, next);
        });
        {
            let mut active = self.active.lock().unwrap_or_else(PoisonError::into_inner);
            *active = Some(ActiveRun {
                cancel: cancel.clone(),
                control: control_tx,
                rules: rules_tx,
                browsers: browsers_tx,
                idle_pause: idle_pause_tx,
                context: context_tx,
                overlay: overlay_tx,
                done: done_rx,
            });
        }
        let own_app_id = app.config().identifier.clone();
        let store = self.store.clone();
        let shared_disabled = self.disabled_browsers.clone();
        let run_lock = self.run_lock.clone();
        let idle_watcher = Arc::new(ActivityWatcher::new());
        let idle_state: Arc<dyn Fn() -> IdleState + Send + Sync> =
            Arc::new(move || idle_watcher.idle_state());
        let clock: Arc<dyn Fn() -> i64 + Send + Sync> = Arc::new(now_ms);
        let (wake_tx, wake_rx) = mpsc::channel(1);
        let sink = Arc::new(EventSink::new(wake_tx, clock.clone()));
        #[cfg(test)]
        {
            *self.test_event_sink.lock().unwrap_or_else(PoisonError::into_inner) = Some(sink.clone());
        }
        // The recorder uses the runtime's one watcher so the saved setting,
        // disabled browsers and desktop-flag session stay in sync. Unit tests
        // skip starting platform observers but still pass that same watcher.
        self.watcher.set_read_browser_sites(settings.read_browser_sites);
        self.watcher.set_read_chromium_history(settings.read_chromium_history);
        self.watcher.set_disabled_browsers(&settings.disabled_browsers);
        #[cfg(test)]
        {
            *self.last_recorder_watcher.lock().unwrap_or_else(PoisonError::into_inner) =
                Some(self.watcher.clone());
        }
        let watcher = Some(self.watcher.clone());
        let emit_changed: Arc<dyn Fn() + Send + Sync> = {
            let app = app.clone();
            Arc::new(move || emit_activity_changed(&app))
        };
        let task = async move {
            let _guard = run_lock.lock().await;
            let _done = DoneSignal(done_tx);
            if cancel.is_cancelled() {
                return;
            }
            run_recorder_task(RecorderTask {
                store,
                settings,
                cancel,
                control_rx,
                rules_rx,
                browsers_rx,
                idle_pause_rx,
                shared_disabled,
                context_rx,
                overlay_rx,
                own_app_id,
                sink,
                wake_rx,
                idle_state,
                emit_changed,
                watcher,
                tick: RECORDER_TICK,
                clock,
                generation,
                publish_current: Some(publish_current),
            })
            .await;
        };
        self.supervisor.spawn("activity-recorder", task);
    }
}

type PublishCurrent = Arc<dyn Fn(u64, Option<OpenInfo>) + Send + Sync>;

struct DoneSignal(watch::Sender<bool>);

impl Drop for DoneSignal {
    fn drop(&mut self) {
        let _ = self.0.send_replace(true);
    }
}

async fn wait_recorder_done(mut done: watch::Receiver<bool>) {
    while !*done.borrow() {
        if done.changed().await.is_err() {
            break;
        }
    }
}

struct RecorderTask {
    store: Store,
    settings: TrackingSettings,
    cancel: CancellationToken,
    control_rx: mpsc::Receiver<Control>,
    rules_rx: watch::Receiver<Option<Vec<ActivityRule>>>,
    browsers_rx: watch::Receiver<Vec<String>>,
    idle_pause_rx: watch::Receiver<u32>,
    shared_disabled: SharedDisabledBrowsers,
    context_rx: watch::Receiver<Option<ActivityContext>>,
    overlay_rx: watch::Receiver<bool>,
    own_app_id: String,
    sink: Arc<EventSink>,
    wake_rx: mpsc::Receiver<()>,
    idle_state: Arc<dyn Fn() -> IdleState + Send + Sync>,
    emit_changed: Arc<dyn Fn() + Send + Sync>,
    watcher: Option<Arc<ActivityWatcher>>,
    tick: Duration,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    generation: u64,
    publish_current: Option<PublishCurrent>,
}

async fn run_recorder_task(task: RecorderTask) {
    let RecorderTask {
        store,
        settings,
        cancel,
        mut control_rx,
        mut rules_rx,
        mut browsers_rx,
        mut idle_pause_rx,
        shared_disabled,
        mut context_rx,
        mut overlay_rx,
        own_app_id,
        sink,
        mut wake_rx,
        idle_state,
        emit_changed,
        watcher,
        tick,
        clock,
        generation,
        publish_current,
    } = task;
    let rules = match store.activity_rules() {
        Ok(rules) => rules,
        Err(error) => {
            tracing::warn!("activity recording not started: could not load rules: {error}");
            return;
        }
    };
    prune(&store, settings.retention_days, (clock)());
    let session = if cfg!(test) {
        None
    } else if let Some(watcher) = &watcher {
        if watcher.supported() {
            let hook_sink = sink.clone();
            match watcher.start(Box::new(move |event| hook_sink.push(event))) {
                Ok(session) => Some(session),
                Err(error) => {
                    tracing::warn!("activity watcher could not start: {error}");
                    None
                }
            }
        } else {
            None
        }
    } else {
        None
    };
    let mut state = RecorderState {
        store: store.clone(),
        core: RecorderCore::new(rules, settings.idle_pause_minutes)
            .with_own_identity(std::process::id() as i32, &own_app_id)
            .with_disabled_browsers(settings.disabled_browsers.clone())
            .with_context(context_rx.borrow_and_update().clone())
            .with_overlay(*overlay_rx.borrow_and_update()),
        open_row: None,
        session,
        shared_disabled,
    };
    let initial_rules = {
        let value = rules_rx.borrow_and_update();
        value.clone()
    };
    if let Some(rules) = initial_rules {
        state.core.set_rules(rules, (clock)());
    }

    let mut interval = tokio::time::interval(tick);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    interval.tick().await;
    let mut last_flush = (clock)();
    let mut last_emit = (clock)();
    let mut dirty = false;
    let mut control_open = true;
    let mut rules_open = true;
    let mut browsers_open = true;
    let mut idle_pause_open = true;
    let mut context_open = true;
    let mut overlay_open = true;
    let mut wake_open = true;

    loop {
        tokio::select! {
            biased;
            () = cancel.cancelled() => break,
            control = control_rx.recv(), if control_open => {
                match control {
                    Some(Control::DeleteRange { from, to, reply }) => {
                        let now = (clock)();
                        state.core.delete_range(from, to, now);
                        match state.store.delete_activity_day(from, to) {
                            Ok(count) => dirty |= count > 0,
                            Err(error) => tracing::warn!("could not delete activity day: {error}"),
                        }
                        let _ = reply.send(());
                    }
                    None => control_open = false,
                }
            }
            changed = rules_rx.changed(), if rules_open => {
                match changed {
                    Ok(()) => {
                        let next = {
                            let value = rules_rx.borrow_and_update();
                            value.clone()
                        };
                        if let Some(rules) = next {
                            state.core.set_rules(rules, (clock)());
                        }
                    }
                    Err(_) => rules_open = false,
                }
            }
            changed = browsers_rx.changed(), if browsers_open => {
                match changed {
                    Ok(()) => {
                        let next = browsers_rx.borrow_and_update().clone();
                        state.core.set_disabled_browsers(next, (clock)());
                    }
                    Err(_) => browsers_open = false,
                }
            }
            changed = idle_pause_rx.changed(), if idle_pause_open => {
                match changed {
                    Ok(()) => {
                        let next = *idle_pause_rx.borrow_and_update();
                        state.core.set_idle_pause_minutes(next);
                    }
                    Err(_) => idle_pause_open = false,
                }
            }
            changed = context_rx.changed(), if context_open => {
                match changed {
                    Ok(()) => {
                        let next = context_rx.borrow_and_update().clone();
                        state.core.set_context(next, (clock)());
                    }
                    Err(_) => context_open = false,
                }
            }
            changed = overlay_rx.changed(), if overlay_open => {
                match changed {
                    Ok(()) => {
                        let next = *overlay_rx.borrow_and_update();
                        state.core.set_overlay(next, (clock)());
                    }
                    Err(_) => overlay_open = false,
                }
            }
            wake = wake_rx.recv(), if wake_open => {
                match wake {
                    Some(()) => {
                        let (events, overflowed_at) = sink.take_all();
                        for queued in events {
                            state.core.handle_event(queued.event, queued.at);
                        }
                        if let Some(at) = overflowed_at {
                            tracing::warn!("activity event queue overflowed; pausing recording");
                            state.core.fail_safe(at);
                        }
                    }
                    None => wake_open = false,
                }
            }
            _ = interval.tick() => {
                let now = (clock)();
                state.apply_latest_disabled(now);
                state.core.tick(now, idle_state());
                if state.core.pending_len() >= FLUSH_BATCH || now - last_flush >= FLUSH_INTERVAL_MS {
                    state.apply_latest_disabled(now);
                    dirty |= flush(&state.store, &mut state.core);
                    last_flush = now;
                }
            }
        }
        let now = (clock)();
        state.apply_latest_disabled(now);
        dirty |= sync_open_snapshot(&state.store, &mut state.core, &mut state.open_row, now);
        if let Some(publish) = &publish_current {
            publish(generation, state.core.tray_snapshot());
        }
        // Throttle UI refreshes while an open span is extended every second.
        if dirty && now - last_emit >= ACTIVITY_EMIT_INTERVAL_MS {
            emit_changed();
            last_emit = now;
            dirty = false;
        }
    }
    // Explicit drop runs RecorderState::drop (flush and stop watcher).
    drop(state);
    if let Some(publish) = &publish_current {
        publish(generation, None);
    }
}

#[must_use]
fn recording_for(mode: TrackingMode, supported: bool, on_demand: bool) -> bool {
    supported
        && match mode {
            TrackingMode::Automatic => true,
            TrackingMode::OnDemand => on_demand,
            TrackingMode::Off => false,
        }
}

/// Flushes and stops the watcher when the recorder task ends, including when
/// the app exits and the supervisor drops the future.
struct RecorderState {
    store: Store,
    core: RecorderCore,
    open_row: Option<(u64, i64)>,
    session: Option<ActivitySession>,
    shared_disabled: SharedDisabledBrowsers,
}

impl RecorderState {
    fn apply_latest_disabled(&mut self, now: i64) {
        let latest = latest_disabled_browsers(&self.shared_disabled);
        if latest != self.core.disabled_browsers {
            self.core.set_disabled_browser_keys(latest, now);
        }
    }
}

impl Drop for RecorderState {
    fn drop(&mut self) {
        if let Some((_, row_id)) = self.open_row.take() {
            let _ = self.store.delete_activity_span(row_id);
        }
        let now = now_ms();
        self.apply_latest_disabled(now);
        self.core.finish(now);
        flush(&self.store, &mut self.core);
        self.session.take();
    }
}

/// Local-day bounds `[start, end)` in epoch milliseconds. Each local midnight
/// is computed with the UTC offset in effect at that instant, so DST days are
/// 23 or 25 hours. Returns `None` unless `date` is `YYYY-MM-DD`.
pub fn local_day_bounds_ms(date: &str) -> Option<(i64, i64)> {
    let format = time::macros::format_description!("[year]-[month]-[day]");
    let parsed = time::Date::parse(date, &format).ok()?;
    let next = parsed.next_day()?;
    let start_utc = parsed.midnight().assume_utc().unix_timestamp();
    let end_utc = next.midnight().assume_utc().unix_timestamp();
    let start = quay_platform::local_midnight_unix_seconds(start_utc)?;
    let end = quay_platform::local_midnight_unix_seconds(end_utc)?;
    if end <= start {
        return None;
    }
    Some((start * 1_000, end * 1_000))
}

fn date_error() -> CommandError {
    CommandError::Invalid("Date must use the YYYY-MM-DD format".into())
}

fn emit_activity_changed<R: Runtime>(app: &AppHandle<R>) {
    let change = CacheChanged { activity: true, ..CacheChanged::default() };
    if let Err(error) = tauri_specta::Event::emit(&change, app) {
        tracing::debug!("emit activity changed failed: {error}");
    }
}

// ---------- Commands ----------

/// Current Settings › Timesheet › Tracking settings.
#[tauri::command]
pub fn tracking_settings(state: State<'_, crate::state::AppState>) -> CommandResult<TrackingSettings> {
    Ok(state.tracking.settings())
}

/// Saves tracking settings and returns the normalised values.
#[tauri::command]
pub async fn save_tracking_settings(
    app: AppHandle,
    state: State<'_, crate::state::AppState>,
    settings: TrackingSettings,
) -> CommandResult<TrackingSettings> {
    state.tracking.save_settings(&app, settings).await.map_err(CommandError::Invalid)
}

/// Mode, recording state, platform support and Accessibility permission.
#[tauri::command]
pub fn tracking_status(state: State<'_, crate::state::AppState>) -> CommandResult<TrackingStatus> {
    Ok(state.tracking.status())
}

/// Turns On demand recording on or off (header button or shortcut).
#[tauri::command]
pub async fn set_tracking_recording(
    app: AppHandle,
    state: State<'_, crate::state::AppState>,
    recording: bool,
) -> CommandResult<TrackingStatus> {
    state.tracking.set_recording(&app, recording).map_err(CommandError::Invalid)
}

/// Asks macOS for Accessibility access (window titles). Also opens the
/// Accessibility settings pane when access is still missing.
#[tauri::command]
pub fn request_activity_permission(
    app: AppHandle,
    state: State<'_, crate::state::AppState>,
) -> CommandResult<TrackingStatus> {
    let permission = state.tracking.watcher().request_accessibility();
    if permission != AccessibilityPermission::Allowed {
        let _ = state.tracking.watcher().open_accessibility_settings();
    }
    let status = state.tracking.status();
    let event = TrackingStatusChanged { status: status.clone() };
    let _ = tauri_specta::Event::emit(&event, &app);
    Ok(status)
}

/// Opens the Accessibility pane in System Settings.
#[tauri::command]
pub fn open_activity_settings(app: AppHandle, state: State<'_, crate::state::AppState>) -> CommandResult<()> {
    if let Err(error) = state.tracking.watcher().open_accessibility_settings() {
        return Err(CommandError::Invalid(error.to_string()));
    }
    let status = state.tracking.status();
    let event = TrackingStatusChanged { status };
    let _ = tauri_specta::Event::emit(&event, &app);
    Ok(())
}

/// Stored activity spans overlapping a local day (`YYYY-MM-DD`).
#[tauri::command]
pub async fn activity_spans(
    state: State<'_, crate::state::AppState>,
    date: String,
) -> CommandResult<Vec<ActivitySpan>> {
    let (from, to) = local_day_bounds_ms(&date).ok_or_else(date_error)?;
    state.db(move |store| store.activity_spans(from, to)).await
}

/// All Apps and sites rules.
#[tauri::command]
pub async fn activity_rules(state: State<'_, crate::state::AppState>) -> CommandResult<Vec<ActivityRule>> {
    state.db(|store| store.activity_rules()).await
}

/// Adds a rule (or updates the name of an identical one).
#[tauri::command]
pub async fn add_activity_rule(
    app: AppHandle,
    state: State<'_, crate::state::AppState>,
    rule: ActivityRuleDraft,
) -> CommandResult<ActivityRule> {
    let name = rule.name.trim().to_owned();
    let raw_value = rule.value.trim().to_owned();
    if name.is_empty() {
        return Err(CommandError::Invalid("Give the rule a name".into()));
    }
    if raw_value.is_empty() {
        return Err(CommandError::Invalid(match rule.kind {
            ActivityRuleKind::Site => "Enter a domain, like youtube.com".into(),
            ActivityRuleKind::App | ActivityRuleKind::Title => "Enter a bundle id or title text".into(),
        }));
    }
    let value = match rule.kind {
        ActivityRuleKind::Site => normalise_site(&raw_value).map_err(CommandError::Invalid)?,
        ActivityRuleKind::App | ActivityRuleKind::Title => raw_value,
    };
    if name.chars().count() > 120 || value.chars().count() > 200 {
        return Err(CommandError::Invalid("That rule is too long".into()));
    }
    let draft = ActivityRuleDraft { list: rule.list, kind: rule.kind, name, value };
    let saved = state.db(move |store| store.save_activity_rule(&draft, now_ms())).await?;
    state.tracking.reload_rules();
    emit_activity_changed(&app);
    Ok(saved)
}

/// Removes one rule. The interface offers Undo by adding it again.
#[tauri::command]
pub async fn remove_activity_rule(
    app: AppHandle,
    state: State<'_, crate::state::AppState>,
    id: i64,
) -> CommandResult<()> {
    state.db(move |store| store.delete_activity_rule(id)).await?;
    state.tracking.reload_rules();
    emit_activity_changed(&app);
    Ok(())
}

/// Apps seen in recorded activity, newest first, for rule suggestions.
#[tauri::command]
pub async fn activity_recent_apps(
    state: State<'_, crate::state::AppState>,
    limit: u32,
) -> CommandResult<Vec<RecentActivityApp>> {
    let limit = usize::try_from(limit.clamp(1, 20)).unwrap_or(10);
    state.db(move |store| store.recent_activity_apps(limit)).await
}

/// Sites seen in recorded browser activity, newest first, for site rule suggestions.
#[tauri::command]
pub async fn activity_recent_sites(
    state: State<'_, crate::state::AppState>,
    limit: u32,
) -> CommandResult<Vec<RecentActivitySite>> {
    let limit = usize::try_from(limit.clamp(1, 20)).unwrap_or(10);
    state.db(move |store| store.recent_activity_sites(limit)).await
}

fn valid_ticket_key(key: &str) -> bool {
    let Some((project, number)) = key.split_once('-') else {
        return false;
    };
    !project.is_empty()
        && project.len() <= 20
        && project.chars().next().is_some_and(|ch| ch.is_ascii_uppercase())
        && project.chars().all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == '_')
        && !number.is_empty()
        && number.len() <= 12
        && number.chars().all(|ch| ch.is_ascii_digit())
}

fn normalise_context(context: Option<ActivityContext>) -> Result<Option<ActivityContext>, String> {
    let Some(context) = context else {
        return Ok(None);
    };
    let ticket_key = context.ticket_key.trim().to_ascii_uppercase();
    if !valid_ticket_key(&ticket_key) {
        return Err("Enter a ticket key like HAL-482".into());
    }
    let summary = context.summary.trim().to_owned();
    if summary.chars().count() > 500 {
        return Err("That ticket summary is too long".into());
    }
    Ok(Some(ActivityContext { ticket_key, summary }))
}

/// Reports the ticket Quay is showing (or null on a non-ticket screen) so
/// time in Quay records that ticket instead of Quay as a plain app.
#[tauri::command]
pub fn set_activity_context(
    state: State<'_, crate::state::AppState>,
    context: Option<ActivityContext>,
) -> CommandResult<()> {
    let context = normalise_context(context).map_err(CommandError::Invalid)?;
    state.tracking.set_context(context);
    Ok(())
}

/// Clears the ticket context (safe to call from window hide/close paths).
#[tauri::command]
pub fn clear_activity_context(state: State<'_, crate::state::AppState>) -> CommandResult<()> {
    state.tracking.set_context(None);
    Ok(())
}

/// Installed browsers for Settings › Browsers. `refresh` rescans instead of
/// returning the cached list.
#[tauri::command]
pub async fn installed_browsers(
    app: AppHandle,
    state: State<'_, crate::state::AppState>,
    refresh: bool,
) -> CommandResult<Vec<InstalledBrowserInfo>> {
    Ok(state.tracking.installed_browsers(&app, refresh).await)
}

/// Saves only the per-browser tracking switches and returns the updated
/// settings, leaving mode, shortcut, idle and retention untouched.
#[tauri::command]
pub async fn set_disabled_browsers(
    app: AppHandle,
    state: State<'_, crate::state::AppState>,
    browsers: Vec<String>,
) -> CommandResult<TrackingSettings> {
    state.tracking.set_disabled_browsers(&app, browsers).await.map_err(CommandError::Invalid)
}

/// Saves only the Linux "Read sites in Firefox and Zen" switch and returns
/// the updated settings, leaving every other setting untouched.
#[tauri::command]
pub async fn set_read_browser_sites(
    app: AppHandle,
    state: State<'_, crate::state::AppState>,
    enabled: bool,
) -> CommandResult<TrackingSettings> {
    state.tracking.set_read_browser_sites(&app, enabled).await.map_err(CommandError::Invalid)
}

/// Saves only the Linux "Read sites in Chrome and other Chromium browsers"
/// switch and returns the updated settings, leaving every other one untouched.
#[tauri::command]
pub async fn set_read_chromium_history(
    app: AppHandle,
    state: State<'_, crate::state::AppState>,
    enabled: bool,
) -> CommandResult<TrackingSettings> {
    state.tracking.set_read_chromium_history(&app, enabled).await.map_err(CommandError::Invalid)
}

/// Deletes all recorded activity for one local day (`YYYY-MM-DD`).
#[tauri::command]
pub async fn delete_activity_day(
    app: AppHandle,
    state: State<'_, crate::state::AppState>,
    date: String,
) -> CommandResult<()> {
    let (from, to) = local_day_bounds_ms(&date).ok_or_else(date_error)?;
    state.tracking.delete_day(from, to).await.map_err(CommandError::Storage)?;
    emit_activity_changed(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use quay_core::activity::{ActivityRuleList, activity_rule_matches};

    fn rule(list: ActivityRuleList, kind: ActivityRuleKind, value: &str) -> ActivityRule {
        ActivityRule { id: 1, list, kind, name: "Rule".into(), value: value.into() }
    }

    fn app(id: &str, name: &str) -> ActivityEvent {
        ActivityEvent::AppChanged(quay_platform::activity::AppInfo {
            app_id: id.into(),
            app_name: name.into(),
            pid: 10,
        })
    }

    fn title(id: &str, text: &str) -> ActivityEvent {
        ActivityEvent::TitleChanged { app_id: id.into(), title: text.into() }
    }

    fn page(id: &str, url: Option<&str>, site: Option<&str>) -> ActivityEvent {
        ActivityEvent::PageChanged {
            app_id: id.into(),
            page: Some(quay_platform::activity::BrowserPage {
                url: url.map(str::to_owned),
                site: site.map(str::to_owned),
            }),
        }
    }

    fn browser_with_page(id: &str, name: &str, site_value: &str) -> Vec<ActivityEvent> {
        vec![app(id, name), page(id, Some(&format!("https://{site_value}/page")), Some(site_value))]
    }

    #[test]
    fn shortcuts_parse_and_format_per_platform() {
        let symbols = ShortcutStyle::Symbols;
        let words = ShortcutStyle::Words;
        assert_eq!(normalise_shortcut("⌥⌘T", symbols).unwrap(), "⌥⌘T");
        assert_eq!(normalise_shortcut("⌥⌘T", words).unwrap(), "Alt+Super+T");
        assert_eq!(normalise_shortcut("Ctrl+Alt+T", words).unwrap(), "Ctrl+Alt+T");
        assert_eq!(normalise_shortcut("option + command + t", symbols).unwrap(), "⌥⌘T");
        assert!(normalise_shortcut("T", symbols).is_err());
        assert!(normalise_shortcut("⌥", symbols).is_err());
        assert!(normalise_shortcut("⌥⌘", symbols).is_err());
        assert!(normalise_shortcut("⌥⌘⌥", symbols).is_err());
        assert_eq!(key_label(Code::F12), "F12");
        assert_eq!(key_label(Code::Digit4), "4");
        assert_eq!(ShortcutStyle::Symbols.default_activity_shortcut(), "⌥⌘T");
        assert_eq!(ShortcutStyle::Words.default_activity_shortcut(), "Ctrl+Alt+T");
    }

    #[tokio::test]
    async fn settings_defaults_are_off_with_platform_shortcut() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store, sup);
        assert_eq!(runtime.settings(), TrackingSettings::default());
        assert_eq!(runtime.settings().mode, TrackingMode::Off);
        assert_eq!(runtime.settings().shortcut, default_shortcut());
        assert_eq!(runtime.settings().idle_pause_minutes, 5);
        assert_eq!(runtime.settings().retention_days, 30);
        assert_eq!(runtime.settings().shortest_activity_seconds, 60);
        assert!(!runtime.status().recording);
    }

    #[test]
    fn coalesces_identical_activity_and_ignores_short_spans() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("com.apple.Safari", "Safari"), 10_000);
        core.handle_event(title("com.apple.Safari", "Quay"), 11_000);
        // Same title repeated does not split the span.
        core.handle_event(title("com.apple.Safari", "Quay"), 12_000);
        // Switching away closes the Safari span at 20s; the 9s span is kept.
        core.handle_event(app("com.microsoft.VSCode", "VS Code"), 20_000);
        // 2s in VS Code: dropped.
        core.handle_event(title("com.microsoft.VSCode", "main.rs"), 22_000);
        core.handle_event(app("com.apple.Safari", "Safari"), 24_000);
        core.handle_event(title("com.apple.Safari", "Quay"), 24_000);
        core.finish(70_000);
        let spans = core.take_pending();
        // The first Safari span starts once the title arrives at 11s and runs
        // to the app switch at 20s (9s). The repeated title does not split it.
        assert_eq!(spans.len(), 2, "spans: {spans:?}");
        assert_eq!(spans[0].app_id, "com.apple.Safari");
        assert_eq!(spans[0].started, 11_000);
        assert_eq!(spans[0].ended, 20_000);
        assert_eq!(spans[0].title.as_deref(), Some("Quay"));
        // VS Code 2s span dropped; Safari returns at 24s and keeps the title.
        assert_eq!(spans[1].app_id, "com.apple.Safari");
        assert_eq!(spans[1].started, 24_000);
        assert_eq!(spans[1].ended, 70_000);
        assert_eq!(spans[1].title.as_deref(), Some("Quay"));
    }

    #[test]
    fn title_changes_split_and_titles_are_kept() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("com.microsoft.VSCode", "VS Code"), 0);
        core.handle_event(title("com.microsoft.VSCode", "main.rs"), 1_000);
        core.handle_event(title("com.microsoft.VSCode", "lib.rs"), 10_000);
        core.finish(20_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 2, "spans: {spans:?}");
        assert_eq!(spans[0].title.as_deref(), Some("main.rs"));
        assert_eq!(spans[1].title.as_deref(), Some("lib.rs"));
    }

    #[test]
    fn idle_pause_trims_excess_idle_time_and_resumes() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("com.apple.Terminal", "Terminal"), 0);
        // 10 minutes pass, 7 minutes idle: trim 2 minutes beyond the 5 minute threshold.
        core.tick(600_000, IdleState::Seconds(420));
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].started, 0);
        assert_eq!(spans[0].ended, 480_000);
        // Still idle: nothing more is added.
        core.tick(660_000, IdleState::Seconds(480));
        assert!(core.take_pending().is_empty());
        // Input returns: a fresh span starts.
        core.tick(700_000, IdleState::Seconds(1));
        core.finish(760_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].started, 700_000);
        assert_eq!(spans[0].ended, 760_000);
    }

    #[test]
    fn sleep_pause_closes_and_resume_starts_fresh() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("com.apple.mail", "Mail"), 0);
        core.handle_event(ActivityEvent::Paused(quay_platform::activity::PauseReason::Sleep), 5_000);
        core.tick(10_000, IdleState::Seconds(3));
        let before = core.take_pending();
        assert_eq!(before.len(), 1);
        assert_eq!(before[0].started, 0);
        assert_eq!(before[0].ended, 5_000);
        core.handle_event(ActivityEvent::Resumed(quay_platform::activity::PauseReason::Sleep), 30_000);
        core.finish(40_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].started, 30_000);
        assert_eq!(spans[0].ended, 40_000);
    }

    #[test]
    fn rules_filter_before_spans_are_queued() {
        let rules = vec![
            rule(ActivityRuleList::Ignore, ActivityRuleKind::App, "com.spotify.client"),
            rule(ActivityRuleList::Ignore, ActivityRuleKind::Title, "Private"),
        ];
        let mut core = RecorderCore::new(rules, 5);
        core.handle_event(app("com.spotify.client", "Spotify"), 0);
        core.handle_event(app("com.apple.Safari", "Safari"), 10_000);
        core.handle_event(title("com.apple.Safari", "Private Window"), 11_000);
        core.handle_event(title("com.apple.Safari", "Jira"), 20_000);
        core.finish(30_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].app_id, "com.apple.Safari");
        assert_eq!(spans[0].title.as_deref(), Some("Jira"));
        assert_eq!(spans[0].started, 20_000);
    }

    #[test]
    fn only_rules_keep_matching_spans_only() {
        let rules = vec![rule(ActivityRuleList::Only, ActivityRuleKind::App, "com.microsoft.VSCode")];
        let mut core = RecorderCore::new(rules, 5);
        core.handle_event(app("com.apple.Safari", "Safari"), 0);
        core.handle_event(app("com.microsoft.VSCode", "VS Code"), 10_000);
        core.finish(20_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].app_id, "com.microsoft.VSCode");
    }

    #[test]
    fn rule_changes_drop_blocked_open_spans() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("com.spotify.client", "Spotify"), 0);
        core.set_rules(
            vec![rule(ActivityRuleList::Ignore, ActivityRuleKind::App, "com.spotify.client")],
            5_000,
        );
        core.finish(10_000);
        assert!(core.take_pending().is_empty());
    }

    #[test]
    fn delete_range_drops_pending_and_overlapping_open_span() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("a.app", "A"), 0);
        core.handle_event(app("b.app", "B"), 10_000);
        core.delete_range(0, 20_000, 15_000);
        core.finish(30_000);
        let spans = core.take_pending();
        // The first span was pending in [0, 20s), second was open across [0, 20s).
        // Both are dropped; a fresh span opened at 15s is outside [0, 20s) but
        // overlaps it, so delete_range starts fresh at 15s and finish at 30s.
        assert_eq!(spans.len(), 1, "spans: {spans:?}");
        assert_eq!(spans[0].started, 15_000);
    }

    #[test]
    fn sink_coalesces_only_consecutive_titles_and_keeps_critical_events_in_order() {
        let (tx, _rx) = mpsc::channel(1);
        let clock = Arc::new(|| 0_i64);
        let sink = EventSink::with_capacity(tx, clock, 16);
        sink.push(app("a.app", "A"));
        sink.push(title("a.app", "one"));
        sink.push(title("a.app", "two"));
        sink.push(ActivityEvent::Paused(PauseReason::Sleep));
        sink.push(ActivityEvent::Resumed(PauseReason::Sleep));
        sink.push(title("a.app", "three"));
        sink.push(title("a.app", "four"));
        let (events, overflow) = sink.take_all();
        assert!(overflow.is_none());
        let events: Vec<_> = events.into_iter().map(|queued| queued.event).collect();
        assert_eq!(
            events,
            vec![
                app("a.app", "A"),
                title("a.app", "two"),
                ActivityEvent::Paused(PauseReason::Sleep),
                ActivityEvent::Resumed(PauseReason::Sleep),
                title("a.app", "four"),
            ]
        );
    }

    #[test]
    fn sink_overflow_fails_safe_without_reordering_pause_and_resume() {
        let (tx, _rx) = mpsc::channel(1);
        let clock = Arc::new(|| 42_i64);
        let sink = EventSink::with_capacity(tx, clock, 4);
        let critical = vec![
            ActivityEvent::Paused(PauseReason::SessionInactive),
            ActivityEvent::Paused(PauseReason::ScreensAsleep),
            ActivityEvent::Resumed(PauseReason::ScreensAsleep),
            ActivityEvent::Resumed(PauseReason::SessionInactive),
        ];
        for event in &critical {
            sink.push(event.clone());
        }
        sink.push(app("overflow.app", "Overflow"));
        let (events, overflow) = sink.take_all();
        assert_eq!(overflow, Some(42));
        let events: Vec<_> = events.into_iter().map(|queued| queued.event).collect();
        assert_eq!(events, critical);
        assert_eq!(sink.queued_len(), 0);
        sink.push(app("late.app", "Late"));
        let (events, overflow) = sink.take_all();
        assert!(events.is_empty());
        assert_eq!(overflow, Some(42));
    }

    #[test]
    fn queue_overflow_pauses_recording_at_the_overflow_time() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("a.app", "A"), 0);
        core.fail_safe(10_000);
        core.handle_event(app("b.app", "B"), 20_000);
        core.handle_event(ActivityEvent::Resumed(PauseReason::Sleep), 30_000);
        core.finish(40_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1, "spans: {spans:?}");
        assert_eq!(spans[0].app_id, "a.app");
        assert_eq!(spans[0].started, 0);
        assert_eq!(spans[0].ended, 10_000);
    }

    #[test]
    fn pause_reasons_are_tracked_as_a_set() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("a.app", "A"), 0);
        core.handle_event(ActivityEvent::Paused(PauseReason::SessionInactive), 5_000);
        core.handle_event(ActivityEvent::Paused(PauseReason::ScreensAsleep), 10_000);
        core.handle_event(ActivityEvent::Resumed(PauseReason::ScreensAsleep), 20_000);
        // The session is still locked: waking the screens must not resume.
        core.handle_event(app("b.app", "B"), 25_000);
        core.tick(26_000, IdleState::Seconds(1));
        core.finish(30_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1, "spans: {spans:?}");
        assert_eq!(spans[0].app_id, "a.app");
        assert_eq!(spans[0].started, 0);
        assert_eq!(spans[0].ended, 5_000);

        core.handle_event(ActivityEvent::Resumed(PauseReason::SessionInactive), 40_000);
        // Duplicate resume of an already-ended reason changes nothing.
        core.handle_event(ActivityEvent::Resumed(PauseReason::SessionInactive), 42_000);
        core.finish(50_000);
        let after = core.take_pending();
        assert_eq!(after.len(), 1, "spans: {after:?}");
        assert_eq!(after[0].app_id, "b.app");
        assert_eq!(after[0].started, 40_000);
        assert_eq!(after[0].ended, 50_000);
    }

    #[test]
    fn ignore_rule_drops_pending_span_before_flush() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("com.spotify.client", "Spotify"), 0);
        core.handle_event(app("b.app", "B"), 5_000);
        core.set_rules(
            vec![rule(ActivityRuleList::Ignore, ActivityRuleKind::App, "com.spotify.client")],
            5_000,
        );
        assert!(!flush(&store, &mut core));
        assert!(store.activity_spans(0, 100_000).unwrap().is_empty());
    }

    #[test]
    fn rule_changes_drop_disallowed_pending_spans() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("com.spotify.client", "Spotify"), 0);
        core.handle_event(app("b.app", "B"), 5_000);
        // Spotify's 5s span is now pending; adding an ignore rule must drop it.
        core.set_rules(
            vec![rule(ActivityRuleList::Ignore, ActivityRuleKind::App, "com.spotify.client")],
            6_000,
        );
        core.finish(10_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1, "spans: {spans:?}");
        assert_eq!(spans[0].app_id, "b.app");
        assert_eq!(spans[0].started, 5_000);
        assert_eq!(spans[0].ended, 10_000);
    }

    #[test]
    fn settings_default_to_all_browsers_on_and_old_saved_settings_load() {
        let store = Store::open_in_memory().unwrap();
        assert!(TrackingSettings::default().disabled_browsers.is_empty());
        // A settings blob saved before per-browser toggles existed has no
        // disabledBrowsers key and must still load.
        let old = serde_json::json!({
            "mode": "automatic",
            "shortcut": default_shortcut(),
            "idlePauseMinutes": 5,
            "retentionDays": 30,
            "shortestActivitySeconds": 60,
        });
        store.set_kv(SETTINGS_SCOPE, KEY_TRACKING, &old).unwrap();
        let loaded = load_settings(&store);
        assert!(loaded.disabled_browsers.is_empty());
        assert_eq!(loaded.mode, TrackingMode::Automatic);

        let next = serde_json::json!({
            "mode": "automatic",
            "shortcut": default_shortcut(),
            "idlePauseMinutes": 10,
            "retentionDays": 7,
            "shortestActivitySeconds": 120,
            "disabledBrowsers": [" com.apple.Safari ", "COM.APPLE.SAFARI", "", "net.imput.helium"],
        });
        let parsed: TrackingSettings = serde_json::from_value(next).unwrap();
        let normalised = normalise_settings(parsed).unwrap();
        assert_eq!(
            normalised.disabled_browsers,
            vec!["com.apple.Safari".to_owned(), "net.imput.helium".to_owned()]
        );
        store.set_kv(SETTINGS_SCOPE, KEY_TRACKING, &normalised).unwrap();
        assert_eq!(load_settings(&store).disabled_browsers, normalised.disabled_browsers);
    }

    #[test]
    fn browser_capability_tags_match_the_url_reader_per_kind() {
        for family in [BrowserFamily::Chromium, BrowserFamily::Safari, BrowserFamily::Firefox] {
            assert_eq!(browser_capability(family, true), BrowserCapability::Sites, "{family:?}");
            assert_eq!(browser_capability(family, false), BrowserCapability::TitlesOnly, "{family:?}");
        }
        for family in [BrowserFamily::WebKit, BrowserFamily::Ladybird] {
            assert_eq!(browser_capability(family, true), BrowserCapability::TitlesOnly, "{family:?}");
            assert_eq!(browser_capability(family, false), BrowserCapability::TitlesOnly, "{family:?}");
        }
    }

    #[test]
    fn linux_capabilities_need_the_read_sites_setting_and_stay_off_for_webkit() {
        for family in
            [BrowserFamily::Chromium, BrowserFamily::Firefox, BrowserFamily::WebKit, BrowserFamily::Ladybird]
        {
            assert_eq!(
                browser_capability_for(family, CapabilityPlatform::Linux, false, false),
                BrowserCapability::TitlesOnly,
                "{family:?} with setting off"
            );
        }
        assert_eq!(
            browser_capability_for(BrowserFamily::Firefox, CapabilityPlatform::Linux, true, false),
            BrowserCapability::Sites,
            "Firefox family with setting on"
        );
        // Each family follows only its own switch.
        assert_eq!(
            browser_capability_for(BrowserFamily::Chromium, CapabilityPlatform::Linux, true, false),
            BrowserCapability::TitlesOnly
        );
        assert_eq!(
            browser_capability_for(BrowserFamily::Chromium, CapabilityPlatform::Linux, false, true),
            BrowserCapability::Sites
        );
        assert_eq!(
            browser_capability_for(BrowserFamily::Firefox, CapabilityPlatform::Linux, false, true),
            BrowserCapability::TitlesOnly
        );
        for family in [BrowserFamily::WebKit, BrowserFamily::Ladybird, BrowserFamily::Safari] {
            assert_eq!(
                browser_capability_for(family, CapabilityPlatform::Linux, true, true),
                BrowserCapability::TitlesOnly,
                "{family:?} stays titles only on Linux"
            );
        }
        // macOS mapping is unchanged by the Linux setting.
        for family in [BrowserFamily::Chromium, BrowserFamily::Safari, BrowserFamily::Firefox] {
            assert_eq!(
                browser_capability_for(family, CapabilityPlatform::Macos, false, false),
                BrowserCapability::Sites
            );
        }
        for family in [BrowserFamily::WebKit, BrowserFamily::Ladybird] {
            assert_eq!(
                browser_capability_for(family, CapabilityPlatform::Macos, true, true),
                BrowserCapability::TitlesOnly
            );
        }
        assert_eq!(
            browser_capability_for(BrowserFamily::Chromium, CapabilityPlatform::Other, true, true),
            BrowserCapability::TitlesOnly
        );
    }

    #[test]
    fn browser_info_carries_linux_capability_and_restart_hint() {
        let chrome = browser_info_with(
            InstalledBrowser {
                app_id: "google-chrome".into(),
                name: "Google Chrome".into(),
                kind: BrowserKind::Chromium,
                icon_png: None,
                path: std::path::PathBuf::from("/usr/share/applications/google-chrome.desktop"),
            },
            CapabilityPlatform::Linux,
            true,
            false,
            true,
        );
        assert_eq!(chrome.kind, BrowserFamily::Chromium);
        assert_eq!(chrome.capability, BrowserCapability::TitlesOnly);
        assert!(chrome.needs_restart);
        let firefox = browser_info_with(
            InstalledBrowser {
                app_id: "firefox".into(),
                name: "Firefox".into(),
                kind: BrowserKind::Firefox,
                icon_png: None,
                path: std::path::PathBuf::from("/usr/share/applications/firefox.desktop"),
            },
            CapabilityPlatform::Linux,
            true,
            false,
            true,
        );
        assert_eq!(firefox.capability, BrowserCapability::Sites);
        assert!(firefox.needs_restart);
        let orion = browser_info_with(
            InstalledBrowser {
                app_id: "orion".into(),
                name: "Orion".into(),
                kind: BrowserKind::WebKit,
                icon_png: None,
                path: std::path::PathBuf::from(
                    "/var/lib/flatpak/exports/share/applications/com.kagi.Orion.desktop",
                ),
            },
            CapabilityPlatform::Linux,
            true,
            false,
            false,
        );
        assert_eq!(orion.capability, BrowserCapability::TitlesOnly);
        assert!(!orion.needs_restart);
    }

    fn browser_for_test(app_id: &str, name: &str, kind: BrowserKind) -> InstalledBrowser {
        InstalledBrowser {
            app_id: app_id.into(),
            name: name.into(),
            kind,
            icon_png: None,
            path: std::path::PathBuf::from(format!("/usr/share/applications/{app_id}.desktop")),
        }
    }

    #[test]
    fn restart_probe_targets_are_firefox_only_enabled_and_recording() {
        let browsers = vec![
            browser_for_test("firefox", "Firefox", BrowserKind::Firefox),
            browser_for_test("app.zen_browser.zen", "Zen", BrowserKind::Firefox),
            browser_for_test("google-chrome", "Google Chrome", BrowserKind::Chromium),
            browser_for_test("orion", "Orion", BrowserKind::WebKit),
        ];
        assert!(restart_probe_targets(&browsers, &[], true, false).is_empty(), "not recording");
        assert!(restart_probe_targets(&browsers, &[], false, true).is_empty(), "setting off");
        let targets = restart_probe_targets(
            &browsers,
            &["APP.ZEN_BROWSER.ZEN".into(), "google-chrome".into()],
            true,
            true,
        );
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].app_id, "firefox");
        let all = restart_probe_targets(&browsers, &[], true, true);
        assert_eq!(
            all.iter().map(|b| b.app_id.as_str()).collect::<Vec<_>>(),
            vec!["firefox", "app.zen_browser.zen"]
        );
    }

    #[test]
    fn restart_hint_cache_reuses_results_for_ten_seconds_and_per_input() {
        let mut cache = RestartHintCache::default();
        let now = Instant::now();
        let ttl = Duration::from_secs(10);
        assert_eq!(cache.get("firefox:Firefox", now, ttl), None);
        cache.set("firefox:Firefox".into(), now, vec!["firefox".into()]);
        assert_eq!(
            cache.get("firefox:Firefox", now + Duration::from_secs(9), ttl),
            Some(vec!["firefox".into()])
        );
        assert_eq!(cache.get("zen:Zen", now + Duration::from_secs(1), ttl), None);
        assert_eq!(cache.get("firefox:Firefox", now + Duration::from_secs(11), ttl), None);
    }

    #[test]
    fn stale_ownership_policy_restores_when_off_or_not_recording() {
        let off = TrackingSettings::default();
        assert!(stale_ownership_restore_now(&off, true));
        let automatic = TrackingSettings {
            mode: TrackingMode::Automatic,
            read_browser_sites: true,
            ..TrackingSettings::default()
        };
        assert!(!stale_ownership_restore_now(&automatic, true));
        assert!(stale_ownership_restore_now(&automatic, false));
        let on_demand = TrackingSettings { mode: TrackingMode::OnDemand, ..automatic.clone() };
        assert!(stale_ownership_restore_now(&on_demand, true));
        let setting_off = TrackingSettings { read_browser_sites: false, ..automatic };
        assert!(stale_ownership_restore_now(&setting_off, true));
    }

    #[tokio::test]
    async fn runtime_reads_ownership_marker_and_requests_recovery_at_startup() {
        let store = Store::open_in_memory().unwrap();
        store.set_kv(SETTINGS_SCOPE, KEY_A11Y_OWNED, &true).unwrap();
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store.clone(), sup);
        assert_eq!(runtime.watcher().stale_recovery_requested(), Some(true));
        drop(runtime);
    }

    #[test]
    fn read_sites_setting_defaults_off_and_old_saved_settings_load_off() {
        let store = Store::open_in_memory().unwrap();
        assert!(!TrackingSettings::default().read_browser_sites);
        let old = serde_json::json!({
            "mode": "automatic",
            "shortcut": default_shortcut(),
            "idlePauseMinutes": 5,
            "retentionDays": 30,
            "shortestActivitySeconds": 60,
            "disabledBrowsers": [],
        });
        store.set_kv(SETTINGS_SCOPE, KEY_TRACKING, &old).unwrap();
        assert!(!load_settings(&store).read_browser_sites);
        assert!(!load_settings(&store).read_chromium_history);
        let on = serde_json::json!({
            "mode": "off",
            "shortcut": default_shortcut(),
            "idlePauseMinutes": 5,
            "retentionDays": 30,
            "shortestActivitySeconds": 60,
            "readBrowserSites": true,
        });
        let parsed: TrackingSettings = serde_json::from_value(on).unwrap();
        assert!(parsed.read_browser_sites);
        store.set_kv(SETTINGS_SCOPE, KEY_TRACKING, &parsed).unwrap();
        assert!(load_settings(&store).read_browser_sites);
    }

    #[test]
    fn browser_info_encodes_icons_as_png_data_urls() {
        let png = b"\x89PNG\r\n\x1a\nstub";
        let with_icon = browser_info(InstalledBrowser {
            app_id: "com.apple.Safari".into(),
            name: "Safari".into(),
            kind: BrowserKind::Safari,
            icon_png: Some(png.to_vec()),
            path: std::path::PathBuf::from("/Applications/Safari.app"),
        });
        assert_eq!(with_icon.kind, BrowserFamily::Safari);
        assert_eq!(with_icon.icon.as_deref(), Some("data:image/png;base64,iVBORw0KGgpzdHVi"));
        let without_icon = browser_info(InstalledBrowser {
            app_id: "org.ladybird.Ladybird".into(),
            name: "Ladybird".into(),
            kind: BrowserKind::Ladybird,
            icon_png: None,
            path: std::path::PathBuf::from("/Applications/Ladybird.app"),
        });
        assert_eq!(without_icon.icon, None);
        assert_eq!(without_icon.kind, BrowserFamily::Ladybird);
    }

    #[test]
    fn disabled_browser_is_not_tracked_and_time_is_not_attributed_to_previous_app() {
        let mut core = RecorderCore::new(vec![], 5).with_disabled_browsers(vec!["com.apple.Safari".into()]);
        core.handle_event(app("a.app", "A"), 0);
        core.handle_event(app("com.apple.Safari", "Safari"), 5_000);
        core.handle_event(
            ActivityEvent::BrowserSnapshot {
                app_id: "com.apple.Safari".into(),
                title: "Jira board".into(),
                page: Some(quay_platform::activity::BrowserPage {
                    url: Some("https://jira.halden.example/browse/HAL-1".into()),
                    site: Some("jira.halden.example".into()),
                }),
                private: false,
                late_since_ms: None,
            },
            5_000,
        );
        core.handle_event(app("a.app", "A"), 15_000);
        core.finish(20_000);
        let spans = core.take_pending();
        assert!(
            spans.iter().all(|span| span.app_id == "a.app" && span.site.is_none() && span.url.is_none()),
            "disabled browser leaked into spans: {spans:?}"
        );
        assert_eq!(spans.len(), 2, "spans: {spans:?}");
        assert_eq!((spans[0].started, spans[0].ended), (0, 5_000));
        assert_eq!((spans[1].started, spans[1].ended), (15_000, 20_000));
    }

    fn late_page(title: &str, site: Option<&str>, late_since_ms: Option<i64>) -> ActivityEvent {
        ActivityEvent::BrowserSnapshot {
            app_id: "google-chrome".into(),
            title: title.into(),
            page: site.map(|site| quay_platform::activity::BrowserPage {
                url: Some(format!("https://{site}/page")),
                site: Some(site.into()),
            }),
            private: title.is_empty(),
            late_since_ms,
        }
    }

    #[test]
    fn a_late_page_fills_in_the_whole_stretch_and_its_stored_row() {
        let store = Store::open_in_memory().unwrap();
        let mut tracked = None;
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("google-chrome", "Google Chrome"), 0);
        core.handle_event(late_page("", None, None), 0);
        sync_open_snapshot(&store, &mut core, &mut tracked, 5_000);
        assert_eq!(store.activity_spans(0, 100_000).unwrap()[0].title, None);
        core.handle_event(late_page("Plan", Some("docs.example"), Some(0)), 10_000);
        sync_open_snapshot(&store, &mut core, &mut tracked, 10_000);
        let live = store.activity_spans(0, 100_000).unwrap();
        assert_eq!(live.len(), 1, "one row while open: {live:?}");
        assert_eq!((live[0].started, live[0].site.as_deref()), (0, Some("docs.example")));
        // The next page starts its own stretch.
        core.handle_event(late_page("Next", None, None), 20_000);
        core.finish(30_000);
        sync_open_snapshot(&store, &mut core, &mut tracked, 30_000);
        let spans = store.activity_spans(0, 100_000).unwrap();
        assert_eq!(spans.len(), 2, "spans: {spans:?}");
        assert_eq!((spans[0].started, spans[0].ended), (0, 20_000));
        assert_eq!(spans[0].url.as_deref(), Some("https://docs.example/page"));
        assert_eq!((spans[1].started, spans[1].ended, spans[1].site.as_deref()), (20_000, 30_000, None));
    }

    #[test]
    fn a_late_site_that_is_ignored_drops_the_whole_stretch() {
        let store = Store::open_in_memory().unwrap();
        let mut tracked = None;
        let rules = vec![rule(ActivityRuleList::Ignore, ActivityRuleKind::Site, "bank.example")];
        let mut core = RecorderCore::new(rules, 5);
        core.handle_event(app("google-chrome", "Google Chrome"), 0);
        core.handle_event(late_page("Accounts", None, None), 0);
        sync_open_snapshot(&store, &mut core, &mut tracked, 5_000);
        assert_eq!(store.activity_spans(0, 100_000).unwrap().len(), 1);
        core.handle_event(late_page("Accounts", Some("bank.example"), Some(100)), 10_000);
        sync_open_snapshot(&store, &mut core, &mut tracked, 10_000);
        assert!(store.activity_spans(0, 100_000).unwrap().is_empty());
        assert!(core.tray_snapshot().is_none());
        core.finish(20_000);
        assert!(core.take_pending().is_empty());
    }

    #[test]
    fn a_late_page_applies_only_from_when_its_title_appeared() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("google-chrome", "Google Chrome"), 0);
        core.handle_event(late_page("", None, None), 0);
        core.handle_event(late_page("Plan", Some("docs.example"), Some(30_000)), 40_000);
        core.finish(50_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 2, "spans: {spans:?}");
        assert_eq!((spans[0].started, spans[0].ended, spans[0].title.as_deref()), (0, 30_000, None));
        assert_eq!((spans[1].started, spans[1].ended), (30_000, 50_000));
        assert_eq!(spans[1].site.as_deref(), Some("docs.example"));
    }

    #[test]
    fn a_late_page_after_the_stretch_ended_never_reopens_it() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("google-chrome", "Google Chrome"), 0);
        core.handle_event(late_page("Plan", None, None), 0);
        core.handle_event(app("a.app", "A"), 8_000);
        core.handle_event(late_page("Plan", Some("docs.example"), Some(0)), 10_000);
        core.finish(20_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 2, "spans: {spans:?}");
        assert!(spans.iter().all(|span| span.site.is_none()));
    }

    #[test]
    fn disabled_browser_drops_pending_spans_before_flush() {
        let store = Store::open_in_memory().unwrap();
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("com.apple.Safari", "Safari"), 0);
        core.handle_event(
            ActivityEvent::BrowserSnapshot {
                app_id: "com.apple.Safari".into(),
                title: "Jira board".into(),
                page: Some(quay_platform::activity::BrowserPage {
                    url: Some("https://jira.halden.example/board".into()),
                    site: Some("jira.halden.example".into()),
                }),
                private: false,
                late_since_ms: None,
            },
            1_000,
        );
        core.handle_event(app("a.app", "A"), 5_000);
        // Safari's span is pending; switching it off must drop title, URL and site.
        core.set_disabled_browsers(vec!["COM.APPLE.SAFARI".into()], 6_000);
        core.finish(10_000);
        assert!(flush(&store, &mut core));
        let stored = store.activity_spans(0, 100_000).unwrap();
        assert_eq!(stored.len(), 1, "spans: {stored:?}");
        assert_eq!(stored[0].app_id, "a.app");
        assert_eq!((stored[0].started, stored[0].ended), (5_000, 10_000));
        assert!(stored[0].title.is_none() && stored[0].url.is_none() && stored[0].site.is_none());
    }

    #[test]
    fn disabling_a_browser_clears_the_open_span_and_tray_current() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("com.apple.Safari", "Safari"), 0);
        core.handle_event(
            ActivityEvent::BrowserSnapshot {
                app_id: "com.apple.Safari".into(),
                title: "Jira board".into(),
                page: Some(quay_platform::activity::BrowserPage {
                    url: Some("https://jira.halden.example/board".into()),
                    site: Some("jira.halden.example".into()),
                }),
                private: false,
                late_since_ms: None,
            },
            1_000,
        );
        assert!(core.open_snapshot().is_some());
        assert_eq!(core.tray_snapshot().map(|info| info.app_id), Some("com.apple.Safari".into()));
        core.set_disabled_browsers(vec!["com.apple.Safari".into()], 5_000);
        assert!(core.open_snapshot().is_none());
        assert!(core.tray_snapshot().is_none(), "tray popover must not show a disabled browser");
        core.finish(10_000);
        assert!(core.take_pending().is_empty());
    }

    #[tokio::test]
    async fn settings_change_reaches_an_active_recorder_and_drops_a_disabled_browser() {
        let store = Store::open_in_memory().unwrap();
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store.clone(), sup);
        let (clock_value, clock) = manual_clock(0);
        let (wake_tx, wake_rx) = mpsc::channel(1);
        let sink = Arc::new(EventSink::new(wake_tx, clock.clone()));
        let (control_tx, control_rx) = mpsc::channel(4);
        let (rules_tx, rules_rx) = watch::channel(None);
        let (browsers_tx, browsers_rx) = watch::channel(Vec::new());
        let (done_tx, done_rx) = watch::channel(false);
        let cancel = CancellationToken::new();
        let (context_tx, context_rx) = watch::channel(None);
        runtime.active.lock().unwrap().replace(ActiveRun {
            cancel: cancel.clone(),
            control: control_tx,
            rules: rules_tx,
            browsers: browsers_tx,
            idle_pause: watch::channel(5).0,
            context: context_tx,
            overlay: watch::channel(false).0,
            done: done_rx,
        });
        let task = tokio::spawn(run_recorder_task(RecorderTask {
            store: store.clone(),
            settings: TrackingSettings::default(),
            cancel: cancel.clone(),
            control_rx,
            rules_rx,
            browsers_rx,
            idle_pause_rx: watch::channel(5).1,
            shared_disabled: runtime.disabled_browsers.clone(),
            context_rx,
            overlay_rx: watch::channel(false).1,
            own_app_id: DEFAULT_QUAY_APP_ID.into(),
            sink: sink.clone(),
            wake_rx,
            idle_state: Arc::new(|| IdleState::Unavailable),
            emit_changed: Arc::new(|| {}),
            watcher: None,
            tick: Duration::from_millis(5),
            clock,
            generation: 0,
            publish_current: None,
        }));
        tokio::time::sleep(Duration::from_millis(20)).await;
        sink.push(app("com.apple.Safari", "Safari"));
        tokio::time::sleep(Duration::from_millis(20)).await;
        let app = mock_app_with_events();
        let settings = TrackingSettings {
            disabled_browsers: vec!["com.apple.Safari".into()],
            ..TrackingSettings::default()
        };
        runtime.save_settings(app.handle(), settings).await.unwrap();
        assert_eq!(runtime.settings().disabled_browsers, vec!["com.apple.Safari".to_owned()]);
        clock_value.store(5_000, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(30)).await;
        cancel.cancel();
        task.await.unwrap();
        drop(done_tx);
        let spans = store.activity_spans(0, i64::MAX).unwrap();
        assert!(spans.is_empty(), "disabled browser must not reach the store: {spans:?}");
    }

    #[test]
    fn disabling_a_browser_clears_the_tray_last_app_fallback() {
        let mut core = RecorderCore::new(vec![], 5).with_own_identity(4242, "app.quay.desktop");
        core.handle_event(app("com.apple.Safari", "Safari"), 0);
        core.handle_event(
            ActivityEvent::BrowserSnapshot {
                app_id: "com.apple.Safari".into(),
                title: "Jira board".into(),
                page: Some(quay_platform::activity::BrowserPage {
                    url: Some("https://jira.halden.example/board".into()),
                    site: Some("jira.halden.example".into()),
                }),
                private: false,
                late_since_ms: None,
            },
            1_000,
        );
        core.handle_event(
            ActivityEvent::AppChanged(AppInfo {
                app_id: "app.quay.desktop".into(),
                app_name: "Quay".into(),
                pid: 4242,
            }),
            2_000,
        );
        let shown = core.tray_snapshot().expect("Safari is shown while Quay is frontmost");
        assert_eq!(shown.site.as_deref(), Some("jira.halden.example"));
        core.set_disabled_browsers(vec!["com.apple.Safari".into()], 3_000);
        assert!(core.tray_snapshot().is_none(), "disabled Safari must not stay in the tray fallback");
    }

    #[tokio::test]
    async fn granular_browser_save_keeps_other_settings() {
        let store = Store::open_in_memory().unwrap();
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store.clone(), sup);
        let app = mock_app_with_events();
        let before = runtime.settings();
        let updated = runtime
            .set_disabled_browsers(app.handle(), vec![" com.apple.Safari ".into(), "COM.APPLE.SAFARI".into()])
            .await
            .unwrap();
        assert_eq!(updated.mode, before.mode);
        assert_eq!(updated.shortcut, before.shortcut);
        assert_eq!(updated.idle_pause_minutes, before.idle_pause_minutes);
        assert_eq!(updated.retention_days, before.retention_days);
        assert_eq!(updated.shortest_activity_seconds, before.shortest_activity_seconds);
        assert_eq!(updated.disabled_browsers, vec!["com.apple.Safari".to_owned()]);
        assert_eq!(runtime.settings(), updated);
        let saved: Option<TrackingSettings> = store.get_kv(SETTINGS_SCOPE, KEY_TRACKING).unwrap();
        assert_eq!(saved, Some(updated));
    }

    #[tokio::test]
    async fn read_sites_save_is_granular_and_persisted() {
        let store = Store::open_in_memory().unwrap();
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store.clone(), sup);
        let app = mock_app_with_events();
        runtime.set_disabled_browsers(app.handle(), vec!["google-chrome".into()]).await.unwrap();
        let before = runtime.settings();
        assert!(!before.read_browser_sites);
        let updated = runtime.set_read_browser_sites(app.handle(), true).await.unwrap();
        assert!(updated.read_browser_sites);
        assert_eq!(updated.mode, before.mode);
        assert_eq!(updated.shortcut, before.shortcut);
        assert_eq!(updated.idle_pause_minutes, before.idle_pause_minutes);
        assert_eq!(updated.retention_days, before.retention_days);
        assert_eq!(updated.shortest_activity_seconds, before.shortest_activity_seconds);
        assert_eq!(updated.disabled_browsers, vec!["google-chrome".to_owned()]);
        assert_eq!(runtime.settings(), updated);
        let saved: Option<TrackingSettings> = store.get_kv(SETTINGS_SCOPE, KEY_TRACKING).unwrap();
        assert_eq!(saved, Some(updated));
        assert!(!runtime.watcher.read_chromium_history_enabled());
        let history = runtime.set_read_chromium_history(app.handle(), true).await.unwrap();
        assert!(history.read_chromium_history && history.read_browser_sites);
        assert!(runtime.watcher.read_chromium_history_enabled());
        assert!(load_settings(&store).read_chromium_history);
        let off = runtime.set_read_browser_sites(app.handle(), false).await.unwrap();
        assert!(!off.read_browser_sites && off.read_chromium_history);
        assert_eq!(off.disabled_browsers, vec!["google-chrome".to_owned()]);
        assert_eq!(runtime.settings(), off);
    }

    #[tokio::test]
    async fn recorder_uses_runtime_watcher_and_observes_saved_setting_changes() {
        let store = Store::open_in_memory().unwrap();
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store, sup);
        let app = mock_app_with_events();
        let settings = TrackingSettings {
            mode: TrackingMode::Automatic,
            read_browser_sites: true,
            disabled_browsers: vec!["org.mozilla.firefox".into()],
            ..TrackingSettings::default()
        };
        runtime.save_settings(app.handle(), settings).await.unwrap();
        let passed = runtime.last_recorder_watcher.lock().unwrap().clone().expect("recorder watcher passed");
        assert!(Arc::ptr_eq(&passed, &runtime.watcher));
        assert!(passed.read_browser_sites_enabled());
        assert_eq!(passed.disabled_browsers_snapshot(), vec!["org.mozilla.firefox".to_owned()]);

        let mut next = runtime.settings();
        next.read_browser_sites = false;
        next.disabled_browsers = vec!["app.zen_browser.zen".into()];
        runtime.save_settings(app.handle(), next).await.unwrap();
        assert!(!passed.read_browser_sites_enabled());
        assert_eq!(passed.disabled_browsers_snapshot(), vec!["app.zen_browser.zen".to_owned()]);

        let mut stop = runtime.settings();
        stop.mode = TrackingMode::Off;
        runtime.save_settings(app.handle(), stop).await.unwrap();
    }

    #[tokio::test]
    async fn disabling_a_browser_and_changing_idle_in_one_save_drops_open_and_pending_spans() {
        let store = Store::open_in_memory().unwrap();
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store.clone(), sup);
        let (clock_value, clock) = manual_clock(0);
        let (wake_tx, wake_rx) = mpsc::channel(1);
        let sink = Arc::new(EventSink::new(wake_tx, clock.clone()));
        let (control_tx, control_rx) = mpsc::channel(4);
        let (rules_tx, rules_rx) = watch::channel(None);
        let (browsers_tx, browsers_rx) = watch::channel(Vec::new());
        let (idle_tx, idle_rx) = watch::channel(5);
        let (done_tx, done_rx) = watch::channel(false);
        let cancel = CancellationToken::new();
        let (context_tx, context_rx) = watch::channel(None);
        runtime.active.lock().unwrap().replace(ActiveRun {
            cancel: cancel.clone(),
            control: control_tx,
            rules: rules_tx,
            browsers: browsers_tx,
            idle_pause: idle_tx,
            context: context_tx,
            overlay: watch::channel(false).0,
            done: done_rx,
        });
        let task = tokio::spawn(run_recorder_task(RecorderTask {
            store: store.clone(),
            settings: TrackingSettings::default(),
            cancel: cancel.clone(),
            control_rx,
            rules_rx,
            browsers_rx,
            idle_pause_rx: idle_rx,
            shared_disabled: runtime.disabled_browsers.clone(),
            context_rx,
            overlay_rx: watch::channel(false).1,
            own_app_id: DEFAULT_QUAY_APP_ID.into(),
            sink: sink.clone(),
            wake_rx,
            idle_state: Arc::new(|| IdleState::Unavailable),
            emit_changed: Arc::new(|| {}),
            watcher: None,
            tick: Duration::from_millis(5),
            clock,
            generation: 0,
            publish_current: None,
        }));
        tokio::time::sleep(Duration::from_millis(20)).await;
        sink.push(app("com.apple.Safari", "Safari"));
        sink.push(ActivityEvent::BrowserSnapshot {
            app_id: "com.apple.Safari".into(),
            title: "Jira board".into(),
            page: Some(quay_platform::activity::BrowserPage {
                url: Some("https://jira.halden.example/board".into()),
                site: Some("jira.halden.example".into()),
            }),
            private: false,
            late_since_ms: None,
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        clock_value.store(5_000, Ordering::SeqCst);
        sink.push(app("a.app", "A"));
        tokio::time::sleep(Duration::from_millis(20)).await;
        clock_value.store(6_000, Ordering::SeqCst);
        sink.push(app("com.apple.Safari", "Safari"));
        tokio::time::sleep(Duration::from_millis(20)).await;
        let app = mock_app_with_events();
        let settings = TrackingSettings {
            disabled_browsers: vec!["com.apple.Safari".into()],
            idle_pause_minutes: 10,
            ..TrackingSettings::default()
        };
        runtime.save_settings(app.handle(), settings).await.unwrap();
        assert_eq!(runtime.settings().idle_pause_minutes, 10);
        assert_eq!(runtime.settings().disabled_browsers, vec!["com.apple.Safari".to_owned()]);
        clock_value.store(10_000, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(30)).await;
        cancel.cancel();
        task.await.unwrap();
        drop(done_tx);
        let spans = store.activity_spans(0, i64::MAX).unwrap();
        assert!(
            spans.iter().all(|span| span.app_id == "a.app"),
            "disabled Safari spans must not be stored: {spans:?}"
        );
        assert!(spans.iter().all(|span| span.site.is_none() && span.url.is_none()));
    }

    #[test]
    fn disabling_then_stopping_or_quitting_drops_stale_browser_spans() {
        let make_state = |store: Store, open_only: bool| {
            let mut core = RecorderCore::new(vec![], 5);
            core.handle_event(app("com.apple.Safari", "Safari"), 0);
            core.handle_event(
                ActivityEvent::BrowserSnapshot {
                    app_id: "com.apple.Safari".into(),
                    title: "Jira board".into(),
                    page: Some(quay_platform::activity::BrowserPage {
                        url: Some("https://jira.halden.example/board".into()),
                        site: Some("jira.halden.example".into()),
                    }),
                    private: false,
                    late_since_ms: None,
                },
                1_000,
            );
            if !open_only {
                // Safari's span is pending and A is open.
                core.handle_event(app("a.app", "A"), 5_000);
            }
            let shared = Arc::new(StdMutex::new(disabled_browser_keys(&["com.apple.Safari".to_owned()])));
            RecorderState { store, core, open_row: None, session: None, shared_disabled: shared }
        };

        let store = Store::open_in_memory().unwrap();
        drop(make_state(store.clone(), true));
        let spans = store.activity_spans(0, i64::MAX).unwrap();
        assert!(spans.is_empty(), "open disabled browser must not flush on quit: {spans:?}");

        let store = Store::open_in_memory().unwrap();
        drop(make_state(store.clone(), false));
        let spans = store.activity_spans(0, i64::MAX).unwrap();
        assert_eq!(spans.len(), 1, "only the allowed app remains: {spans:?}");
        assert_eq!(spans[0].app_id, "a.app");
        assert!(spans.iter().all(|span| span.title.as_deref() != Some("Jira board") && span.site.is_none()));
    }

    #[test]
    fn day_bounds_parse_and_validate_dates() {
        let (from, to) = local_day_bounds_ms("2026-12-17").unwrap();
        let length = to - from;
        assert!(length > 0);
        assert_eq!(length % 60_000, 0);
        assert!((23 * 60 * 60 * 1000..=25 * 60 * 60 * 1000).contains(&length));
        assert!(local_day_bounds_ms("17/12/2026").is_none());
        assert!(local_day_bounds_ms("2026-02-30").is_none());
    }

    #[test]
    fn london_dst_day_is_23_hours() {
        if std::env::var_os("QUAY_ACTIVITY_TZ_CHILD").is_some() {
            let (from, to) = local_day_bounds_ms("2026-03-29").unwrap();
            assert_eq!(to - from, 23 * 60 * 60 * 1000);
            return;
        }
        let exe = std::env::current_exe().unwrap();
        let output = std::process::Command::new(exe)
            .env("TZ", "Europe/London")
            .env("QUAY_ACTIVITY_TZ_CHILD", "1")
            .args(["--exact", "activity::tests::london_dst_day_is_23_hours", "--nocapture"])
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "child failed: {stdout}\n{stderr}");
        assert!(stdout.contains("1 passed"), "child did not run the test: {stdout}\n{stderr}");
    }

    #[tokio::test]
    async fn ignored_apps_never_reach_the_store() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store.clone(), sup);
        let rule = store
            .save_activity_rule(
                &ActivityRuleDraft {
                    list: ActivityRuleList::Ignore,
                    kind: ActivityRuleKind::App,
                    name: "Spotify".into(),
                    value: "com.spotify.client".into(),
                },
                1,
            )
            .unwrap();
        assert!(activity_rule_matches(&rule, "com.spotify.client", ""));
        runtime.reload_rules();
        let mut core = RecorderCore::new(store.activity_rules().unwrap(), 5);
        core.handle_event(app("com.spotify.client", "Spotify"), 0);
        core.finish(60_000);
        flush(&store, &mut core);
        let day = store.activity_spans(0, 100_000).unwrap();
        assert!(day.is_empty(), "ignored app span must never be stored");
        drop(runtime);
    }

    #[test]
    fn quay_canonical_app_id_is_own_even_if_configured_id_differs() {
        let own_pid = 4242;
        let mut core = RecorderCore::new(vec![], 5).with_own_identity(own_pid, "dev.other");
        core.handle_event(
            ActivityEvent::AppChanged(AppInfo {
                app_id: DEFAULT_QUAY_APP_ID.into(),
                app_name: "Quay".into(),
                pid: 999,
            }),
            0,
        );
        core.finish(10_000);
        assert!(core.take_pending().is_empty());
    }

    #[test]
    fn settings_save_load_round_trip() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        let settings = TrackingSettings {
            mode: TrackingMode::OnDemand,
            shortcut: "Ctrl+Shift+K".into(),
            idle_pause_minutes: 15,
            retention_days: 90,
            shortest_activity_seconds: 120,
            disabled_browsers: vec![],
            read_browser_sites: false,
            read_chromium_history: false,
        };
        let saved = normalise_settings(settings).unwrap();
        store.set_kv(SETTINGS_SCOPE, KEY_TRACKING, &saved).unwrap();
        let loaded = load_settings(&store);
        assert_eq!(loaded, saved);
        assert_eq!(loaded.mode, TrackingMode::OnDemand);
        assert_eq!(loaded.idle_pause_minutes, 15);
        assert_eq!(loaded.retention_days, 90);
    }

    #[test]
    fn open_snapshot_is_updated_then_replaced_by_the_final_span() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("a.app", "A"), 0);
        core.handle_event(title("a.app", "Doc"), 1_000);
        let mut tracked = None;
        sync_open_snapshot(&store, &mut core, &mut tracked, 4_000);
        let first = store.activity_spans(0, 100_000).unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].started, 1_000);
        assert_eq!(first[0].ended, 4_000);
        let row_id = tracked.map(|(_, id)| id).unwrap_or(0);
        assert!(row_id > 0);

        sync_open_snapshot(&store, &mut core, &mut tracked, 10_000);
        let updated = store.activity_spans(0, 100_000).unwrap();
        assert_eq!(updated.len(), 1);
        assert_eq!(updated[0].id, row_id);
        assert_eq!(updated[0].ended, 10_000);

        core.handle_event(app("b.app", "B"), 12_000);
        sync_open_snapshot(&store, &mut core, &mut tracked, 12_000);
        let final_spans = store.activity_spans(0, 100_000).unwrap();
        assert_eq!(final_spans.len(), 1, "spans: {final_spans:?}");
        assert_eq!(final_spans[0].started, 1_000);
        assert_eq!(final_spans[0].ended, 12_000);
        assert_eq!(final_spans[0].title.as_deref(), Some("Doc"));
        assert!(tracked.is_none());
    }

    fn temp_db_path(name: &str) -> std::path::PathBuf {
        use std::sync::atomic::AtomicUsize;
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        std::env::temp_dir().join(format!(
            "quay-activity-{name}-{}-{}.db",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ))
    }

    fn cleanup_db(path: &std::path::Path) {
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    fn mock_app_with_events() -> tauri::App<tauri::test::MockRuntime> {
        let app =
            tauri::test::mock_builder().build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
        tauri_specta::Builder::<tauri::test::MockRuntime>::new()
            .events(tauri_specta::collect_events![TrackingStatusChanged, CacheChanged])
            .mount_events(&app)
            .unwrap();
        app
    }

    fn manual_clock(start: i64) -> (Arc<std::sync::atomic::AtomicI64>, Arc<dyn Fn() -> i64 + Send + Sync>) {
        let value = Arc::new(std::sync::atomic::AtomicI64::new(start));
        let clock_value = value.clone();
        let clock: Arc<dyn Fn() -> i64 + Send + Sync> = Arc::new(move || clock_value.load(Ordering::SeqCst));
        (value, clock)
    }

    fn test_recorder_task(
        store: Store,
        clock: Arc<dyn Fn() -> i64 + Send + Sync>,
        cancel: CancellationToken,
    ) -> RecorderTask {
        let (wake_tx, wake_rx) = mpsc::channel(1);
        let sink = Arc::new(EventSink::new(wake_tx, clock.clone()));
        let (_control_tx, control_rx) = mpsc::channel(4);
        let (_rules_tx, rules_rx) = watch::channel(None);
        RecorderTask {
            store,
            settings: TrackingSettings::default(),
            cancel,
            control_rx,
            rules_rx,
            browsers_rx: watch::channel(vec![]).1,
            idle_pause_rx: watch::channel(5).1,
            shared_disabled: Arc::new(StdMutex::new(BTreeSet::new())),
            context_rx: watch::channel(None).1,
            overlay_rx: watch::channel(false).1,
            own_app_id: DEFAULT_QUAY_APP_ID.into(),
            sink,
            wake_rx,
            idle_state: Arc::new(|| IdleState::Unavailable),
            emit_changed: Arc::new(|| {}),
            watcher: None,
            tick: Duration::from_millis(5),
            clock,
            generation: 0,
            publish_current: None,
        }
    }

    #[test]
    fn flush_retries_spans_after_an_insert_failure() {
        let path = temp_db_path("flush");
        let store = Store::open(&path).unwrap();
        let blocker = rusqlite::Connection::open(&path).unwrap();
        blocker
            .execute_batch(
                "CREATE TRIGGER block_activity_insert BEFORE INSERT ON activity_spans
                 BEGIN SELECT RAISE(ABORT, 'blocked'); END;",
            )
            .unwrap();
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("a.app", "A"), 0);
        core.finish(10_000);
        assert!(!flush(&store, &mut core));
        assert_eq!(core.pending_len(), 1);
        assert!(store.activity_spans(0, 20_000).unwrap().is_empty());
        blocker.execute_batch("DROP TRIGGER block_activity_insert;").unwrap();
        assert!(flush(&store, &mut core));
        assert_eq!(core.pending_len(), 0);
        assert_eq!(store.activity_spans(0, 20_000).unwrap().len(), 1);
        drop(blocker);
        drop(store);
        cleanup_db(&path);
    }

    #[test]
    fn pending_buffer_is_bounded() {
        let mut core = RecorderCore::new(vec![], 5);
        for index in 0..(PENDING_CAPACITY as i64 + 5) {
            core.push_pending(NewActivitySpan {
                started: index * 10,
                ended: index * 10 + 5,
                app_id: "a.app".into(),
                app_name: "A".into(),
                title: None,
                url: None,
                site: None,
                ticket_key: None,
                ticket_summary: None,
            });
        }
        assert_eq!(core.pending_len(), PENDING_CAPACITY);
        let spans = core.take_pending();
        assert_eq!(spans.len(), PENDING_CAPACITY);
        assert_eq!(spans[0].started, 50);
    }

    #[test]
    fn snapshot_delete_failure_keeps_tracking_and_adds_no_second_row() {
        let path = temp_db_path("snapshot");
        let store = Store::open(&path).unwrap();
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("a.app", "A"), 0);
        core.handle_event(title("a.app", "Doc"), 1_000);
        let mut tracked = None;
        sync_open_snapshot(&store, &mut core, &mut tracked, 4_000);
        let old_id = tracked.expect("snapshot tracked").1;
        let blocker = rusqlite::Connection::open(&path).unwrap();
        blocker
            .execute_batch(
                "CREATE TRIGGER block_activity_delete BEFORE DELETE ON activity_spans
                 BEGIN SELECT RAISE(ABORT, 'blocked'); END;",
            )
            .unwrap();
        core.handle_event(app("b.app", "B"), 12_000);
        let _ = sync_open_snapshot(&store, &mut core, &mut tracked, 15_000);
        assert!(tracked.is_some(), "tracked row stays until delete succeeds");
        let spans = store.activity_spans(0, 100_000).unwrap();
        assert_eq!(spans.len(), 1, "no second snapshot while old tracked: {spans:?}");
        assert_eq!(spans[0].id, old_id);
        blocker.execute_batch("DROP TRIGGER block_activity_delete;").unwrap();
        let _ = sync_open_snapshot(&store, &mut core, &mut tracked, 16_000);
        let spans = store.activity_spans(0, 100_000).unwrap();
        assert_eq!(spans.len(), 2, "spans: {spans:?}");
        assert!(spans.iter().all(|span| span.id != old_id));
        assert!(
            spans.iter().any(|span| span.app_id == "a.app" && span.started == 1_000 && span.ended == 12_000)
        );
        assert!(spans.iter().any(|span| span.app_id == "b.app"));
        assert!(tracked.is_some());
        drop(blocker);
        drop(store);
        cleanup_db(&path);
    }

    #[test]
    fn settings_transaction_persists_first_and_rolls_back_on_apply_failure() {
        let previous = TrackingSettings::default();
        let next = TrackingSettings { retention_days: 7, ..previous.clone() };
        let calls = std::cell::RefCell::new(Vec::new());
        let result = save_settings_transaction(
            &previous,
            &next,
            |settings| {
                calls.borrow_mut().push(("persist", settings.retention_days));
                Ok(())
            },
            |settings| {
                calls.borrow_mut().push(("apply", settings.retention_days));
                if settings.retention_days == 7 { Err("apply failed".into()) } else { Ok(()) }
            },
        );
        assert_eq!(result, Err("apply failed".into()));
        assert_eq!(&*calls.borrow(), &[("persist", 7), ("apply", 7), ("persist", 30), ("apply", 30)]);

        let calls = std::cell::RefCell::new(Vec::new());
        let result = save_settings_transaction(
            &previous,
            &next,
            |settings| {
                calls.borrow_mut().push(("persist", settings.retention_days));
                Err("persist failed".into())
            },
            |settings| {
                calls.borrow_mut().push(("apply", settings.retention_days));
                Ok(())
            },
        );
        assert_eq!(result, Err("persist failed".into()));
        assert_eq!(&*calls.borrow(), &[("persist", 7)]);
    }

    #[test]
    fn lost_shortcut_registration_is_replanned() {
        let shortcut = parse_shortcut("⌥⌘T", ShortcutStyle::Symbols).unwrap().shortcut();
        let other = parse_shortcut("Ctrl+Shift+K", ShortcutStyle::Words).unwrap().shortcut();
        let state = ShortcutRegistration { desired: Some(shortcut), registered: Some(shortcut) };
        let (planned, action) = plan_shortcut_change(state, Some(shortcut), |_| false);
        assert_eq!(planned.registered, None);
        assert_eq!(action, ShortcutAction::Change { unregister: None, register: Some(shortcut) });
        let (planned, action) = plan_shortcut_change(state, Some(shortcut), |_| true);
        assert_eq!(planned.registered, Some(shortcut));
        assert_eq!(action, ShortcutAction::None);
        let (planned, action) = plan_shortcut_change(state, Some(other), |_| true);
        assert_eq!(planned.desired, Some(other));
        assert_eq!(action, ShortcutAction::Change { unregister: Some(shortcut), register: Some(other) });
        let (planned, action) = plan_shortcut_change(state, None, |_| true);
        assert_eq!(planned.registered, Some(shortcut));
        assert_eq!(action, ShortcutAction::Change { unregister: Some(shortcut), register: None });
    }

    #[tokio::test]
    async fn lowering_retention_prunes_immediately_from_90_to_7_days() {
        let store = Store::open_in_memory().unwrap();
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store.clone(), sup);
        let old = now_ms() - 15 * DAY_MS;
        store
            .insert_activity_spans(&[NewActivitySpan {
                started: old,
                ended: old + 10_000,
                app_id: "a.app".into(),
                app_name: "A".into(),
                title: None,
                url: None,
                site: None,
                ticket_key: None,
                ticket_summary: None,
            }])
            .unwrap();
        assert_eq!(store.activity_spans(0, i64::MAX).unwrap().len(), 1);
        let app = mock_app_with_events();
        let handle = app.handle();
        let mut settings = runtime.settings();
        settings.mode = TrackingMode::Off;
        settings.retention_days = 90;
        runtime.save_settings(handle, settings.clone()).await.unwrap();
        assert_eq!(store.activity_spans(0, i64::MAX).unwrap().len(), 1);
        settings.retention_days = 7;
        runtime.save_settings(handle, settings).await.unwrap();
        assert!(store.activity_spans(0, i64::MAX).unwrap().is_empty());
    }

    #[tokio::test]
    async fn concurrent_saves_wait_for_the_whole_save_sequence() {
        let store = Store::open_in_memory().unwrap();
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = Arc::new(TrackingRuntime::new(store, sup));
        let app = mock_app_with_events();
        let handle = app.handle().clone();
        let guard = runtime.save_lock.lock().await;
        let mut settings = runtime.settings();
        settings.retention_days = 7;
        let task_runtime = runtime.clone();
        let task_handle = handle.clone();
        let task_settings = settings.clone();
        let task = tokio::spawn(async move { task_runtime.save_settings(&task_handle, task_settings).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(runtime.settings().retention_days, 30);
        drop(guard);
        task.await.unwrap().unwrap();
        assert_eq!(runtime.settings().retention_days, 7);
    }

    #[tokio::test]
    async fn reload_rules_keeps_previous_rules_on_a_store_error() {
        let path = temp_db_path("rules-error");
        let store = Store::open(&path).unwrap();
        let saved = store
            .save_activity_rule(
                &ActivityRuleDraft {
                    list: ActivityRuleList::Ignore,
                    kind: ActivityRuleKind::App,
                    name: "Spotify".into(),
                    value: "com.spotify.client".into(),
                },
                1,
            )
            .unwrap();
        let previous = vec![saved];
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store.clone(), sup);
        let (control_tx, _control_rx) = mpsc::channel(1);
        let (rules_tx, rules_rx) = watch::channel(Some(previous.clone()));
        let (_done_tx, done_rx) = watch::channel(false);
        runtime.active.lock().unwrap().replace(ActiveRun {
            cancel: CancellationToken::new(),
            control: control_tx,
            rules: rules_tx,
            browsers: watch::channel(vec![]).0,
            idle_pause: watch::channel(5).0,
            context: watch::channel(None).0,
            overlay: watch::channel(false).0,
            done: done_rx,
        });
        let blocker = rusqlite::Connection::open(&path).unwrap();
        blocker.execute_batch("DROP TABLE activity_rules;").unwrap();
        runtime.reload_rules();
        assert_eq!(*rules_rx.borrow(), Some(previous));
        drop(blocker);
        drop(runtime);
        drop(store);
        cleanup_db(&path);
    }

    #[tokio::test]
    async fn recorder_does_not_start_when_rules_cannot_be_loaded() {
        let path = temp_db_path("rules-load-error");
        let store = Store::open(&path).unwrap();
        let blocker = rusqlite::Connection::open(&path).unwrap();
        blocker.execute_batch("DROP TABLE activity_rules;").unwrap();
        let (_value, clock) = manual_clock(0);
        let task = test_recorder_task(store.clone(), clock, CancellationToken::new());
        let result = tokio::time::timeout(Duration::from_millis(300), run_recorder_task(task)).await;
        assert!(result.is_ok(), "recorder must stop when rules cannot be loaded");
        assert!(store.activity_spans(0, i64::MAX).unwrap().is_empty());
        drop(blocker);
        drop(store);
        cleanup_db(&path);
    }

    #[tokio::test]
    async fn delete_day_waits_for_a_stopped_recorder_flush() {
        let store = Store::open_in_memory().unwrap();
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store.clone(), sup);
        let (done_tx, done_rx) = watch::channel(false);
        runtime.retired.lock().unwrap().push(done_rx);
        let store_for_flush = store.clone();
        let flush_task = tokio::spawn(async move {
            tokio::task::yield_now().await;
            store_for_flush
                .insert_activity_spans(&[NewActivitySpan {
                    started: 1_000,
                    ended: 5_000,
                    app_id: "a.app".into(),
                    app_name: "A".into(),
                    title: None,
                    url: None,
                    site: None,
                    ticket_key: None,
                    ticket_summary: None,
                }])
                .unwrap();
            let _ = done_tx.send_replace(true);
        });
        runtime.delete_day(0, 10_000).await.unwrap();
        flush_task.await.unwrap();
        assert!(store.activity_spans(0, 10_000).unwrap().is_empty());
    }

    #[tokio::test]
    async fn rule_update_reaches_an_active_recorder_and_drops_ignored_activity() {
        let store = Store::open_in_memory().unwrap();
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store.clone(), sup);
        let (clock_value, clock) = manual_clock(0);
        let (wake_tx, wake_rx) = mpsc::channel(1);
        let sink = Arc::new(EventSink::new(wake_tx, clock.clone()));
        let (control_tx, control_rx) = mpsc::channel(4);
        let (rules_tx, rules_rx) = watch::channel(None);
        let (done_tx, done_rx) = watch::channel(false);
        let cancel = CancellationToken::new();
        let (context_tx, context_rx) = watch::channel(None);
        runtime.active.lock().unwrap().replace(ActiveRun {
            cancel: cancel.clone(),
            control: control_tx,
            rules: rules_tx,
            browsers: watch::channel(vec![]).0,
            idle_pause: watch::channel(5).0,
            context: context_tx,
            overlay: watch::channel(false).0,
            done: done_rx,
        });
        let task = tokio::spawn(run_recorder_task(RecorderTask {
            store: store.clone(),
            settings: TrackingSettings::default(),
            cancel: cancel.clone(),
            control_rx,
            rules_rx,
            browsers_rx: watch::channel(vec![]).1,
            idle_pause_rx: watch::channel(5).1,
            shared_disabled: runtime.disabled_browsers.clone(),
            context_rx,
            overlay_rx: watch::channel(false).1,
            own_app_id: DEFAULT_QUAY_APP_ID.into(),
            sink: sink.clone(),
            wake_rx,
            idle_state: Arc::new(|| IdleState::Unavailable),
            emit_changed: Arc::new(|| {}),
            watcher: None,
            tick: Duration::from_millis(5),
            clock,
            generation: 0,
            publish_current: None,
        }));
        tokio::time::sleep(Duration::from_millis(20)).await;
        sink.push(app("com.spotify.client", "Spotify"));
        tokio::time::sleep(Duration::from_millis(20)).await;
        store
            .save_activity_rule(
                &ActivityRuleDraft {
                    list: ActivityRuleList::Ignore,
                    kind: ActivityRuleKind::App,
                    name: "Spotify".into(),
                    value: "com.spotify.client".into(),
                },
                1,
            )
            .unwrap();
        runtime.reload_rules();
        clock_value.store(5_000, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(30)).await;
        cancel.cancel();
        task.await.unwrap();
        drop(done_tx);
        let spans = store.activity_spans(0, i64::MAX).unwrap();
        assert!(spans.is_empty(), "ignored activity must not reach the store: {spans:?}");
    }

    #[test]
    fn current_activity_carries_the_site_and_the_viewed_ticket() {
        let current = CurrentActivity::from(OpenInfo {
            generation: 3,
            started: 1_000,
            app_id: DEFAULT_QUAY_APP_ID.into(),
            app_name: "Quay".into(),
            title: None,
            url: Some("https://jira.halden.example/browse".into()),
            site: Some("jira.halden.example".into()),
            ticket_key: Some("HAL-482".into()),
            ticket_summary: Some("Pallet scanner sync failing".into()),
        });
        assert_eq!(current.site.as_deref(), Some("jira.halden.example"));
        assert_eq!(current.ticket_key.as_deref(), Some("HAL-482"));
        assert_eq!(current.ticket_summary.as_deref(), Some("Pallet scanner sync failing"));
        assert_eq!(current.started, 1_000);
    }

    #[tokio::test]
    async fn current_activity_follows_the_open_span_and_clears_on_stop() {
        let store = Store::open_in_memory().unwrap();
        let (clock_value, clock) = manual_clock(0);
        let (wake_tx, wake_rx) = mpsc::channel(1);
        let sink = Arc::new(EventSink::new(wake_tx, clock.clone()));
        let (control_tx, control_rx) = mpsc::channel(4);
        let (rules_tx, rules_rx) = watch::channel(None);
        let (_done_tx, done_rx) = watch::channel(false);
        let cancel = CancellationToken::new();
        let (context_tx, context_rx) = watch::channel(None);
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store.clone(), sup);
        runtime.active.lock().unwrap().replace(ActiveRun {
            cancel: cancel.clone(),
            control: control_tx,
            rules: rules_tx,
            browsers: watch::channel(vec![]).0,
            idle_pause: watch::channel(5).0,
            context: context_tx,
            overlay: watch::channel(false).0,
            done: done_rx,
        });
        let current = Arc::new(StdMutex::new(None));
        let current_for_publish = current.clone();
        let publish: PublishCurrent = Arc::new(move |generation: u64, info: Option<OpenInfo>| {
            let next = info.map(CurrentActivity::from);
            let _ = generation;
            *current_for_publish.lock().unwrap() = next;
        });
        let task = tokio::spawn(run_recorder_task(RecorderTask {
            store,
            settings: TrackingSettings::default(),
            cancel: cancel.clone(),
            control_rx,
            rules_rx,
            browsers_rx: watch::channel(vec![]).1,
            idle_pause_rx: watch::channel(5).1,
            shared_disabled: runtime.disabled_browsers.clone(),
            context_rx,
            overlay_rx: watch::channel(false).1,
            own_app_id: DEFAULT_QUAY_APP_ID.into(),
            sink: sink.clone(),
            wake_rx,
            idle_state: Arc::new(|| IdleState::Unavailable),
            emit_changed: Arc::new(|| {}),
            watcher: None,
            tick: Duration::from_millis(5),
            clock,
            generation: 81,
            publish_current: Some(publish),
        }));
        tokio::time::sleep(Duration::from_millis(20)).await;
        clock_value.store(1_000, Ordering::SeqCst);
        sink.push(app("com.apple.Safari", "Safari"));
        sink.push(title("com.apple.Safari", "Jira"));
        tokio::time::sleep(Duration::from_millis(30)).await;
        let active = current.lock().unwrap().clone();
        assert_eq!(
            active,
            Some(CurrentActivity {
                app_id: "com.apple.Safari".into(),
                app_name: "Safari".into(),
                title: Some("Jira".into()),
                site: None,
                ticket_key: None,
                ticket_summary: None,
                started: 1_000,
            })
        );
        // Pausing closes the open span and clears the current activity.
        sink.push(ActivityEvent::Paused(PauseReason::SessionInactive));
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(current.lock().unwrap().is_none());
        cancel.cancel();
        task.await.unwrap();
        assert!(current.lock().unwrap().is_none(), "stopping clears the current activity");
    }

    #[test]
    fn old_recorder_generation_cannot_clear_newer_current_activity() {
        let mut slot = CurrentSlot { generation: 2, activity: None };
        let newer = CurrentActivity {
            app_id: "a.app".into(),
            app_name: "A".into(),
            title: Some("Doc".into()),
            site: None,
            ticket_key: None,
            ticket_summary: None,
            started: 1_000,
        };
        slot.publish(2, Some(newer.clone()));
        assert_eq!(slot.activity, Some(newer.clone()));
        // A stopping older recorder publishing None must not clear the new value.
        slot.publish(1, None);
        assert_eq!(slot.activity, Some(newer.clone()));
        // The matching generation can still clear or replace it.
        slot.publish(2, None);
        assert_eq!(slot.activity, None);
    }

    #[test]
    fn tray_snapshot_keeps_the_last_app_while_quay_is_frontmost_without_context() {
        let mut core = RecorderCore::new(vec![], 5).with_own_identity(4242, "app.quay.desktop");
        core.handle_event(app("com.apple.Safari", "Safari"), 1_000);
        core.handle_event(title("com.apple.Safari", "Jira board"), 1_000);
        let safari = core.tray_snapshot().expect("Safari is current");
        assert_eq!(safari.app_name, "Safari");
        assert_eq!(safari.title.as_deref(), Some("Jira board"));

        // Quay's own window becoming frontmost closes the Safari span and the
        // popover falls back to showing Safari as the last activity.
        core.handle_event(
            ActivityEvent::AppChanged(AppInfo {
                app_id: "app.quay.desktop".into(),
                app_name: "Quay".into(),
                pid: 4242,
            }),
            5_000,
        );
        assert!(core.open_snapshot().is_none(), "Quay is not recorded as a plain app");
        let shown = core.tray_snapshot().expect("last app remains visible");
        assert_eq!(shown.app_name, "Safari");
        assert_eq!(shown.started, 1_000);

        // A ticket context replaces the fallback with the ticket span.
        core.set_context(
            Some(ActivityContext { ticket_key: "HAL-482".into(), summary: "Scanner sync".into() }),
            6_000,
        );
        let ticket = core.tray_snapshot().expect("ticket context is current");
        assert_eq!(ticket.ticket_key.as_deref(), Some("HAL-482"));

        // Pausing clears the display instead of showing stale activity.
        core.handle_event(ActivityEvent::Paused(PauseReason::SessionInactive), 8_000);
        assert!(core.tray_snapshot().is_none());
    }

    #[test]
    fn popover_overlay_keeps_the_previous_app_recording_until_it_hides() {
        let mut core = RecorderCore::new(vec![], 5).with_own_identity(4242, "app.quay.desktop");
        core.handle_event(app("com.apple.Safari", "Safari"), 1_000);
        core.handle_event(title("com.apple.Safari", "Jira board"), 1_000);
        core.set_overlay(true, 2_000);
        core.handle_event(
            ActivityEvent::AppChanged(AppInfo {
                app_id: "app.quay.desktop".into(),
                app_name: "Quay".into(),
                pid: 4242,
            }),
            5_000,
        );
        // The own event is deferred: Safari's open span keeps running.
        let open = core.open_snapshot().expect("Safari still open under the overlay");
        assert_eq!(open.app_name, "Safari");
        assert_eq!(open.started, 1_000);

        // Hiding the popover closes Safari at that time and keeps the display
        // fallback until another app becomes active.
        core.set_overlay(false, 7_000);
        assert!(core.open_snapshot().is_none());
        assert_eq!(core.tray_snapshot().map(|info| info.app_name), Some("Safari".into()));
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1, "spans: {spans:?}");
        assert_eq!(spans[0].app_id, "com.apple.Safari");
        assert_eq!(spans[0].started, 1_000);
        assert_eq!(spans[0].ended, 7_000);
    }

    #[tokio::test]
    async fn runtime_current_activity_survives_context_and_mode_updates() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store, sup);
        let tauri_app = mock_app_with_events();
        let handle = tauri_app.handle();
        let mut settings = runtime.settings();
        settings.mode = TrackingMode::Automatic;
        runtime.save_settings(handle, settings).await.unwrap();

        async fn wait_until(runtime: &TrackingRuntime, check: impl Fn(Option<&CurrentActivity>) -> bool) {
            let deadline = std::time::Instant::now() + Duration::from_secs(3);
            while std::time::Instant::now() < deadline {
                if check(runtime.current_activity().as_ref()) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("timed out waiting for current activity: {:?}", runtime.current_activity());
        }

        runtime.inject_test_event(app("com.apple.Safari", "Safari"));
        runtime.inject_test_event(title("com.apple.Safari", "Jira board"));
        wait_until(&runtime, |current| {
            current.is_some_and(|current| {
                current.app_name == "Safari" && current.title.as_deref() == Some("Jira board")
            })
        })
        .await;
        let started = runtime.current_activity().expect("current").started;

        runtime.set_context(Some(ActivityContext {
            ticket_key: "HAL-482".into(),
            summary: "Scanner sync".into(),
        }));
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(
            runtime.current_activity().map(|current| (current.app_name, current.started)),
            Some(("Safari".into(), started))
        );

        runtime.set_mode(handle, TrackingMode::Automatic).await.unwrap();
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(
            runtime.current_activity().map(|current| (current.app_name, current.started)),
            Some(("Safari".into(), started))
        );

        // While the tray popover overlay is visible, Quay's own activation is
        // deferred and Safari stays current.
        runtime.set_context(None);
        runtime.set_popover_overlay(true);
        let own_event = ActivityEvent::AppChanged(AppInfo {
            app_id: "app.quay.desktop".into(),
            app_name: "Quay".into(),
            pid: 4242,
        });
        runtime.inject_test_event(own_event.clone());
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(
            runtime.current_activity().map(|current| (current.app_name, current.started)),
            Some(("Safari".into(), started))
        );

        // Hiding the popover reconciles the deferred own event and keeps the
        // last-app display fallback on a non-ticket screen.
        runtime.set_popover_overlay(false);
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(
            runtime.current_activity().map(|current| (current.app_name, current.started)),
            Some(("Safari".into(), started))
        );

        // A plain own activation without the overlay also keeps the display
        // fallback while recording no Quay app time.
        runtime.inject_test_event(own_event);
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(
            runtime.current_activity().map(|current| (current.app_name, current.started)),
            Some(("Safari".into(), started))
        );

        runtime.set_mode(handle, TrackingMode::Off).await.unwrap();
        wait_until(&runtime, |current| current.is_none()).await;
    }

    #[tokio::test]
    async fn set_mode_re_reads_latest_settings_inside_the_save_lock() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        let sup = Supervisor::new(tokio::runtime::Handle::current());
        let runtime = TrackingRuntime::new(store, sup);
        let app = mock_app_with_events();
        let handle = app.handle();
        let mut settings = runtime.settings();
        settings.mode = TrackingMode::Off;
        settings.idle_pause_minutes = 10;
        settings.retention_days = 7;
        let saved = runtime.save_settings(handle, settings).await.unwrap();
        assert_eq!(saved.mode, TrackingMode::Off);
        let changed = runtime.set_mode(handle, TrackingMode::Automatic).await.unwrap();
        assert_eq!(changed.mode, TrackingMode::Automatic);
        assert_eq!(changed.idle_pause_minutes, 10);
        assert_eq!(changed.retention_days, 7);
        assert_eq!(changed.shortcut, saved.shortcut);
        assert_eq!(runtime.settings().mode, TrackingMode::Automatic);
    }

    #[test]
    fn idle_unavailable_and_transient_errors_do_not_pause_or_resume_silently() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("com.apple.Safari", "Safari"), 0);
        // 7 minutes idle is beyond the 5 minute threshold, but an unavailable
        // source must not guess; the span stays open.
        core.tick(600_000, IdleState::Unavailable);
        assert!(core.open.is_some());
        core.tick(660_000, IdleState::TransientError);
        assert!(core.open.is_some());
        // A real Seconds reading then trims and pauses normally.
        core.tick(700_000, IdleState::Seconds(420));
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].ended, 700_000 - 120_000);
        // Once idle-paused, a transient failure does not resume it.
        core.tick(710_000, IdleState::TransientError);
        assert!(core.open.is_none());
        core.tick(720_000, IdleState::Seconds(1));
        assert!(core.open.is_some());
    }

    #[test]
    fn browser_snapshot_is_atomic_and_private_windows_store_no_title_url_or_site() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("com.google.Chrome", "Chrome"), 0);
        core.handle_event(
            ActivityEvent::BrowserSnapshot {
                app_id: "com.google.Chrome".into(),
                title: "Docs".into(),
                page: Some(quay_platform::activity::BrowserPage {
                    url: Some("https://docs.example.com/a".into()),
                    site: Some("docs.example.com".into()),
                }),
                private: false,
                late_since_ms: None,
            },
            1_000,
        );
        // Title and page change together in one event; no stale page inherited.
        core.handle_event(
            ActivityEvent::BrowserSnapshot {
                app_id: "com.google.Chrome".into(),
                title: "Jira".into(),
                page: Some(quay_platform::activity::BrowserPage {
                    url: Some("https://jira.example.com/b".into()),
                    site: Some("jira.example.com".into()),
                }),
                private: false,
                late_since_ms: None,
            },
            20_000,
        );
        core.handle_event(
            ActivityEvent::BrowserSnapshot {
                app_id: "com.google.Chrome".into(),
                title: "Secret private title".into(),
                page: Some(quay_platform::activity::BrowserPage {
                    url: Some("https://secret.example.com/x".into()),
                    site: Some("secret.example.com".into()),
                }),
                private: true,
                late_since_ms: None,
            },
            40_000,
        );
        core.finish(60_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 3, "spans: {spans:?}");
        assert_eq!(spans[0].title.as_deref(), Some("Docs"));
        assert_eq!(spans[0].site.as_deref(), Some("docs.example.com"));
        assert_eq!(spans[1].title.as_deref(), Some("Jira"));
        assert_eq!(spans[1].site.as_deref(), Some("jira.example.com"));
        assert_eq!(spans[2].title, None);
        assert_eq!(spans[2].url, None);
        assert_eq!(spans[2].site, None);
        assert_eq!(spans[2].app_id, "com.google.Chrome");
        assert_eq!(spans[2].started, 40_000);
        assert_eq!(spans[2].ended, 60_000);
    }

    #[test]
    fn helium_and_other_chromium_snapshots_store_title_url_and_site() {
        for (app_id, app_name) in
            [("net.imput.helium", "Helium"), ("com.example.CustomChromium", "Custom Browser")]
        {
            let mut core = RecorderCore::new(vec![], 5);
            core.handle_event(app(app_id, app_name), 0);
            core.handle_event(
                ActivityEvent::BrowserSnapshot {
                    app_id: app_id.into(),
                    title: "Inbox - Gmail".into(),
                    page: Some(quay_platform::activity::BrowserPage {
                        url: Some("https://mail.google.com/mail/u/0/".into()),
                        site: Some("mail.google.com".into()),
                    }),
                    private: false,
                    late_since_ms: None,
                },
                1_000,
            );
            core.finish(10_000);
            let spans = core.take_pending();
            assert_eq!(spans.len(), 1, "{app_name}: {spans:?}");
            assert_eq!(spans[0].title.as_deref(), Some("Inbox - Gmail"));
            assert_eq!(spans[0].url.as_deref(), Some("https://mail.google.com/mail/u/0/"));
            assert_eq!(spans[0].site.as_deref(), Some("mail.google.com"));
        }
    }

    #[test]
    fn browser_app_change_never_inherits_previous_page_or_title() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("com.google.Chrome", "Chrome"), 0);
        core.handle_event(
            ActivityEvent::BrowserSnapshot {
                app_id: "com.google.Chrome".into(),
                title: "Old page".into(),
                page: Some(quay_platform::activity::BrowserPage {
                    url: Some("https://old.example.com/a".into()),
                    site: Some("old.example.com".into()),
                }),
                private: false,
                late_since_ms: None,
            },
            1_000,
        );
        // A reactivation of the same browser before any snapshot arrives must
        // not create a span with the old page/title.
        core.handle_event(app("com.google.Chrome", "Chrome"), 20_000);
        core.finish(30_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 2, "spans: {spans:?}");
        assert_eq!(spans[0].ended, 20_000);
        assert_eq!(spans[1].title, None);
        assert_eq!(spans[1].url, None);
        assert_eq!(spans[1].site, None);
    }

    #[test]
    fn no_active_window_and_watcher_failure_close_recording() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("a.app", "A"), 0);
        core.handle_event(ActivityEvent::NoActiveWindow, 10_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].ended, 10_000);
        core.handle_event(app("b.app", "B"), 20_000);
        core.handle_event(ActivityEvent::WatcherFailed { message: "boom".into() }, 25_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1, "spans: {spans:?}");
        assert_eq!(spans[0].app_id, "b.app");
        assert_eq!(spans[0].started, 20_000);
        assert_eq!(spans[0].ended, 25_000);
    }

    #[test]
    fn runtime_is_send_and_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<TrackingRuntime>();
        assert_send_sync::<TrackingStatus>();
    }

    #[test]
    fn recording_status_follows_mode_and_support() {
        assert!(recording_for(TrackingMode::Automatic, true, false));
        assert!(recording_for(TrackingMode::OnDemand, true, true));
        assert!(!recording_for(TrackingMode::OnDemand, true, false));
        assert!(!recording_for(TrackingMode::Off, true, true));
        assert!(!recording_for(TrackingMode::Automatic, false, true));
    }
    #[test]
    fn browser_page_is_stored_with_title_site_and_url_and_splits_on_change() {
        let mut core = RecorderCore::new(vec![], 5);
        core.handle_event(app("com.google.Chrome", "Chrome"), 0);
        core.handle_event(title("com.google.Chrome", "Docs"), 1_000);
        core.handle_event(
            page("com.google.Chrome", Some("https://docs.example.com/a"), Some("docs.example.com")),
            1_000,
        );
        core.handle_event(
            page("com.google.Chrome", Some("https://jira.example.com/b"), Some("jira.example.com")),
            20_000,
        );
        core.finish(40_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 2, "spans: {spans:?}");
        assert_eq!(spans[0].title.as_deref(), Some("Docs"));
        assert_eq!(spans[0].url.as_deref(), Some("https://docs.example.com/a"));
        assert_eq!(spans[0].site.as_deref(), Some("docs.example.com"));
        assert_eq!(spans[0].started, 1_000);
        assert_eq!(spans[0].ended, 20_000);
        assert_eq!(spans[1].url.as_deref(), Some("https://jira.example.com/b"));
        assert_eq!(spans[1].site.as_deref(), Some("jira.example.com"));
        assert_eq!(spans[1].started, 20_000);
        assert_eq!(spans[1].ended, 40_000);
    }

    #[test]
    fn site_rules_filter_browser_spans_and_only_accepts_site_or_app() {
        let ignore = vec![rule(ActivityRuleList::Ignore, ActivityRuleKind::Site, "youtube.com")];
        let mut core = RecorderCore::new(ignore, 5);
        for event in browser_with_page("net.imput.helium", "Helium", "www.youtube.com") {
            core.handle_event(event, 0);
        }
        core.handle_event(
            page("net.imput.helium", Some("https://docs.example.com/a"), Some("docs.example.com")),
            10_000,
        );
        core.finish(20_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1, "spans: {spans:?}");
        assert_eq!(spans[0].site.as_deref(), Some("docs.example.com"));
        assert_eq!(spans[0].started, 10_000);

        let only = vec![
            rule(ActivityRuleList::Only, ActivityRuleKind::Site, "youtube.com"),
            rule(ActivityRuleList::Only, ActivityRuleKind::App, "com.microsoft.VSCode"),
        ];
        let mut core = RecorderCore::new(only, 5);
        for event in browser_with_page("com.google.Chrome", "Chrome", "music.youtube.com") {
            core.handle_event(event, 0);
        }
        // Same app, site not listed: not allowed in Only mode.
        core.handle_event(app("com.apple.Safari", "Safari"), 5_000);
        core.handle_event(
            page("com.apple.Safari", Some("https://docs.example.com/a"), Some("docs.example.com")),
            5_000,
        );
        // App listed: allowed even without a listed site.
        core.handle_event(app("com.microsoft.VSCode", "VS Code"), 20_000);
        core.finish(30_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 2, "spans: {spans:?}");
        assert_eq!(spans[0].site.as_deref(), Some("music.youtube.com"));
        assert_eq!(spans[0].ended, 5_000);
        assert_eq!(spans[1].app_id, "com.microsoft.VSCode");
        assert_eq!(spans[1].started, 20_000);
    }

    #[test]
    fn open_snapshot_applies_site_rules_before_storage() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        let rules = vec![rule(ActivityRuleList::Ignore, ActivityRuleKind::Site, "youtube.com")];
        let mut core = RecorderCore::new(rules, 5);
        for event in browser_with_page("com.google.Chrome", "Chrome", "www.youtube.com") {
            core.handle_event(event, 0);
        }
        let mut tracked = None;
        sync_open_snapshot(&store, &mut core, &mut tracked, 5_000);
        assert!(store.activity_spans(0, 100_000).unwrap().is_empty());
        assert!(tracked.is_none());
    }

    #[test]
    fn quay_never_records_as_a_plain_app_and_tickets_record_their_context() {
        let own_pid = 4242;
        let mut core = RecorderCore::new(vec![], 5).with_own_identity(own_pid, "app.quay.desktop");
        core.handle_event(
            ActivityEvent::AppChanged(AppInfo {
                app_id: "app.quay.desktop".into(),
                app_name: "Quay".into(),
                pid: own_pid,
            }),
            0,
        );
        core.handle_event(title("app.quay.desktop", "Quay"), 1_000);
        core.finish(10_000);
        assert!(core.take_pending().is_empty(), "Quay as a plain app must not be stored");

        // A matching configured identifier is enough even when pid differs.
        let mut by_id = RecorderCore::new(vec![], 5).with_own_identity(1, "app.quay.dev");
        by_id.handle_event(
            ActivityEvent::AppChanged(AppInfo {
                app_id: "app.quay.dev".into(),
                app_name: "Quay Dev".into(),
                pid: 99,
            }),
            0,
        );
        by_id.finish(10_000);
        assert!(by_id.take_pending().is_empty());

        // On a ticket, the context is recorded as a ticket span instead.
        let mut core =
            RecorderCore::new(vec![], 5).with_own_identity(own_pid, "app.quay.desktop").with_context(Some(
                ActivityContext { ticket_key: "HAL-482".into(), summary: "Scanner sync".into() },
            ));
        core.handle_event(
            ActivityEvent::AppChanged(AppInfo {
                app_id: "app.quay.desktop".into(),
                app_name: "Quay".into(),
                pid: own_pid,
            }),
            0,
        );
        core.finish(30_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1, "spans: {spans:?}");
        assert_eq!(spans[0].app_name, "Quay");
        assert_eq!(spans[0].title, None);
        assert_eq!(spans[0].ticket_key.as_deref(), Some("HAL-482"));
        assert_eq!(spans[0].ticket_summary.as_deref(), Some("Scanner sync"));
        assert_eq!(spans[0].started, 0);
        assert_eq!(spans[0].ended, 30_000);

        // Changing ticket closes the old span and opens the new one.
        core.set_context(
            Some(ActivityContext { ticket_key: "BRT-1039".into(), summary: "Invoice footer".into() }),
            40_000,
        );
        core.finish(60_000);
        let spans = core.take_pending();
        assert_eq!(spans.len(), 1, "spans: {spans:?}");
        assert_eq!(spans[0].ticket_key.as_deref(), Some("BRT-1039"));
        assert_eq!(spans[0].ticket_summary.as_deref(), Some("Invoice footer"));
        assert_eq!(spans[0].started, 40_000);
        assert_eq!(spans[0].ended, 60_000);

        // Changing ticket while the ticket span is open closes it at that time.
        core.set_context(Some(ActivityContext { ticket_key: "HAL-1".into(), summary: "One".into() }), 60_000);
        core.set_context(Some(ActivityContext { ticket_key: "HAL-2".into(), summary: "Two".into() }), 70_000);
        let changed = core.take_pending();
        assert_eq!(changed.len(), 1, "spans: {changed:?}");
        assert_eq!(changed[0].ticket_key.as_deref(), Some("HAL-1"));
        assert_eq!(changed[0].started, 60_000);
        assert_eq!(changed[0].ended, 70_000);

        // Navigating to a non-ticket screen records nothing for Quay.
        core.finish(70_000);
        assert!(core.take_pending().is_empty());
        core.set_context(None, 70_000);
        core.finish(90_000);
        assert!(core.take_pending().is_empty());

        // Clearing context before Quay becomes frontmost records nothing.
        let mut cleared = RecorderCore::new(vec![], 5)
            .with_own_identity(own_pid, "default")
            .with_context(Some(ActivityContext { ticket_key: "HAL-1".into(), summary: "One".into() }));
        cleared.set_context(None, 0);
        cleared.handle_event(
            ActivityEvent::AppChanged(AppInfo {
                app_id: "app.quay.desktop".into(),
                app_name: "Quay".into(),
                pid: own_pid,
            }),
            1_000,
        );
        cleared.finish(20_000);
        assert!(cleared.take_pending().is_empty());
    }

    #[test]
    fn ticket_spans_respect_rules_and_open_snapshot_stores_them() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        let ctx = ActivityContext { ticket_key: "HAL-482".into(), summary: "Private scanner".into() };
        let rules = vec![rule(ActivityRuleList::Ignore, ActivityRuleKind::Title, "private")];
        let mut core = RecorderCore::new(rules.clone(), 5)
            .with_own_identity(4242, "app.quay.desktop")
            .with_context(Some(ctx.clone()));
        core.handle_event(
            ActivityEvent::AppChanged(AppInfo {
                app_id: "app.quay.desktop".into(),
                app_name: "Quay".into(),
                pid: 4242,
            }),
            0,
        );
        core.finish(10_000);
        assert!(core.take_pending().is_empty());
        core.set_rules(vec![], 10_000);
        core.handle_event(
            ActivityEvent::AppChanged(AppInfo {
                app_id: "app.quay.desktop".into(),
                app_name: "Quay".into(),
                pid: 4242,
            }),
            10_000,
        );
        let mut tracked = None;
        sync_open_snapshot(&store, &mut core, &mut tracked, 15_000);
        let rows = store.activity_spans(0, 100_000).unwrap();
        assert_eq!(rows.len(), 1, "rows: {rows:?}");
        assert_eq!(rows[0].ticket_key.as_deref(), Some("HAL-482"));
        assert_eq!(rows[0].ticket_summary.as_deref(), Some("Private scanner"));
    }

    #[test]
    fn context_and_site_validation() {
        assert_eq!(
            normalise_context(Some(ActivityContext {
                ticket_key: " hal-482 ".into(),
                summary: "  Sync  ".into()
            }))
            .unwrap(),
            Some(ActivityContext { ticket_key: "HAL-482".into(), summary: "Sync".into() })
        );
        assert!(
            normalise_context(Some(ActivityContext { ticket_key: "bad".into(), summary: String::new() }))
                .is_err()
        );
        assert!(
            normalise_context(Some(ActivityContext { ticket_key: "HAL-".into(), summary: String::new() }))
                .is_err()
        );
        assert_eq!(normalise_context(None).unwrap(), None);
        let site = normalise_site("https://www.YouTube.com/watch").unwrap();
        assert_eq!(site, "youtube.com");
    }
}
