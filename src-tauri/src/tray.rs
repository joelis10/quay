//! The menu bar / system tray icon, its popover window and background running.
//!
//! The tray uses Tauri 2's `tray-icon` support. On macOS a template image is
//! used, so the system recolours it for light and dark menu bars; left click
//! opens the frameless popover and right click shows the native menu.
//!
//! On Linux the app enables Tauri's `linux-ksni` feature, which uses the
//! StatusNotifierItem D-Bus protocol instead of libappindicator. On SNI hosts
//! (KDE Plasma, Cinnamon, GNOME with the AppIndicator extension) `activate`
//! emits a left `TrayIconEvent::Click` and opens the popover; the native menu
//! is always set as a fallback. Without a StatusNotifierWatcher host the tray
//! is not usable, so closing the main window quits instead of stranding Quay
//! in the background.
//!
//! The popover window is created lazily on the first tray click. Its page
//! calls `tray_popover_ready` after mounting; Rust then positions and shows the
//! window once and emits `tray-popover-shown` to that window only. The hidden
//! state stops the frontend's 1 s interval and cache refresh.

use std::fmt;
use std::sync::Mutex as StdMutex;
use std::sync::PoisonError;
use std::sync::atomic::{AtomicBool, Ordering};

use quay_store::Store;
use serde::Serialize;
use specta::Type;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, CloseRequestApi, EventTarget, Listener, LogicalPosition, LogicalSize, Manager, Monitor, Rect,
    Runtime, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_specta::Event as _;

use crate::activity::{
    CurrentActivity, TrackingMode, TrackingSettings, TrackingStatus, TrackingStatusChanged,
};
use crate::error::{CommandError, CommandResult};
use crate::state::{AppState, SETTINGS};
use crate::sync::now_ms;

const KEY_KEEP_RUNNING: &str = "keepRunningInTray";
const TRAY_ID: &str = "quay-tray";
const TRAY_AUTOSAVE_NAME: &str = "app.quay.desktop.tray";
const MAIN_WINDOW: &str = "main";
const TRAY_WINDOW: &str = "tray";
const POPOVER_WIDTH: f64 = 320.0;
const POPOVER_HEIGHT: f64 = 320.0;
/// Small backstop after any hide.
const REOPEN_DEBOUNCE_MS: u64 = 120;
/// A tray click only counts as the click-up (or ksni activation) that closed
/// the popover when it arrives shortly after the focus-loss hide caused by
/// pressing the icon.
///
/// On Linux the popover hides on the raw X11 press and the StatusNotifierItem
/// activation arrives on button release over D-Bus, so allow a slower press
/// and panel latency there.
#[cfg(target_os = "linux")]
const FOCUS_LOSS_CONSUME_MS: u64 = 1_000;
/// On macOS the click that closes arrives with the focus-loss hide.
#[cfg(not(target_os = "linux"))]
const FOCUS_LOSS_CONSUME_MS: u64 = 500;
/// How long the popover waits to gain focus after showing before treating
/// focus-based auto-hide as unavailable (for example on Wayland).
const FOCUS_WAIT_MS: u64 = 300;

const ICON_SIZE: u32 = 44;
const PINE: [u8; 3] = [0x1d, 0x6b, 0x57];
const WHITE: [u8; 3] = [0xff, 0xff, 0xff];
const BLACK: [u8; 3] = [0x00, 0x00, 0x00];

/// What the tray popover needs from the recorder: the open activity and
/// today's tracked total.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TrayActivity {
    pub current: Option<CurrentActivity>,
    pub today_tracked_ms: i64,
}

/// Sent to the popover window only when it becomes visible.
#[derive(Debug, Clone, Serialize, Type, tauri_specta::Event)]
pub struct TrayPopoverShown {}

/// Sent to the popover window only when it is hidden.
#[derive(Debug, Clone, Serialize, Type, tauri_specta::Event)]
pub struct TrayPopoverHidden {}

/// The recorder's current activity and today's total for `date` (`YYYY-MM-DD`).
#[tauri::command]
pub async fn tray_activity(state: State<'_, AppState>, date: String) -> CommandResult<TrayActivity> {
    let (from, to) = crate::activity::local_day_bounds_ms(&date)
        .ok_or_else(|| CommandError::Invalid("Date must use the YYYY-MM-DD format".into()))?;
    // The snapshot carries the site (browsers) and the ticket being viewed
    // when Quay itself is frontmost, so the popover can show those.
    let current = state.tracking.current_activity();
    let spans = state.db(move |store| store.activity_spans(from, to)).await?;
    let mut today_tracked_ms: i64 = 0;
    for span in spans {
        let start = span.started.max(from);
        let end = span.ended.min(to);
        if end > start {
            today_tracked_ms = today_tracked_ms.saturating_add(end - start);
        }
    }
    Ok(TrayActivity { current, today_tracked_ms })
}

/// Whether the tray icon was created and the desktop has a tray host.
#[tauri::command]
pub fn tray_available(tray: State<'_, TrayState>) -> CommandResult<bool> {
    Ok(tray_usable(tray.inner()))
}

/// Whether closing the main window keeps Quay running in the menu bar / tray.
#[tauri::command]
pub fn keep_running(tray: State<'_, TrayState>) -> CommandResult<bool> {
    Ok(tray.keep_running.load(Ordering::Relaxed))
}

/// Saves the keep-running setting used when the main window is closed.
#[tauri::command]
pub async fn set_keep_running(
    state: State<'_, AppState>,
    tray: State<'_, TrayState>,
    enabled: bool,
) -> CommandResult<bool> {
    state.db(move |store| store.set_kv(SETTINGS, KEY_KEEP_RUNNING, &enabled)).await?;
    tray.keep_running.store(enabled, Ordering::Relaxed);
    Ok(enabled)
}

/// Changes the tracking mode using the latest saved settings inside the save
/// lock, so a stale popover or tray snapshot cannot overwrite other settings.
#[tauri::command]
pub async fn set_tracking_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: TrackingMode,
) -> CommandResult<TrackingSettings> {
    state.tracking.set_mode(&app, mode).await.map_err(CommandError::Invalid)
}

/// Handshake from the popover page: the window exists and listeners are ready.
#[tauri::command]
pub fn tray_popover_ready(app: AppHandle) -> CommandResult<()> {
    popover_ready(&app);
    Ok(())
}

/// Shows, unminimises and focuses the main window (from the tray or popover).
#[tauri::command]
pub fn open_main_window(app: AppHandle) -> CommandResult<()> {
    show_main_window(&app);
    Ok(())
}

/// Hides the tray popover (Escape in the popover).
#[tauri::command]
pub fn hide_tray_popover(app: AppHandle) -> CommandResult<()> {
    hide_popover_with_cause(&app, HideCause::Other);
    Ok(())
}

/// Quits Quay for real, running the recorder's final flush on exit.
#[tauri::command]
pub fn quit_app(app: AppHandle) -> CommandResult<()> {
    app.exit(0);
    Ok(())
}

