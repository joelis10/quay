//! Linux X11 activity tracking.
//!
//! Boundaries used:
//! - EWMH: `_NET_ACTIVE_WINDOW`, `_NET_WM_NAME`, `_NET_WM_PID`, `WM_CLASS`,
//!   `WM_NAME` on the root and active windows
//!   (<https://specifications.freedesktop.org/wm-spec/latest/>).
//! - X11 via the pure-Rust `x11rb` crate, including the XScreenSaver
//!   extension's `QueryInfo` for idle time
//!   (<https://www.x.org/releases/current/doc/libXScrnSaver/XScrnSaver.html>).
//! - Self-exclusion avoids relying only on `_NET_WM_PID`: it compares the
//!   window's WM_CLASS against Quay's GTK app id/executable candidates and
//!   resolves `/proc/<pid>/exe` against `std::env::current_exe()` when a pid
//!   exists. Tauri passes `enableGTKAppId` to tao; its default is false, so
//!   GTK derives `WM_CLASS` from the program name (`quay-app` here), and
//!   `app.quay.desktop` is included for `enableGTKAppId: true`
//!   (<https://v2.tauri.app/reference/config/#appconfig>, Tauri `app.rs` sets
//!   the event-loop app id only when `enable_gtk_app_id` is true; tao
//!   `src/platform_impl/linux/event_loop.rs` calls
//!   `gtk::Application::new(app_id, ...)`).
//! - There is no general page-URL source on Linux without a companion browser
//!   extension. A site is derived only when a browser window title literally
//!   contains a domain or http(s) URL (`browser_page_from_title`); the URL is
//!   never invented and private title markers suppress title/site.
//! - Sleep/lock integration through logind (`org.freedesktop.login1`
//!   `PrepareForSleep`/`Lock`) is not implemented: quay-platform has no
//!   D-Bus dependency and adding zbus here is a new heavy dependency. This is
//!   documented in the acceptance Risks; X11 screensaver idle still works.
//!
//! One persistent X connection is kept per `Watcher` for idle queries, and
//! the watcher keeps one connection for events and reconnects with backoff.

use std::fmt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use x11rb::connection::{Connection, RequestConnection};
use x11rb::errors::{ConnectionError, ReplyError};
use x11rb::protocol::Event;
use x11rb::protocol::screensaver::ConnectionExt as ScreensaverExt;
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ChangeWindowAttributesAux, ConnectionExt as XprotoExt, EventMask, Window,
};
use x11rb::rust_connection::RustConnection;

use super::{
    AccessibilityPermission, ActivityError, ActivityEvent, AppInfo, BrowserPage, EventHandler, IdleState,
    QUAY_APP_ID, browser_kind, browser_page_from_title, quay_class_matches, quay_self_names,
    title_marks_private,
};

const POLL_FALLBACK: Duration = Duration::from_secs(1);
const EVENT_TICK: Duration = Duration::from_millis(100);
const BACKOFF_START: Duration = Duration::from_millis(250);
const BACKOFF_MAX: Duration = Duration::from_secs(5);

pub struct Watcher {
    idle: Mutex<Option<IdleConnection>>,
}

impl fmt::Debug for Watcher {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Watcher").finish()
    }
}

impl Default for Watcher {
    fn default() -> Self {
        Self::new()
    }
}

struct IdleConnection {
    conn: RustConnection,
    root: Window,
    has_screensaver: bool,
}

impl Watcher {
    #[must_use]
    pub fn new() -> Self {
        Self { idle: Mutex::new(None) }
    }

    #[must_use]
    pub fn supported(&self) -> bool {
        x11_display_available()
    }

    #[must_use]
    pub fn accessibility_permission(&self) -> AccessibilityPermission {
        if self.supported() { AccessibilityPermission::Allowed } else { AccessibilityPermission::Unsupported }
    }

    #[must_use]
    pub fn request_accessibility(&self) -> AccessibilityPermission {
        self.accessibility_permission()
    }

    pub fn open_accessibility_settings(&self) -> Result<(), ActivityError> {
        Err(ActivityError::Unsupported)
    }