/// Loads the keep-running preference, defaulting to on.
#[must_use]
pub fn load_keep_running(store: &Store) -> bool {
    store.get_kv::<bool>(SETTINGS, KEY_KEEP_RUNNING).ok().flatten().unwrap_or(true)
}

/// Tray state managed by Tauri, shared by commands and window events.
pub struct TrayState {
    keep_running: AtomicBool,
    icon_created: AtomicBool,
    model: StdMutex<Option<TrayModel>>,
    toggle: StdMutex<PopoverToggle>,
    focus: StdMutex<FocusTracker>,
    #[cfg(target_os = "linux")]
    click_watch: StdMutex<Option<quay_platform::click_watch::ClickWatcher>>,
    popover_loaded: AtomicBool,
    pending_show: StdMutex<Option<PendingShow>>,
}

impl fmt::Debug for TrayState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TrayState")
            .field("keep_running", &self.keep_running.load(Ordering::Relaxed))
            .field("icon_created", &self.icon_created.load(Ordering::Relaxed))
            .field("popover_visible", &self.toggle.lock().unwrap_or_else(PoisonError::into_inner).visible)
            .finish_non_exhaustive()
    }
}

impl TrayState {
    #[must_use]
    pub fn new(keep_running: bool) -> Self {
        Self {
            keep_running: AtomicBool::new(keep_running),
            icon_created: AtomicBool::new(false),
            model: StdMutex::new(None),
            toggle: StdMutex::new(PopoverToggle::default()),
            focus: StdMutex::new(FocusTracker::default()),
            #[cfg(target_os = "linux")]
            click_watch: StdMutex::new(None),
            popover_loaded: AtomicBool::new(false),
            pending_show: StdMutex::new(None),
        }
    }
}

#[derive(Clone)]
struct TrayModel {
    icon: TrayIcon<tauri::Wry>,
    start_pause: MenuItem<tauri::Wry>,
    mode_automatic: CheckMenuItem<tauri::Wry>,
    mode_on_demand: CheckMenuItem<tauri::Wry>,
    mode_off: CheckMenuItem<tauri::Wry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloseAction {
    Hide,
    Quit,
}

/// Closing hides only when keep-running is on and the tray is usable now.
fn close_action(keep_running: bool, tray_usable: bool) -> CloseAction {
    if keep_running && tray_usable { CloseAction::Hide } else { CloseAction::Quit }
}

fn tray_usable(state: &TrayState) -> bool {
    state.icon_created.load(Ordering::Relaxed) && quay_platform::tray_host::tray_host_available()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrayClickAction {
    Show,
    Hide,
    Ignore,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HideCause {
    FocusLost,
    Other,
}

/// Explicit toggle state. Focus loss while open sets a one-shot flag that
/// consumes a tray click only when it arrives within 500 ms of that hide, as
/// when pressing the tray icon itself closed the popover. A hide caused by
/// clicking another app expires, so the next tray click opens the popover. A
/// small time debounce remains as a backstop.
#[derive(Debug, Clone, Default)]
struct PopoverToggle {
    visible: bool,
    close_on_next_click: bool,
    last_hidden_ms: Option<u64>,
}

impl PopoverToggle {
    fn is_visible(&self) -> bool {
        self.visible
    }

    fn on_tray_click(&mut self, now_ms: u64) -> TrayClickAction {
        if self.close_on_next_click {
            self.close_on_next_click = false;
            let recent = self
                .last_hidden_ms
                .is_some_and(|hidden_at| now_ms.saturating_sub(hidden_at) <= FOCUS_LOSS_CONSUME_MS);
            if recent {
                return TrayClickAction::Ignore;
            }
        }
        if self.visible {
            return TrayClickAction::Hide;
        }
        if let Some(hidden_at) = self.last_hidden_ms
            && now_ms.saturating_sub(hidden_at) < REOPEN_DEBOUNCE_MS
        {
            return TrayClickAction::Ignore;
        }
        TrayClickAction::Show
    }

    fn on_shown(&mut self) {
        self.visible = true;
        self.close_on_next_click = false;
        self.last_hidden_ms = None;
    }

    fn on_hidden(&mut self, cause: HideCause, now_ms: u64) {
        let was_visible = self.visible;
        self.visible = false;
        if was_visible {
            self.last_hidden_ms = Some(now_ms);
        }
        match cause {
            HideCause::FocusLost => {
                if was_visible {
                    self.close_on_next_click = true;
                }
            }
            HideCause::Other => self.close_on_next_click = false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FocusDecision {
    Ignore,
    Hide,
    KeepOpen,
}

/// Tracks whether the popover gained focus after showing. If it never got
/// focus (for example on Wayland), focus loss does not hide it; Escape, the
/// close action and the tray icon toggle remain available. Focus that arrives
/// after about 300 ms still counts as focused, so its later loss hides.
#[derive(Debug, Clone, Default)]
struct FocusTracker {
    shown_at_ms: Option<u64>,
    focused: bool,
    timed_out: bool,
}

impl FocusTracker {
    fn on_shown(&mut self, now_ms: u64) {
        self.shown_at_ms = Some(now_ms);
        self.focused = false;
        self.timed_out = false;
    }

    fn on_hidden(&mut self) {
        self.shown_at_ms = None;
        self.focused = false;
        self.timed_out = false;
    }

    fn on_focus(&mut self, focused: bool, now_ms: u64) -> FocusDecision {
        let Some(shown_at) = self.shown_at_ms else { return FocusDecision::Ignore };
        if focused {
            self.focused = true;
            self.timed_out = false;
            FocusDecision::Ignore
        } else if self.focused {
            self.focused = false;
            self.shown_at_ms = None;
            FocusDecision::Hide
        } else if self.timed_out || now_ms.saturating_sub(shown_at) >= FOCUS_WAIT_MS {
            self.timed_out = true;
            FocusDecision::KeepOpen
        } else {
            FocusDecision::Ignore
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct RectF {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl RectF {
    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
    }

    fn distance_to(&self, x: f64, y: f64) -> f64 {
        let dx = if x < self.x {
            self.x - x
        } else if x > self.x + self.width {
            x - (self.x + self.width)
        } else {
            0.0
        };
        let dy = if y < self.y {
            self.y - y
        } else if y > self.y + self.height {
            y - (self.y + self.height)
        } else {
            0.0
        };
        dx.hypot(dy)
    }
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClickAwayDecision {
    Ignore,
    Hide,
}

/// Decides what a global mouse press does to the popover. Both the press
/// position and the popover rect are physical pixels: X11 root coordinates
/// span all screens, matching Tauri's `outer_position` / `outer_size`.
#[cfg(any(target_os = "linux", test))]
fn click_away_decision(visible: bool, popover: Option<RectF>, x: f64, y: f64) -> ClickAwayDecision {
    if !visible {
        return ClickAwayDecision::Ignore;
    }
    let Some(popover) = popover else { return ClickAwayDecision::Ignore };
    if popover.contains(x, y) { ClickAwayDecision::Ignore } else { ClickAwayDecision::Hide }
}

#[cfg(target_os = "linux")]
fn popover_physical_rect<R: Runtime>(window: &WebviewWindow<R>) -> Option<RectF> {
    let position = window.outer_position().ok()?;
    let size = window.outer_size().ok()?;
    if size.width == 0 || size.height == 0 {
        return None;
    }
    Some(RectF {
        x: f64::from(position.x),
        y: f64::from(position.y),
        width: f64::from(size.width),
        height: f64::from(size.height),
    })
}

#[cfg(target_os = "linux")]
fn start_click_watch<R: Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<TrayState>() else { return };
    let mut slot = state.click_watch.lock().unwrap_or_else(PoisonError::into_inner);
    if slot.is_some() {
        return;
    }
    let handle = app.clone();
    match quay_platform::click_watch::ClickWatcher::start(move |x, y| {
        let main_handle = handle.clone();
        if let Err(error) = handle.run_on_main_thread(move || handle_global_click(&main_handle, x, y)) {
            tracing::debug!("could not handle a global click on the main thread: {error}");
        }
    }) {
        Ok(watcher) => *slot = Some(watcher),
        Err(error) => tracing::debug!("click-away watching is unavailable: {error}"),
    }
}

#[cfg(target_os = "linux")]
fn stop_click_watch<R: Runtime>(app: &AppHandle<R>) {
    if let Some(state) = app.try_state::<TrayState>() {
        let watcher = state.click_watch.lock().unwrap_or_else(PoisonError::into_inner).take();
        drop(watcher);
    }
}

#[cfg(target_os = "linux")]
fn handle_global_click<R: Runtime>(app: &AppHandle<R>, x: f64, y: f64) {
    let Some(state) = app.try_state::<TrayState>() else { return };
    let visible = state.toggle.lock().unwrap_or_else(PoisonError::into_inner).is_visible();
    let popover = app.get_webview_window(TRAY_WINDOW).and_then(|window| popover_physical_rect(&window));
    if click_away_decision(visible, popover, x, y) == ClickAwayDecision::Hide {
        hide_popover_with_cause(app, HideCause::FocusLost);
    }
}

#[cfg(not(target_os = "linux"))]
fn start_click_watch<R: Runtime>(_app: &AppHandle<R>) {}

#[cfg(not(target_os = "linux"))]
fn stop_click_watch<R: Runtime>(_app: &AppHandle<R>) {}

#[derive(Debug, Clone, Copy, PartialEq)]
struct LogicalMonitor {
    scale: f64,
    bounds: RectF,
    work_area: RectF,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct PopoverPlacement {
    monitor_index: usize,
    x: f64,
    y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct PendingShow {
    position: Option<LogicalPosition<f64>>,
}

/// Builds a logical monitor from its physical position, size, work area and
/// scale factor.
fn logical_monitor(
    scale: f64,
    bounds_physical: (f64, f64, f64, f64),
    work_physical: (f64, f64, f64, f64),
) -> LogicalMonitor {
    let scale = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
    LogicalMonitor {
        scale,
        bounds: RectF {
            x: bounds_physical.0 / scale,
            y: bounds_physical.1 / scale,
            width: bounds_physical.2 / scale,
            height: bounds_physical.3 / scale,
        },
        work_area: RectF {
            x: work_physical.0 / scale,
            y: work_physical.1 / scale,
            width: work_physical.2 / scale,
            height: work_physical.3 / scale,
        },
    }
}

fn monitor_geometry(monitor: &Monitor) -> LogicalMonitor {
    let scale = monitor.scale_factor();
    let position = monitor.position();
    let size = monitor.size();
    let work = monitor.work_area();
    logical_monitor(
        scale,
        (f64::from(position.x), f64::from(position.y), f64::from(size.width), f64::from(size.height)),
        (
            f64::from(work.position.x),
            f64::from(work.position.y),
            f64::from(work.size.width),
            f64::from(work.size.height),
        ),
    )
}

/// Chooses the monitor containing the anchor in logical space, converts the
/// icon/cursor anchor to logical using that monitor's scale and places the
/// 320x320 logical popover inside its work area.
fn select_monitor_and_place(
    monitors: &[LogicalMonitor],
    icon_physical: Option<(f64, f64, f64, f64)>,
    cursor_physical: Option<(f64, f64)>,
    size: (f64, f64),
) -> Option<PopoverPlacement> {
    if monitors.is_empty() {
        return None;
    }
    let anchor_physical =
        icon_physical.map(|(x, y, width, height)| (x + width / 2.0, y + height / 2.0)).or(cursor_physical);
    let chosen = match anchor_physical {
        Some((ax, ay)) => {
            let containing = monitors
                .iter()
                .position(|monitor| monitor.bounds.contains(ax / monitor.scale, ay / monitor.scale));
            match containing {
                Some(index) => index,
                None => {
                    let mut best_index = 0;
                    let mut best_distance = f64::INFINITY;
                    for (index, monitor) in monitors.iter().enumerate() {
                        let distance = monitor.bounds.distance_to(ax / monitor.scale, ay / monitor.scale);
                        if distance < best_distance {
                            best_distance = distance;
                            best_index = index;
                        }
                    }
                    best_index
                }
            }
        }
        None => 0,
    };
    let monitor = monitors.get(chosen)?;
    let icon_logical = icon_physical.map(|(x, y, width, height)| {
        (x / monitor.scale, y / monitor.scale, width / monitor.scale, height / monitor.scale)
    });
    let cursor_logical = cursor_physical.map(|(x, y)| (x / monitor.scale, y / monitor.scale));
    let (x, y) = place_popover(icon_logical, cursor_logical, monitor.work_area, size);
    Some(PopoverPlacement { monitor_index: chosen, x, y })
}

fn clamp_to(value: f64, min: f64, max: f64) -> f64 {
    if max >= min { value.clamp(min, max) } else { min }
}

/// Pure popover placement in logical points. `icon` and `cursor` are logical
/// coordinates on `work_area`; `size` is the logical popover size.
fn place_popover(
    icon: Option<(f64, f64, f64, f64)>,
    cursor: Option<(f64, f64)>,
    work_area: RectF,
    size: (f64, f64),
) -> (f64, f64) {
    let gap = 6.0;
    let margin = 8.0;
    let (width, height) = size;
    let (desired_x, desired_y) = if let Some((ix, iy, iw, ih)) = icon {
        let centre_x = ix + iw / 2.0;
        let below = iy + ih / 2.0 < work_area.y + work_area.height / 2.0;
        let y = if below { iy + ih + gap } else { iy - height - gap };
        (centre_x - width / 2.0, y)
    } else if let Some((cx, cy)) = cursor {
        let below = cy < work_area.y + work_area.height / 2.0;
        let y = if below { cy + gap } else { cy - height - gap };
        (cx - width / 2.0, y)
    } else {
        (work_area.x + work_area.width - width - margin, work_area.y + margin)
    };
    let min_x = work_area.x + margin;
    let max_x = work_area.x + work_area.width - width - margin;
    let min_y = work_area.y + margin;
    let max_y = work_area.y + work_area.height - height - margin;
    (clamp_to(desired_x, min_x, max_x), clamp_to(desired_y, min_y, max_y))
}

fn now_u64() -> u64 {
    u64::try_from(now_ms().max(0)).unwrap_or(0)
}

fn physical_rect_lookup(rect: Rect) -> Option<(f64, f64, f64, f64)> {
    let position = rect.position.to_physical::<f64>(1.0);
    let size = rect.size.to_physical::<f64>(1.0);
    if size.width > 0.0 && size.height > 0.0 {
        Some((position.x, position.y, size.width, size.height))
    } else {
        None
    }
}

fn compute_popover_position(
    app: &AppHandle,
    rect: Rect,
    click: Option<(f64, f64)>,
) -> Option<LogicalPosition<f64>> {
    let monitors: Vec<LogicalMonitor> = app.available_monitors().ok()?.iter().map(monitor_geometry).collect();
    if monitors.is_empty() {
        return None;
    }
    let click_present = click.is_some_and(|(x, y)| x != 0.0 || y != 0.0);
    let rect_physical = physical_rect_lookup(rect);
    let icon_physical = if click_present { rect_physical } else { None };
    let cursor_physical = if icon_physical.is_none() {
        app.cursor_position()
            .ok()
            .map(|position| (position.x, position.y))
            .or_else(|| click.filter(|(x, y)| *x != 0.0 || *y != 0.0))
    } else {
        None
    };
    let placement =
        select_monitor_and_place(&monitors, icon_physical, cursor_physical, (POPOVER_WIDTH, POPOVER_HEIGHT))?;
    Some(LogicalPosition::new(placement.x, placement.y))
}

/// Builds the tray icon and its menu, and installs the main-window close
/// handler. The popover window is created lazily on the first tray click.
pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    attach_main_window_events(app);
    setup_tray(app)
}

fn attach_main_window_events(app: &AppHandle) {
    if let Some(main) = app.get_webview_window(MAIN_WINDOW) {
        let handle = app.clone();
        main.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                on_main_close_requested(&handle, api);
            }
        });
    }
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let start_pause = MenuItem::with_id(app, "tray-toggle", "Start tracking", true, None::<&str>)?;
    let mode_automatic =
        CheckMenuItem::with_id(app, "tray-mode-automatic", "Automatic", true, false, None::<&str>)?;
    let mode_on_demand =
        CheckMenuItem::with_id(app, "tray-mode-on-demand", "On demand", true, false, None::<&str>)?;
    let mode_off = CheckMenuItem::with_id(app, "tray-mode-off", "Off", true, false, None::<&str>)?;
    let mode_menu = Submenu::with_items(app, "Mode", true, &[&mode_automatic, &mode_on_demand, &mode_off])?;
    let separator = PredefinedMenuItem::separator(app)?;
    let open = MenuItem::with_id(app, "tray-open", "Open Quay", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray-quit", "Quit Quay", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&start_pause, &mode_menu, &separator, &open, &quit])?;

    let status = app.state::<AppState>().tracking.status();
    let initial_image = Image::new_owned(tray_icon_rgba(status.recording, is_macos()), ICON_SIZE, ICON_SIZE);
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("Quay")
        .autosave_name(TRAY_AUTOSAVE_NAME)
        .on_menu_event(handle_menu_event)
        .on_tray_icon_event(|tray, event| {
            let app = tray.app_handle().clone();
            handle_tray_event(&app, event);
        });
    if let Ok(cache_dir) = app.path().app_cache_dir() {
        let tray_dir = cache_dir.join("tray-icon");
        if std::fs::create_dir_all(&tray_dir).is_ok() {
            builder = builder.temp_dir_path(tray_dir);
        }
    }
    let builder =
        if is_macos() { builder.icon_templated(initial_image) } else { builder.icon(initial_image) };
    let icon = builder.build(app)?;

    let tray_state = app.state::<TrayState>();
    *tray_state.model.lock().unwrap_or_else(PoisonError::into_inner) =
        Some(TrayModel { icon, start_pause, mode_automatic, mode_on_demand, mode_off });
    tray_state.icon_created.store(true, Ordering::Relaxed);
    update_tray_status(app, &status);

    let handle = app.clone();
    app.listen("tracking-status-changed", move |event| match parse_tracking_status(event.payload()) {
        Ok(status) => update_tray_status(&handle, &status),
        Err(error) => tracing::warn!("could not parse tracking status event for tray: {error}"),
    });
    Ok(())
}

fn parse_tracking_status(payload: &str) -> Result<TrackingStatus, String> {
    serde_json::from_str::<TrackingStatusChanged>(payload)
        .map(|changed| changed.status)
        .map_err(|error| error.to_string())
}

fn is_macos() -> bool {
    cfg!(target_os = "macos")
}

fn ensure_popover<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<WebviewWindow<R>> {
    if let Some(window) = app.get_webview_window(TRAY_WINDOW) {
        return Ok(window);
    }
    let builder = WebviewWindowBuilder::new(app, TRAY_WINDOW, WebviewUrl::App("index.html?view=tray".into()))
        .title("Quay tracking")
        .inner_size(POPOVER_WIDTH, POPOVER_HEIGHT)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .closable(false)
        .decorations(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .visible(false);
    // tao on Linux derives the X11 accept-focus flag from the initial focus
    // flag and only restores it after the first draw. The popover is created
    // hidden, so building it with `focused(false)` leaves Muffin refusing
    // focus on the first show; keep the default initial focus flag on Linux
    // and keep the previous setting on the other platforms.
    #[cfg(not(target_os = "linux"))]
    let builder = builder.focused(false);
    let window = builder.shadow(true).build()?;
    #[cfg(target_os = "macos")]
    match window.ns_window() {
        Ok(pointer) => {
            if let Err(error) = quay_platform::window_spaces::join_all_spaces_fullscreen_auxiliary(pointer) {
                tracing::warn!("could not set popover collection behaviour: {error}");
            }
        }
        Err(error) => tracing::warn!("could not get the popover native window: {error}"),
    }
    let handle = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Focused(true) => {
            if let Some(state) = handle.try_state::<TrayState>() {
                state.focus.lock().unwrap_or_else(PoisonError::into_inner).on_focus(true, now_u64());
            }
        }
        WindowEvent::Focused(false) => {
            let decision = handle
                .try_state::<TrayState>()
                .map(|state| {
                    state.focus.lock().unwrap_or_else(PoisonError::into_inner).on_focus(false, now_u64())
                })
                .unwrap_or(FocusDecision::Ignore);
            if decision == FocusDecision::Hide {
                hide_popover_with_cause(&handle, HideCause::FocusLost);
            }
        }
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            hide_popover_with_cause(&handle, HideCause::Other);
        }
        _ => {}
    });
    Ok(window)
}

fn on_main_close_requested(app: &AppHandle, api: &CloseRequestApi) {
    let state = app.state::<TrayState>();
    let keep_running = state.keep_running.load(Ordering::Relaxed);
    let usable = tray_usable(&state);
    api.prevent_close();
    match close_action(keep_running, usable) {
        CloseAction::Hide => {
            hide_popover_with_cause(app, HideCause::Other);
            if let Some(main) = app.get_webview_window(MAIN_WINDOW) {
                let _ = main.hide();
            }
            if let Err(error) = quay_platform::app_visibility::set_dock_icon_visible(false) {
                tracing::warn!("could not hide the Dock icon: {error}");
            }
        }
        CloseAction::Quit => quit_now(app),
    }
}

fn quit_now<R: Runtime>(app: &AppHandle<R>) {
    app.exit(0);
}

/// Shows and focuses the main window, restoring the Dock icon on macOS. Also
/// unhides the app after Cmd+H via `AppHandle::show()` on macOS. Works even
/// when the tray was never set up.
pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    hide_popover(app);
    if let Err(error) = quay_platform::app_visibility::set_dock_icon_visible(true) {
        tracing::warn!("could not restore the Dock icon: {error}");
    }
    #[cfg(target_os = "macos")]
    if let Err(error) = app.show() {
        tracing::warn!("could not unhide the application: {error}");
    }
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        #[cfg(target_os = "linux")]
        present_on_linux(&window);
        let _ = window.show();
        let _ = window.unminimize();
        #[cfg(not(target_os = "linux"))]
        let _ = window.set_focus();
    }
}

/// Tauri's own focus request is refused after a launch from the desktop's
/// menu; see `quay_platform::window_focus_linux`.
#[cfg(target_os = "linux")]
fn present_on_linux<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    let main = window.clone();
    let result = window.run_on_main_thread(move || match main.gtk_window() {
        Ok(window) => quay_platform::window_focus_linux::present(&window),
        Err(error) => tracing::warn!("could not focus the main window: {error}"),
    });
    if let Err(error) = result {
        tracing::warn!("could not focus the main window: {error}");
    }
}

/// Hides the tray popover without destroying it.
pub fn hide_popover<R: Runtime>(app: &AppHandle<R>) {
    hide_popover_with_cause(app, HideCause::Other);
}

fn hide_popover_with_cause<R: Runtime>(app: &AppHandle<R>, cause: HideCause) {
    let now = now_u64();
    let state = app.try_state::<TrayState>();
    let was_visible = if let Some(state) = &state {
        let was_visible = {
            let mut toggle = state.toggle.lock().unwrap_or_else(PoisonError::into_inner);
            let was_visible = toggle.is_visible();
            toggle.on_hidden(cause, now);
            was_visible
        };
        state.focus.lock().unwrap_or_else(PoisonError::into_inner).on_hidden();
        if cause == HideCause::Other {
            *state.pending_show.lock().unwrap_or_else(PoisonError::into_inner) = None;
        }
        was_visible
    } else {
        false
    };
    stop_click_watch(app);
    if let Some(app_state) = app.try_state::<AppState>() {
        app_state.tracking.set_popover_overlay(false);
    }
    if let Some(window) = app.get_webview_window(TRAY_WINDOW) {
        let _ = window.hide();
    }
    if was_visible {
        let event = TrayPopoverHidden {};
        if let Err(error) = event.emit_to(app, EventTarget::webview_window(TRAY_WINDOW)) {
            tracing::debug!("could not emit tray popover hidden: {error}");
        }
    }
}

fn popover_ready<R: Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<TrayState>() else { return };
    state.popover_loaded.store(true, Ordering::Relaxed);
    let pending = state.pending_show.lock().unwrap_or_else(PoisonError::into_inner).take();
    if let Some(pending) = pending {
        let visible = state.toggle.lock().unwrap_or_else(PoisonError::into_inner).is_visible();
        if !visible {
            show_popover_at(app, pending);
        }
    }
}

fn handle_tray_event(app: &AppHandle, event: TrayIconEvent) {
    if let TrayIconEvent::Click {
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
        rect,
        position,
        ..
    } = event
    {
        let Some(state) = app.try_state::<TrayState>() else { return };
        let action = state.toggle.lock().unwrap_or_else(PoisonError::into_inner).on_tray_click(now_u64());
        match action {
            TrayClickAction::Ignore => {}
            TrayClickAction::Hide => hide_popover_with_cause(app, HideCause::Other),
            TrayClickAction::Show => begin_show_popover(app, rect, Some((position.x, position.y))),
        }
    }
}

fn begin_show_popover(app: &AppHandle, rect: Rect, click: Option<(f64, f64)>) {
    let Some(state) = app.try_state::<TrayState>() else { return };
    let position =
        if quay_platform::session::is_wayland() { None } else { compute_popover_position(app, rect, click) };
    let pending = PendingShow { position };
    if let Err(error) = ensure_popover(app) {
        tracing::warn!("could not create the tray popover window: {error}");
        return;
    }
    if state.popover_loaded.load(Ordering::Relaxed) {
        *state.pending_show.lock().unwrap_or_else(PoisonError::into_inner) = None;
        show_popover_at(app, pending);
    } else {
        *state.pending_show.lock().unwrap_or_else(PoisonError::into_inner) = Some(pending);
    }
}

fn show_popover_at<R: Runtime>(app: &AppHandle<R>, pending: PendingShow) {
    let Some(window) = app.get_webview_window(TRAY_WINDOW) else { return };
    let _ = window.set_size(LogicalSize::new(POPOVER_WIDTH, POPOVER_HEIGHT));
    if !quay_platform::session::is_wayland()
        && let Some(position) = pending.position
    {
        let _ = window.set_position(position);
    }
    // Mark the overlay before showing so the activation app event from
    // `set_focus` keeps recording the previously active app.
    if let Some(app_state) = app.try_state::<AppState>() {
        app_state.tracking.set_popover_overlay(true);
    }
    let _ = window.show();
    let _ = window.set_focus();
    let now = now_u64();
    if let Some(state) = app.try_state::<TrayState>() {
        state.toggle.lock().unwrap_or_else(PoisonError::into_inner).on_shown();
        state.focus.lock().unwrap_or_else(PoisonError::into_inner).on_shown(now);
    }
    start_click_watch(app);
    let event = TrayPopoverShown {};
    if let Err(error) = event.emit_to(app, EventTarget::webview_window(TRAY_WINDOW)) {
        tracing::debug!("could not emit tray popover shown: {error}");
    }
}

fn handle_menu_event(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        "tray-toggle" => {
            let status = app.state::<AppState>().tracking.status();
            toggle_tracking(app, &status);
        }
        "tray-mode-automatic" => save_mode_async(app, TrackingMode::Automatic),
        "tray-mode-on-demand" => save_mode_async(app, TrackingMode::OnDemand),
        "tray-mode-off" => save_mode_async(app, TrackingMode::Off),
        "tray-open" => show_main_window(app),
        "tray-quit" => quit_now(app),
        _ => {}
    }
}

fn toggle_tracking(app: &AppHandle, status: &TrackingStatus) {
    if !status.supported {
        return;
    }
    match status.mode {
        TrackingMode::OnDemand => {
            let state = app.state::<AppState>();
            if let Err(error) = state.tracking.set_recording(app, !status.recording) {
                tracing::warn!("could not toggle tracking from the tray: {error}");
            }
        }
        TrackingMode::Automatic => {
            if status.recording {
                save_mode_async(app, TrackingMode::Off);
            }
        }
        TrackingMode::Off => save_mode_async(app, TrackingMode::Automatic),
    }
}

fn save_mode_async(app: &AppHandle, mode: TrackingMode) {
    let app = app.clone();
    let supervisor = app.state::<AppState>().supervisor.clone();
    supervisor.spawn("tray-mode", async move {
        let state = app.state::<AppState>();
        if let Err(error) = state.tracking.set_mode(&app, mode).await {
            tracing::warn!("could not change tracking mode from the tray: {error}");
        }
        update_tray_status(&app, &state.tracking.status());
    });
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TrayPresentation {
    start_pause: &'static str,
    start_pause_enabled: bool,
    mode_automatic: bool,
    mode_on_demand: bool,
    mode_off: bool,
}

fn presentation(status: &TrackingStatus) -> TrayPresentation {
    TrayPresentation {
        start_pause: if status.recording { "Pause tracking" } else { "Start tracking" },
        start_pause_enabled: status.supported,
        mode_automatic: status.mode == TrackingMode::Automatic,
        mode_on_demand: status.mode == TrackingMode::OnDemand,
        mode_off: status.mode == TrackingMode::Off,
    }
}

fn update_tray_status(app: &AppHandle, status: &TrackingStatus) {
    let Some(model) = app
        .try_state::<TrayState>()
        .and_then(|state| state.model.lock().unwrap_or_else(PoisonError::into_inner).clone())
    else {
        return;
    };
    let view = presentation(status);
    let image = Image::new_owned(tray_icon_rgba(status.recording, is_macos()), ICON_SIZE, ICON_SIZE);
    let icon_result = if is_macos() {
        model.icon.set_icon_templated(Some(image))
    } else {
        model.icon.set_icon(Some(image))
    };
    if let Err(error) = icon_result {
        tracing::warn!("could not update the tray icon: {error}");
    }
    if let Err(error) = model.start_pause.set_text(view.start_pause) {
        tracing::warn!("could not update the tray menu label: {error}");
    }
    if let Err(error) = model.start_pause.set_enabled(view.start_pause_enabled) {
        tracing::warn!("could not update the tray menu item: {error}");
    }
    let checks = [
        (&model.mode_automatic, view.mode_automatic),
        (&model.mode_on_demand, view.mode_on_demand),
        (&model.mode_off, view.mode_off),
    ];
    for (item, checked) in checks {
        if let Err(error) = item.set_checked(checked) {
            tracing::warn!("could not update the tray mode check mark: {error}");
        }
    }
}

// ---------- Tray icons ----------

struct Canvas {
    width: u32,
    height: u32,
    pixels: Vec<[f32; 4]>,
}

impl Canvas {
    fn new(width: u32, height: u32) -> Self {
        Self { width, height, pixels: vec![[0.0; 4]; (width * height) as usize] }
    }

    fn paint(&mut self, x: u32, y: u32, coverage: f32, rgb: [u8; 3]) {
        if coverage <= 0.0 {
            return;
        }
        let index = (y * self.width + x) as usize;
        let source = [
            f32::from(rgb[0]) / 255.0,
            f32::from(rgb[1]) / 255.0,
            f32::from(rgb[2]) / 255.0,
            coverage.clamp(0.0, 1.0),
        ];
        let destination = self.pixels[index];
        let alpha = source[3] + destination[3] * (1.0 - source[3]);
        if alpha <= 0.0 {
            return;
        }
        let channel = |s: f32, d: f32| (s * source[3] + d * destination[3] * (1.0 - source[3])) / alpha;
        self.pixels[index] = [
            channel(source[0], destination[0]),
            channel(source[1], destination[1]),
            channel(source[2], destination[2]),
            alpha,
        ];
    }

    fn into_rgba(self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.pixels.len() * 4);
        for [r, g, b, a] in self.pixels {
            out.push((r.clamp(0.0, 1.0) * 255.0).round() as u8);
            out.push((g.clamp(0.0, 1.0) * 255.0).round() as u8);
            out.push((b.clamp(0.0, 1.0) * 255.0).round() as u8);
            out.push((a.clamp(0.0, 1.0) * 255.0).round() as u8);
        }
        out
    }
}

fn paint_sdf(canvas: &mut Canvas, rgb: [u8; 3], sdf: impl Fn(f64, f64) -> f64) {
    for y in 0..canvas.height {
        for x in 0..canvas.width {
            let px = f64::from(x) + 0.5;
            let py = f64::from(y) + 0.5;
            let distance = sdf(px, py);
            let coverage = (0.5 - distance).clamp(0.0, 1.0) as f32;
            canvas.paint(x, y, coverage, rgb);
        }
    }
}

fn circle_sdf(px: f64, py: f64, cx: f64, cy: f64, radius: f64) -> f64 {
    (px - cx).hypot(py - cy) - radius
}

fn ring_sdf(px: f64, py: f64, cx: f64, cy: f64, mid_radius: f64, half_width: f64) -> f64 {
    ((px - cx).hypot(py - cy) - mid_radius).abs() - half_width
}

fn segment_sdf(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64, half_width: f64) -> f64 {
    let abx = bx - ax;
    let aby = by - ay;
    let length_sq = abx * abx + aby * aby;
    let t =
        if length_sq > 0.0 { (((px - ax) * abx + (py - ay) * aby) / length_sq).clamp(0.0, 1.0) } else { 0.0 };
    let nearest_x = ax + abx * t;
    let nearest_y = ay + aby * t;
    (px - nearest_x).hypot(py - nearest_y) - half_width
}

fn round_rect_sdf(px: f64, py: f64, cx: f64, cy: f64, half_w: f64, half_h: f64, radius: f64) -> f64 {
    let qx = (px - cx).abs() - half_w + radius;
    let qy = (py - cy).abs() - half_h + radius;
    let outside = qx.max(0.0).hypot(qy.max(0.0));
    let inside = qx.max(qy).min(0.0);
    outside + inside - radius
}

/// 44x44 RGBA tray icon. `mono` draws a black alpha-only template for the
/// macOS menu bar (system recolours it); otherwise a pine tile with a white
/// quay mark works on both light and dark Linux panels. Recording shows a
/// filled status dot; paused/off shows an outlined dot. No colour glow.
fn tray_icon_rgba(recording: bool, mono: bool) -> Vec<u8> {
    let mut canvas = Canvas::new(ICON_SIZE, ICON_SIZE);
    let ink = if mono { BLACK } else { WHITE };
    if !mono {
        paint_sdf(&mut canvas, PINE, |x, y| round_rect_sdf(x, y, 22.0, 22.0, 19.0, 19.0, 9.0));
    }
    paint_sdf(&mut canvas, ink, |x, y| ring_sdf(x, y, 20.5, 20.5, 11.0, 1.4));
    paint_sdf(&mut canvas, ink, |x, y| segment_sdf(x, y, 28.0, 28.0, 34.5, 34.5, 1.6));
    if recording {
        paint_sdf(&mut canvas, ink, |x, y| circle_sdf(x, y, 35.0, 9.0, 4.3));
    } else {
        paint_sdf(&mut canvas, ink, |x, y| ring_sdf(x, y, 35.0, 9.0, 3.7, 1.3));
    }
    canvas.into_rgba()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(mode: TrackingMode, recording: bool, supported: bool) -> TrackingStatus {
        TrackingStatus {
            mode,
            recording,
            supported,
            accessibility: crate::activity::AccessibilityState::Allowed,
            idle_pause: None,
        }
    }

    #[test]
    fn icons_have_alpha_and_transparent_corners() {
        for recording in [false, true] {
            for mono in [false, true] {
                let rgba = tray_icon_rgba(recording, mono);
                assert_eq!(rgba.len(), (ICON_SIZE * ICON_SIZE * 4) as usize);
                assert_eq!(&rgba[0..4], &[0, 0, 0, 0], "top-left corner transparent");
                let opaque = rgba.as_chunks::<4>().0.iter().filter(|p| p[3] > 0).count();
                assert!(opaque > 200, "icon has a visible mark ({opaque} pixels)");
            }
        }
    }

    #[test]
    fn template_icon_is_monochrome_and_recording_state_is_visible() {
        let idle = tray_icon_rgba(false, true);
        let recording = tray_icon_rgba(true, true);
        assert_ne!(idle, recording, "recording shows a filled dot variant");
        for pixel in recording.as_chunks::<4>().0 {
            assert_eq!(&pixel[0..3], &[0, 0, 0], "template uses alpha only");
        }
        let opaque_at = |rgba: Vec<u8>, x: u32, y: u32| rgba[((y * ICON_SIZE + x) * 4 + 3) as usize];
        assert!(opaque_at(recording, 35, 9) > 200, "recording shows a filled dot");
        assert_eq!(opaque_at(idle, 35, 9), 0, "paused shows an outlined dot");
    }

    #[test]
    fn coloured_icon_uses_pine_and_changes_with_recording() {
        let idle = tray_icon_rgba(false, false);
        let recording = tray_icon_rgba(true, false);
        assert_ne!(idle, recording);
        assert!(
            recording.as_chunks::<4>().0.contains(&[PINE[0], PINE[1], PINE[2], 255]),
            "coloured icon has a pine tile"
        );
        assert!(
            recording.as_chunks::<4>().0.contains(&[255, 255, 255, 255]),
            "coloured icon has a white mark"
        );
    }

    #[test]
    fn placement_uses_logical_coordinates_on_a_mixed_scale_layout() {
        let monitors = [
            logical_monitor(2.0, (0.0, 0.0, 2880.0, 1800.0), (0.0, 0.0, 2880.0, 1740.0)),
            logical_monitor(1.0, (2880.0, -1080.0, 1920.0, 1080.0), (2880.0, -1080.0, 1920.0, 1050.0)),
        ];
        let size = (320.0, 320.0);
        // External 1x display to the right and above, with a bottom panel:
        // icon at its physical bottom-right, popover above it and clamped in.
        let placement = select_monitor_and_place(&monitors, Some((4740.0, -24.0, 24.0, 24.0)), None, size)
            .expect("placement");
        assert_eq!(placement.monitor_index, 1);
        assert_eq!(placement.x, 2880.0 + 1920.0 - 320.0 - 8.0);
        assert_eq!(placement.y, -1080.0 + 1050.0 - 320.0 - 8.0);

        // Zero rect and (0, 0) click: use the cursor and its monitor.
        let placement = select_monitor_and_place(&monitors, None, Some((4000.0, -200.0)), size)
            .expect("cursor placement");
        assert_eq!(placement.monitor_index, 1);
        assert_eq!(placement.x, 4000.0 - 320.0 / 2.0);
        assert_eq!(placement.y, -200.0 - 320.0 - 6.0);

        // Primary 2x display: physical icon pixels convert to logical points.
        let placement = select_monitor_and_place(&monitors, Some((2800.0, 30.0, 48.0, 48.0)), None, size)
            .expect("primary placement");
        assert_eq!(placement.monitor_index, 0);
        assert_eq!(placement.x, 1440.0 - 320.0 - 8.0);
        assert_eq!(placement.y, 15.0 + 24.0 + 6.0);
    }

    #[test]
    fn placement_without_anchor_falls_back_to_logical_work_area_corner() {
        let monitors = [logical_monitor(2.0, (0.0, 0.0, 2880.0, 1800.0), (0.0, 0.0, 2880.0, 1740.0))];
        let placement = select_monitor_and_place(&monitors, None, None, (POPOVER_WIDTH, POPOVER_HEIGHT))
            .expect("fallback placement");
        assert_eq!(placement.monitor_index, 0);
        assert_eq!(placement.x, 1440.0 - POPOVER_WIDTH - 8.0);
        assert_eq!(placement.y, 8.0);
    }

    #[test]
    fn close_decision_quits_without_a_usable_tray_or_when_setting_is_off() {
        assert_eq!(close_action(true, true), CloseAction::Hide);
        assert_eq!(close_action(true, false), CloseAction::Quit);
        assert_eq!(close_action(false, true), CloseAction::Quit);
        assert_eq!(close_action(false, false), CloseAction::Quit);
    }

    #[test]
    fn toggle_handles_first_click_tray_close_and_click_elsewhere() {
        let mut toggle = PopoverToggle::default();
        // First click opens without a prior show.
        assert_eq!(toggle.on_tray_click(0), TrayClickAction::Show);
        toggle.on_shown();
        assert!(toggle.is_visible());

        // Pressing the tray icon while open: focus loss hides first, then the
        // click-up within 500 ms is consumed and does not reopen.
        toggle.on_hidden(HideCause::FocusLost, 1_000);
        assert_eq!(toggle.on_tray_click(1_100), TrayClickAction::Ignore);
        assert_eq!(toggle.on_tray_click(1_300), TrayClickAction::Show);

        // Clicking another app hides by focus loss. A much later tray click
        // must open on the first press rather than being swallowed.
        toggle.on_shown();
        toggle.on_hidden(HideCause::FocusLost, 20_000);
        assert_eq!(toggle.on_tray_click(60_000), TrayClickAction::Show);

        // Just outside the consume window also opens.
        toggle.on_shown();
        toggle.on_hidden(HideCause::FocusLost, 70_000);
        let within = 70_000 + FOCUS_LOSS_CONSUME_MS;
        assert_eq!(toggle.on_tray_click(within), TrayClickAction::Ignore);
        toggle.on_shown();
        toggle.on_hidden(HideCause::FocusLost, 70_000);
        assert_eq!(toggle.on_tray_click(within + 1), TrayClickAction::Show);

        // Other hides clear the consume flag; the small debounce still applies.
        toggle.on_shown();
        toggle.on_hidden(HideCause::Other, 80_000);
        assert_eq!(toggle.on_tray_click(80_050), TrayClickAction::Ignore);
        assert_eq!(toggle.on_tray_click(80_500), TrayClickAction::Show);
    }

    #[test]
    fn focus_timeout_keeps_the_popover_open_when_focus_never_arrives() {
        let mut focus = FocusTracker::default();
        focus.on_shown(0);
        assert_eq!(focus.on_focus(false, 100), FocusDecision::Ignore);
        assert_eq!(focus.on_focus(false, 500), FocusDecision::KeepOpen);
        focus.on_hidden();

        focus.on_shown(1_000);
        assert_eq!(focus.on_focus(true, 1_100), FocusDecision::Ignore);
        assert_eq!(focus.on_focus(false, 5_000), FocusDecision::Hide);
        assert_eq!(focus.on_focus(false, 5_100), FocusDecision::Ignore);
        focus.on_hidden();

        focus.on_shown(20_000);
        assert_eq!(focus.on_focus(false, 20_100), FocusDecision::Ignore);
        assert_eq!(focus.on_focus(false, 20_300), FocusDecision::KeepOpen);
        assert!(focus.timed_out);
    }

    #[test]
    fn late_focus_counts_as_focused_and_its_later_loss_hides() {
        let mut focus = FocusTracker::default();
        focus.on_shown(10_000);
        assert_eq!(focus.on_focus(true, 10_400), FocusDecision::Ignore);
        assert!(focus.focused);
        assert!(!focus.timed_out);
        assert_eq!(focus.on_focus(false, 10_500), FocusDecision::Hide);
        assert_eq!(focus.on_focus(false, 10_600), FocusDecision::Ignore);

        // Focus arriving after a timeout (a first unfocused event) still
        // counts, and its later loss hides the popover.
        focus.on_shown(20_000);
        assert_eq!(focus.on_focus(false, 20_400), FocusDecision::KeepOpen);
        assert_eq!(focus.on_focus(true, 21_000), FocusDecision::Ignore);
        assert!(focus.focused);
        assert!(!focus.timed_out);
        assert_eq!(focus.on_focus(false, 22_000), FocusDecision::Hide);
    }

    #[test]
    fn click_away_decision_uses_physical_root_coordinates_across_monitors() {
        let popover = RectF { x: 2880.0, y: 40.0, width: 320.0, height: 320.0 };
        // Only hides while visible and when the popover rect is known.
        assert_eq!(click_away_decision(false, Some(popover), 100.0, 100.0), ClickAwayDecision::Ignore);
        assert_eq!(click_away_decision(true, None, 100.0, 100.0), ClickAwayDecision::Ignore);
        // Click on the primary monitor, to the left of the popover.
        assert_eq!(click_away_decision(true, Some(popover), 100.0, 100.0), ClickAwayDecision::Hide);
        // Inside the popover on the secondary monitor, including top-left.
        assert_eq!(click_away_decision(true, Some(popover), 2880.0, 40.0), ClickAwayDecision::Ignore);
        assert_eq!(click_away_decision(true, Some(popover), 3199.0, 359.0), ClickAwayDecision::Ignore);
        // Right/bottom edges are outside and just past the left/top are too.
        assert_eq!(click_away_decision(true, Some(popover), 3200.0, 360.0), ClickAwayDecision::Hide);
        assert_eq!(click_away_decision(true, Some(popover), 2879.0, 100.0), ClickAwayDecision::Hide);
        assert_eq!(click_away_decision(true, Some(popover), 3000.0, 39.0), ClickAwayDecision::Hide);

        // A monitor arrangement with negative physical coordinates.
        let left = RectF { x: -1920.0, y: 0.0, width: 640.0, height: 480.0 };
        assert_eq!(click_away_decision(true, Some(left), -1920.0, 0.0), ClickAwayDecision::Ignore);
        assert_eq!(click_away_decision(true, Some(left), -1900.0, 60.0), ClickAwayDecision::Ignore);
        assert_eq!(click_away_decision(true, Some(left), -1281.0, 479.0), ClickAwayDecision::Ignore);
        assert_eq!(click_away_decision(true, Some(left), -1280.0, 60.0), ClickAwayDecision::Hide);
        assert_eq!(click_away_decision(true, Some(left), 185.0, 60.0), ClickAwayDecision::Hide);
    }

    #[test]
    fn parses_the_tracking_status_event_payload_round_trip() {
        let changed = TrackingStatusChanged {
            status: TrackingStatus {
                mode: TrackingMode::OnDemand,
                recording: true,
                supported: true,
                accessibility: crate::activity::AccessibilityState::NotAllowed,
                idle_pause: Some(crate::activity::IdlePauseState::Available),
            },
        };
        let json = serde_json::to_string(&changed).expect("serialise");
        assert_eq!(
            json,
            r#"{"status":{"mode":"onDemand","recording":true,"supported":true,"accessibility":"notAllowed","idlePause":"available"}}"#
        );
        assert_eq!(parse_tracking_status(&json).expect("parse"), changed.status);
        assert!(parse_tracking_status("{}").is_err());
        assert!(parse_tracking_status("nonsense").is_err());
    }

    #[test]
    fn menu_presentation_follows_tracking_status() {
        let automatic = presentation(&status(TrackingMode::Automatic, true, true));
        assert_eq!(automatic.start_pause, "Pause tracking");
        assert!(automatic.start_pause_enabled);
        assert!(automatic.mode_automatic);
        assert!(!automatic.mode_off);

        let paused = presentation(&status(TrackingMode::OnDemand, false, true));
        assert_eq!(paused.start_pause, "Start tracking");
        assert!(paused.mode_on_demand);

        let off = presentation(&status(TrackingMode::Off, false, true));
        assert_eq!(off.start_pause, "Start tracking");
        assert!(off.mode_off);

        let unsupported = presentation(&status(TrackingMode::Off, false, false));
        assert!(!unsupported.start_pause_enabled);
    }

    #[test]
    fn keep_running_defaults_on_and_persists() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        assert!(load_keep_running(&store));
        store.set_kv(SETTINGS, KEY_KEEP_RUNNING, &false).unwrap();
        assert!(!load_keep_running(&store));
        store.set_kv(SETTINGS, KEY_KEEP_RUNNING, &true).unwrap();
        assert!(load_keep_running(&store));
    }

    #[test]
    fn tray_state_is_send_and_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<TrayState>();
        assert_send_sync::<TrayActivity>();
    }
}