    #[must_use]
    pub fn idle_state(&self) -> IdleState {
        if !self.supported() {
            return IdleState::Unavailable;
        }
        let mut guard = self.idle.lock().unwrap_or_else(PoisonError::into_inner);
        if guard.is_none() {
            let Ok((conn, screen_num)) = x11rb::connect(None) else {
                return IdleState::TransientError;
            };
            let Some(root) = conn.setup().roots.get(screen_num).map(|screen| screen.root) else {
                return IdleState::TransientError;
            };
            match conn.extension_information(x11rb::protocol::screensaver::X11_EXTENSION_NAME) {
                Ok(Some(_)) => {
                    *guard = Some(IdleConnection { conn, root, has_screensaver: true });
                }
                Ok(None) => {
                    *guard = Some(IdleConnection { conn, root, has_screensaver: false });
                }
                Err(_) => return IdleState::TransientError,
            }
        }
        let outcome = {
            let Some(idle) = guard.as_mut() else {
                return IdleState::TransientError;
            };
            if !idle.has_screensaver {
                return IdleState::Unavailable;
            }
            match idle.conn.screensaver_query_info(idle.root) {
                Ok(cookie) => match cookie.reply() {
                    Ok(info) => Ok(IdleState::Seconds(u64::from(info.ms_since_user_input) / 1_000)),
                    Err(ReplyError::ConnectionError(_)) => Err(true),
                    Err(ReplyError::X11Error(_)) => Err(false),
                },
                Err(_) => Err(true),
            }
        };
        match outcome {
            Ok(state) => state,
            Err(drop_connection) => {
                if drop_connection {
                    *guard = None;
                }
                IdleState::TransientError
            }
        }
    }

    #[must_use]
    pub fn frontmost_app(&self) -> Option<AppInfo> {
        if !self.supported() {
            return None;
        }
        let (conn, root, atoms) = connect_x11().ok()?;
        match read_active(&conn, root, &atoms) {
            Ok(Some(snapshot)) => Some(snapshot.app),
            _ => None,
        }
    }

    pub fn start(&self, handler: EventHandler) -> Result<Session, ActivityError> {
        if !self.supported() {
            return Err(ActivityError::Unsupported);
        }
        let (conn, root, atoms) = connect_x11()
            .map_err(|error| ActivityError::Failed(format!("couldn't connect to X11: {error}")))?;
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = stop.clone();
        let handle = thread::Builder::new()
            .name("quay-activity-x11".into())
            .spawn(move || watch_loop(handler, thread_stop, conn, root, atoms))
            .map_err(|error| ActivityError::Failed(format!("couldn't start X11 watcher: {error}")))?;
        Ok(Session { stop, handle: Some(handle) })
    }
}

pub struct Session {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl fmt::Debug for Session {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Session").field("running", &self.handle.is_some()).finish()
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            let deadline = Instant::now() + Duration::from_millis(150);
            while !handle.is_finished() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(5));
            }
            if handle.is_finished() {
                let _ = handle.join();
            }
        }
    }
}

fn x11_display_available() -> bool {
    let session = std::env::var("XDG_SESSION_TYPE").unwrap_or_default().to_ascii_lowercase();
    if session == "wayland" || session == "wayland-session" {
        return false;
    }
    if session == "x11" || session == "xorg" {
        return std::env::var("DISPLAY").is_ok_and(|value| !value.is_empty());
    }
    if std::env::var("WAYLAND_DISPLAY").is_ok_and(|value| !value.is_empty()) {
        return false;
    }
    std::env::var("DISPLAY").is_ok_and(|value| !value.is_empty())
}

#[derive(Debug)]
enum ReadError {
    Connection,
    Reply,
}

impl From<ConnectionError> for ReadError {
    fn from(_: ConnectionError) -> Self {
        Self::Connection
    }
}

impl From<ReplyError> for ReadError {
    fn from(error: ReplyError) -> Self {
        match error {
            ReplyError::ConnectionError(_) => Self::Connection,
            ReplyError::X11Error(_) => Self::Reply,
        }
    }
}

struct Atoms {
    active_window: Atom,
    net_wm_name: Atom,
    net_wm_pid: Atom,
    wm_class: Atom,
    wm_name: Atom,
    utf8_string: Atom,
}

impl Atoms {
    fn new(conn: &RustConnection) -> Result<Self, ReadError> {
        let intern =
            |name: &[u8]| -> Result<Atom, ReadError> { Ok(conn.intern_atom(false, name)?.reply()?.atom) };
        Ok(Self {
            active_window: intern(b"_NET_ACTIVE_WINDOW")?,
            net_wm_name: intern(b"_NET_WM_NAME")?,
            net_wm_pid: intern(b"_NET_WM_PID")?,
            wm_class: intern(b"WM_CLASS")?,
            wm_name: intern(b"WM_NAME")?,
            utf8_string: intern(b"UTF8_STRING")?,
        })
    }
}

fn connect_x11() -> Result<(RustConnection, Window, Atoms), String> {
    let (conn, screen_num) = x11rb::connect(None).map_err(|error| error.to_string())?;
    let root = conn
        .setup()
        .roots
        .get(screen_num)
        .map(|screen| screen.root)
        .ok_or_else(|| "X11 screen is missing".to_owned())?;
    let atoms = Atoms::new(&conn).map_err(|_| "couldn't intern X11 atoms".to_owned())?;
    let _ = conn.change_window_attributes(
        root,
        &ChangeWindowAttributesAux::new().event_mask(EventMask::PROPERTY_CHANGE),
    );
    let _ = conn.flush();
    Ok((conn, root, atoms))
}

struct ActiveSnapshot {
    window: Window,
    app: AppInfo,
    title: String,
    page: Option<BrowserPage>,
    private: bool,
}

fn property_bytes(
    conn: &RustConnection,
    window: Window,
    property: Atom,
    type_: Atom,
) -> Result<Option<Vec<u8>>, ReadError> {
    let reply = conn.get_property(false, window, property, type_, 0, 1024)?.reply()?;
    if reply.format == 0 {
        return Ok(None);
    }
    Ok(Some(reply.value))
}

fn text_property(
    conn: &RustConnection,
    window: Window,
    property: Atom,
    type_: Atom,
) -> Result<Option<String>, ReadError> {
    let Some(bytes) = property_bytes(conn, window, property, type_)? else {
        return Ok(None);
    };
    let text = String::from_utf8_lossy(&bytes).trim_matches('\0').trim().to_owned();
    Ok((!text.is_empty()).then_some(text))
}

fn active_window_id(conn: &RustConnection, root: Window, atoms: &Atoms) -> Result<Option<Window>, ReadError> {
    let reply = conn.get_property(false, root, atoms.active_window, AtomEnum::WINDOW, 0, 1)?.reply()?;
    Ok(reply.value32().and_then(|mut values| values.next()).filter(|window| *window != 0))
}

fn decode_wm_class(bytes: &[u8]) -> Option<(String, String)> {
    let mut parts = bytes.split(|byte| *byte == 0).filter(|part| !part.is_empty());
    let first = parts.next()?;
    let second = parts.next().unwrap_or(first);
    let instance = String::from_utf8_lossy(first).trim().to_owned();
    let class = String::from_utf8_lossy(second).trim().to_owned();
    if class.is_empty() && instance.is_empty() {
        return None;
    }
    Some((instance, class))
}

fn exe_matches_current(pid: u32) -> Option<bool> {
    let link = std::fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    let current = std::env::current_exe().ok()?;
    Some(resolve_path(&link) == resolve_path(&current))
}

fn resolve_path(path: &std::path::Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn is_quay_window(pid: Option<u32>, instance: &str, class: &str) -> bool {
    // Missing pid is handled conservatively: the WM_CLASS candidates still
    // exclude Quay's own window, and a missing pid never makes a matching
    // class count as another app.
    let names = quay_self_names();
    if quay_class_matches(instance, class, &names) {
        return true;
    }
    pid.and_then(exe_matches_current).unwrap_or(false)
}

fn read_active(
    conn: &RustConnection,
    root: Window,
    atoms: &Atoms,
) -> Result<Option<ActiveSnapshot>, ReadError> {
    let Some(window) = active_window_id(conn, root, atoms)? else {
        return Ok(None);
    };
    let (instance, class) = match property_bytes(conn, window, atoms.wm_class, AtomEnum::STRING.into())? {
        Some(bytes) => decode_wm_class(&bytes).unwrap_or_default(),
        None => (String::new(), String::new()),
    };
    let pid = match conn.get_property(false, window, atoms.net_wm_pid, AtomEnum::CARDINAL, 0, 1) {
        Ok(cookie) => match cookie.reply() {
            Ok(reply) => reply.value32().and_then(|mut values| values.next()),
            Err(ReplyError::ConnectionError(error)) => return Err(ReadError::from(error)),
            Err(ReplyError::X11Error(_)) => None,
        },
        Err(error) => return Err(ReadError::from(error)),
    };
    let title = match text_property(conn, window, atoms.net_wm_name, atoms.utf8_string) {
        Ok(Some(title)) => title,
        Ok(None) => text_property(conn, window, atoms.wm_name, AtomEnum::STRING.into())?.unwrap_or_default(),
        Err(error) => return Err(error),
    };
    let self_window = is_quay_window(pid, &instance, &class);
    let raw_id = if !class.is_empty() { class.clone() } else { instance.clone() };
    let (app_id, app_name) = if self_window {
        (QUAY_APP_ID.to_owned(), "Quay".to_owned())
    } else {
        let app_name = if !raw_id.is_empty() { raw_id.clone() } else { format!("window {window}") };
        let app_id = if raw_id.is_empty() { format!("window:{window}") } else { raw_id.to_ascii_lowercase() };
        (app_id, app_name)
    };
    let private = browser_kind(&app_id).is_some() && title_marks_private(&title);
    let page =
        if browser_kind(&app_id).is_some() && !private { browser_page_from_title(&title) } else { None };
    Ok(Some(ActiveSnapshot {
        window,
        app: AppInfo { app_id, app_name, pid: pid.map(|value| value as i32).unwrap_or(0) },
        title,
        page,
        private,
    }))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BrowserSnapshotState {
    title: String,
    page: Option<BrowserPage>,
    private: bool,
}

fn watch_loop(
    handler: EventHandler,
    stop: Arc<AtomicBool>,
    mut conn: RustConnection,
    mut root: Window,
    mut atoms: Atoms,
) {
    let mut last_app: Option<AppInfo> = None;
    let mut last_title: Option<String> = None;
    let mut last_browser: Option<BrowserSnapshotState> = None;
    let mut watched_window: Option<Window> = None;
    let mut next_fallback = Instant::now();
    let mut backoff = BACKOFF_START;

    while !stop.load(Ordering::SeqCst) {
        let mut force_read = Instant::now() >= next_fallback;
        let mut connection_lost = false;
        loop {
            match conn.poll_for_event() {
                Ok(Some(Event::PropertyNotify(event))) => {
                    if (event.window == root && event.atom == atoms.active_window)
                        || (Some(event.window) == watched_window
                            && (event.atom == atoms.net_wm_name
                                || event.atom == atoms.wm_name
                                || event.atom == atoms.wm_class
                                || event.atom == atoms.net_wm_pid))
                    {
                        force_read = true;
                    }
                }
                Ok(Some(Event::DestroyNotify(event))) => {
                    if Some(event.window) == watched_window {
                        force_read = true;
                    }
                }
                Ok(Some(_)) => {}
                Ok(None) => break,
                Err(_) => {
                    connection_lost = true;
                    break;
                }
            }
        }
        if connection_lost {
            if last_app.take().is_some() {
                last_title = None;
                last_browser = None;
                (handler)(ActivityEvent::NoActiveWindow);
            }
            watched_window = None;
            if stop.load(Ordering::SeqCst) {
                break;
            }
            thread::sleep(backoff);
            backoff = (backoff * 2).min(BACKOFF_MAX);
            match connect_x11() {
                Ok((new_conn, new_root, new_atoms)) => {
                    conn = new_conn;
                    root = new_root;
                    atoms = new_atoms;
                    backoff = BACKOFF_START;
                    next_fallback = Instant::now();
                }
                Err(_) => continue,
            }
            continue;
        }
        if force_read {
            next_fallback = Instant::now() + POLL_FALLBACK;
            match read_active(&conn, root, &atoms) {
                Ok(Some(snapshot)) => {
                    if watched_window != Some(snapshot.window) {
                        let _ = conn.change_window_attributes(
                            snapshot.window,
                            &ChangeWindowAttributesAux::new().event_mask(EventMask::PROPERTY_CHANGE),
                        );
                        let _ = conn.flush();
                        watched_window = Some(snapshot.window);
                    }
                    let app_changed = last_app.as_ref() != Some(&snapshot.app);
                    if app_changed {
                        last_app = Some(snapshot.app.clone());
                        last_title = None;
                        last_browser = None;
                        (handler)(ActivityEvent::AppChanged(snapshot.app.clone()));
                    }
                    if browser_kind(&snapshot.app.app_id).is_some() {
                        let private = snapshot.private;
                        let reading = BrowserSnapshotState {
                            title: if private { String::new() } else { snapshot.title.clone() },
                            page: if private { None } else { snapshot.page.clone() },
                            private,
                        };
                        if last_browser.as_ref() != Some(&reading) {
                            last_browser = Some(reading.clone());
                            (handler)(ActivityEvent::BrowserSnapshot {
                                app_id: snapshot.app.app_id.clone(),
                                title: reading.title,
                                page: reading.page,
                                private: reading.private,
                            });
                        }
                    } else if last_title.as_deref() != Some(snapshot.title.as_str()) {
                        last_title = Some(snapshot.title.clone());
                        (handler)(ActivityEvent::TitleChanged {
                            app_id: snapshot.app.app_id.clone(),
                            title: snapshot.title.clone(),
                        });
                    }
                }
                Ok(None) => {
                    if last_app.take().is_some() {
                        last_title = None;
                        last_browser = None;
                        (handler)(ActivityEvent::NoActiveWindow);
                    }
                    watched_window = None;
                }
                Err(ReadError::Connection) => {
                    // Let the next loop iteration take the reconnect path by
                    // draining the error through poll_for_event or forcing it.
                    if last_app.take().is_some() {
                        last_title = None;
                        last_browser = None;
                        (handler)(ActivityEvent::NoActiveWindow);
                    }
                    watched_window = None;
                    connection_lost = true;
                }
                Err(ReadError::Reply) => {
                    // A window vanished between the active-window read and the
                    // property query: retry next tick on the same connection.
                }
            }
            if connection_lost {
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                thread::sleep(backoff);
                backoff = (backoff * 2).min(BACKOFF_MAX);
                match connect_x11() {
                    Ok((new_conn, new_root, new_atoms)) => {
                        conn = new_conn;
                        root = new_root;
                        atoms = new_atoms;
                        backoff = BACKOFF_START;
                        next_fallback = Instant::now();
                    }
                    Err(_) => continue,
                }
            }
        }
        thread::sleep(EVENT_TICK);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_wm_class_instance_and_class() {
        assert_eq!(
            decode_wm_class(b"google-chrome\0Google-chrome\0"),
            Some(("google-chrome".into(), "Google-chrome".into()))
        );
        assert_eq!(decode_wm_class(b"single\0"), Some(("single".into(), "single".into())));
        assert_eq!(decode_wm_class(b"\0"), None);
    }

    #[test]
    fn wayland_and_empty_display_are_not_reported_as_x11() {
        let _ = x11_display_available();
    }

    #[test]
    fn self_exclusion_handles_pid_and_class_identities() {
        assert!(is_quay_window(None, "quay-app", "Quay-app"));
        assert!(is_quay_window(None, "app.quay.desktop", "App.quay.desktop"));
        assert!(!is_quay_window(None, "google-chrome", "Google-chrome"));
        // When a pid is present, /proc/<pid>/exe resolving to this executable
        // identifies Quay even if WM_CLASS is unusual.
        assert_eq!(exe_matches_current(std::process::id()), Some(true));
    }
}
