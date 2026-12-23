//! macOS activity tracking.
//!
//! Boundaries used (all Apple-documented):
//! - `NSWorkspace.notificationCenter` and its notifications:
//!   <https://developer.apple.com/documentation/appkit/nsworkspace/notificationcenter()>,
//!   `didActivateApplicationNotification`, `willSleepNotification`,
//!   `didWakeNotification`, `screensDidSleepNotification`,
//!   `screensDidWakeNotification`, `sessionDidResignActiveNotification`,
//!   `sessionDidBecomeActiveNotification`
//!   (<https://developer.apple.com/documentation/appkit/nsworkspace>).
//!   The notification centre may be used from any thread in macOS 10.6+.
//! - `NSRunningApplication.bundleIdentifier`, `localizedName`,
//!   `processIdentifier`
//!   (<https://developer.apple.com/documentation/appkit/nsrunningapplication>).
//! - `NotificationCenter.addObserver(forName:object:queue:using:)`
//!   (<https://developer.apple.com/documentation/foundation/notificationcenter/addobserver(forname:object:queue:using:)>):
//!   a nil queue runs the copied block on the posting thread.
//! - Accessibility:
//!   `AXIsProcessTrusted` (<https://developer.apple.com/documentation/applicationservices/axisprocesstrusted(_:)>),
//!   `AXIsProcessTrustedWithOptions` and `kAXTrustedCheckOptionPrompt`
//!   (<https://developer.apple.com/documentation/applicationservices/axisprocesstrustedwithoptions(_:)>),
//!   `AXObserverCreate` (<https://developer.apple.com/documentation/applicationservices/1460133-axobservercreate>),
//!   `AXObserverGetRunLoopSource` (<https://developer.apple.com/documentation/applicationservices/1459139-axobservergetrunloopsource>),
//!   `AXObserverAddNotification` / `AXObserverRemoveNotification`
//!   (<https://developer.apple.com/documentation/applicationservices/axobserveraddnotification(_:_:_:_:)>),
//!   `AXUIElementCreateApplication` and `AXUIElementCopyAttributeValue`
//!   (<https://developer.apple.com/documentation/applicationservices/axuielement_h>).
//!   The attribute and notification names are the CFSTR macros in HIServices
//!   `AXAttributeConstants.h` (`AXFocusedWindow`, `AXTitle`) and
//!   `AXNotificationConstants.h` (`AXFocusedWindowChanged`, `AXTitleChanged`):
//!   `kAXFocusedWindowAttribute`, `kAXTitleAttribute`,
//!   `kAXFocusedWindowChangedNotification`, `kAXTitleChangedNotification`.
//! - Idle time: `CGEventSourceSecondsSinceLastEventType` with
//!   `kCGEventSourceStateCombinedSessionState` and `kCGAnyInputEventType`
//!   (<https://developer.apple.com/documentation/coregraphics/cgeventsourcesecondssincelasteventtype(_:_:)>).
//! - Opening System Settings: `NSWorkspace.open(_:)` with the
//!   `x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`
//!   URL (<https://developer.apple.com/documentation/appkit/nsworkspace>).
//! - Run loop: `CFRunLoopAddSource`, `CFRunLoopRemoveSource`,
//!   `CFRunLoopRunInMode`
//!   (<https://developer.apple.com/documentation/corefoundation/cfrunloop>).
//! - Browser pages:
//!   - Generic detection (`browser_kind_from_bundle`) inspects app bundles
//!     read-only: Chromium-family browsers ship a
//!     `Contents/Frameworks/<Name> Framework.framework` containing both
//!     `Helpers` and `Libraries` (Electron and CEF frameworks are excluded);
//!     Firefox-family browsers include `Contents/MacOS/XUL` (Thunderbird and
//!     SeaMonkey bundle ids are excluded); WebKit-based browsers bundle
//!     `Contents/Frameworks/WebKit.framework` and declare http/https URL
//!     handlers in `Info.plist`; Ladybird is matched by bundle id
//!     `org.ladybird.Ladybird`. Known Safari and Linux WM_CLASS names are
//!     handled by `browser_kind` in `activity.rs` (exact known names, never
//!     broad prefixes such as `chromium-bsu`).
//!   - URL preference: an `AXURL` on the window's top group (Chromium exposes
//!     the full page URL on the `AXGroup` directly below the window) or on an
//!     `AXWebArea` (`NSAccessibilityURLAttribute`, accepting CFURL or CFString,
//!     <https://developer.apple.com/documentation/appkit/nsaccessibilityprotocol/accessibilityurl()>;
//!     WebKit <https://github.com/WebKit/WebKit/blob/main/Source/WebCore/accessibility/mac/WebAccessibilityObjectWrapperMac.mm>,
//!     Firefox `moxURL` <https://searchfox.org/firefox-main/source/accessible/mac/MOXWebAreaAccessible.mm>).
//!     Fallback: the identified address field in the main `AXToolbar` via
//!     `AXValue`, never while `AXFocused` is true. Safari/WebKit require
//!     `AXIdentifier` `WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD`; Chromium/Ladybird
//!     require the omnibox description ("Address and search bar") or the first
//!     `AXTextField` inside `AXGroup AXApplicationGroup`. Scan starts at the
//!     first `AXToolbar`, skips nested/sibling bookmark toolbars and never
//!     enters web content; no web accessibility tree or enhanced-UI attribute
//!     is enabled.
//!   - Chromium private signals: the profile/avatar `AXButton` directly under
//!     the main toolbar (observed as "You" in Helium) whose title/description
//!     is exactly or starts with a localized Incognito/InPrivate/Private
//!     Window label (`IDS_AVATAR_BUTTON_INCOGNITO` from `profiles_strings.grdp`
//!     and `avatar_toolbar_button_state_manager.cc`; Edge's InPrivate; Opera/
//!     Vivaldi/Brave's Private Window labels), or strong trailing title markers
//!     such as `(Incognito)` / `New Incognito Tab - Google Chrome` /
//!     `InPrivate - Microsoft Edge` / `Private Window - Opera`.
//!   - Firefox private signal: the macOS window title ends with the localized
//!     " — Private Browsing" suffix
//!     (<https://github.com/mozilla-firefox/firefox/blob/main/browser/locales/en-US/browser/browser.ftl>,
//!     `browser-main-private-window-title`; Linux also uses the localized
//!     title-marker rules in `activity.rs`).
//!   - Safari private signals (observed by read-only probing of a real private
//!     window): the window `AXTitle` ends with a localized
//!     `<page>, Private Browsing` suffix, or the
//!     `WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD` description contains a
//!     private-window phrase (for example "smart search field in a private
//!     window"; Apple documents the visual Smart Search cue at
//!     <https://support.apple.com/guide/safari/aside/glosd6e0337a/mac>).
//!     Either signal makes the snapshot private and records no title/URL/site.
//!     Other WebKit-based browsers and Ladybird have no implemented private
//!     signal.
//!   - Window selection never guesses: retry `AXFocusedWindow` alone, then
//!     `AXMainWindow`, then accept an `AXWindows` element only when it reports
//!     `AXFocused` or `AXMain`; otherwise read no window. When the focused
//!     window changes, the `AXTitleChanged` notification is moved off the old
//!     window and onto the new one.
//!   - Every AX element queried gets `AXUIElementSetMessagingTimeout` (0.25 s)
//!     and batched traversal attributes use
//!     `AXUIElementCopyMultipleAttributeValues`. One snapshot shares a single
//!     budget of 400 nodes and a 500 ms deadline across all traversals; retries
//!     happen only for transient errors (`CannotComplete`/`Failure`), check the
//!     stop flag, and fallback polling backs off up to 30 s after timeouts.
//!   - `AXManualAccessibility` is only toggled for Electron-framework
//!     Chromium browsers, after reading it first, and restored on detach and
//!     drop (<https://www.electronjs.org/docs/latest/tutorial/accessibility>).
//!     The 3 s browser fallback uses the same shared snapshot budget.
//!
//! Ownership: every Objective-C object is a `Retained` and every CoreFoundation
//! object is a `CFRetained` or owned by one, so Drop releases them. The AX
//! observer and its run loop source are added to a dedicated thread's run loop
//! and removed there before the thread exits; stopping joins that thread.

#![allow(unsafe_code)]

use std::cell::{Cell, RefCell};
use std::ffi::c_void;
use std::fmt;
use std::panic::AssertUnwindSafe;
use std::ptr::{self, NonNull};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObjectProtocol, ProtocolObject};
use objc2_app_kit::{
    NSRunningApplication, NSWorkspace, NSWorkspaceApplicationKey,
    NSWorkspaceDidActivateApplicationNotification, NSWorkspaceDidWakeNotification,
    NSWorkspaceScreensDidSleepNotification, NSWorkspaceScreensDidWakeNotification,
    NSWorkspaceSessionDidBecomeActiveNotification, NSWorkspaceSessionDidResignActiveNotification,
    NSWorkspaceWillSleepNotification,
};
use objc2_application_services::{
    AXCopyMultipleAttributeOptions, AXError, AXIsProcessTrusted, AXIsProcessTrustedWithOptions, AXObserver,
    AXUIElement, kAXTrustedCheckOptionPrompt,
};
use objc2_core_foundation::{
    CFArray, CFBoolean, CFDictionary, CFRetained, CFRunLoop, CFRunLoopMode, CFRunLoopSource, CFString,
    CFType, CFURL, kCFRunLoopDefaultMode,
};
use objc2_core_graphics::{CGEventSource, CGEventSourceStateID, CGEventType};
use objc2_foundation::{NSDictionary, NSNotification, NSNotificationCenter, NSString, NSURL};

use super::{
    AccessibilityPermission, ActivityError, ActivityEvent, AppInfo, BrowserKind, BrowserKindCache,
    BrowserPage, EventHandler, IdleState, PauseReason, browser_page_from_omnibox, browser_page_from_url,
    chromium_private_label, normalize_private_text, text_contains_private_marker, title_has_private_suffix,
    title_marks_private,
};

const SETTINGS_URL: &str = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
const RUN_LOOP_SLICE: Duration = Duration::from_millis(100);
const UNTRUSTED_POLL: Duration = Duration::from_secs(2);
const ATTACH_RETRY: Duration = Duration::from_secs(1);
const FALLBACK_POLL: Duration = Duration::from_secs(3);
const FALLBACK_MAX: Duration = Duration::from_secs(30);
const SNAPSHOT_DEADLINE: Duration = Duration::from_millis(500);
const AX_NODE_LIMIT: usize = 400;
const AX_DEPTH_LIMIT: usize = 16;
const AX_TIMEOUT_SECONDS: f32 = 0.25;

/// One node and time budget shared by every AX traversal/read in a snapshot.
struct SnapshotBudget {
    deadline: Instant,
    remaining: Cell<usize>,
    timed_out: Cell<bool>,
    /// Set once any read was refused (stopped, deadline or node limit), so a
    /// scan that was cut short is never mistaken for a complete one.
    refused: Cell<bool>,
}

impl SnapshotBudget {
    fn new() -> Self {
        Self {
            deadline: Instant::now() + SNAPSHOT_DEADLINE,
            remaining: Cell::new(AX_NODE_LIMIT),
            timed_out: Cell::new(false),
            refused: Cell::new(false),
        }
    }

    fn consume(&self, control: &AxControl) -> bool {
        let allowed = self.try_consume(control);
        if !allowed {
            self.refused.set(true);
        }
        allowed
    }

    fn try_consume(&self, control: &AxControl) -> bool {
        if control.is_stopped() {
            return false;
        }
        if Instant::now() >= self.deadline {
            self.timed_out.set(true);
            return false;
        }
        let remaining = self.remaining.get();
        if remaining == 0 {
            return false;
        }
        self.remaining.set(remaining - 1);
        true
    }

    fn mark_timeout(&self) {
        self.timed_out.set(true);
    }

    fn timed_out(&self) -> bool {
        self.timed_out.get() || Instant::now() >= self.deadline
    }

    fn remaining_time(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }
}

#[derive(Debug, Default)]
pub struct Watcher;

impl Watcher {
    #[must_use]
    pub fn new() -> Self {
        Self
    }

    #[must_use]
    pub fn supported(&self) -> bool {
        true
    }

    #[must_use]
    pub fn accessibility_permission(&self) -> AccessibilityPermission {
        if ax_trusted() { AccessibilityPermission::Allowed } else { AccessibilityPermission::NotAllowed }
    }

    #[must_use]
    pub fn request_accessibility(&self) -> AccessibilityPermission {
        let options = prompt_options();
        // SAFETY: `options` is a live CFDictionary with the documented
        // kAXTrustedCheckOptionPrompt key and a CFBoolean value; the call only
        // reads it and may show the system prompt asynchronously.
        let trusted = unsafe { AXIsProcessTrustedWithOptions(Some(options.as_ref())) };
        if trusted { AccessibilityPermission::Allowed } else { AccessibilityPermission::NotAllowed }
    }

    pub fn open_accessibility_settings(&self) -> Result<(), ActivityError> {
        let text = NSString::from_str(SETTINGS_URL);
        let Some(url) = NSURL::URLWithString(&text) else {
            return Err(ActivityError::Failed("invalid Settings URL".into()));
        };
        let opened = NSWorkspace::sharedWorkspace().openURL(&url);
        if opened { Ok(()) } else { Err(ActivityError::Failed("could not open System Settings".into())) }
    }

    /// Linux-only setting; macOS reads browser URLs through Accessibility.
    pub fn set_read_browser_sites(&self, _enabled: bool) {}

    pub fn set_read_chromium_history(&self, _enabled: bool) {}
    pub fn set_disabled_browsers(&self, _disabled: &[String]) {}
    pub fn set_a11y_ownership_listener(&self, _listener: Arc<dyn Fn(bool) -> bool + Send + Sync>) {}
    pub fn restore_stale_a11y_ownership(&self, _restore_now: bool) {}

    #[must_use]
    pub fn idle_state(&self) -> IdleState {
        // `kCGAnyInputEventType` is `(CGEventType)~0` in CGEventTypes.h.
        let seconds = CGEventSource::seconds_since_last_event_type(
            CGEventSourceStateID::CombinedSessionState,
            CGEventType(u32::MAX),
        );
        if seconds.is_finite() && seconds >= 0.0 {
            IdleState::Seconds(seconds.floor() as u64)
        } else {
            IdleState::Unavailable
        }
    }

    #[must_use]
    pub fn frontmost_app(&self) -> Option<AppInfo> {
        NSWorkspace::sharedWorkspace().frontmostApplication().map(|app| app_info(&app))
    }

    pub fn start(&self, handler: EventHandler) -> Result<Session, ActivityError> {
        let handler: Arc<dyn Fn(ActivityEvent) + Send + Sync> = Arc::from(handler);
        let control = Arc::new(AxControl::new());
        let workspace = WorkspaceObservers::install(handler.clone(), control.clone());
        let ax_thread = spawn_ax_thread(handler, control.clone())?;
        Ok(Session { control, ax_thread: Some(ax_thread), workspace: Some(workspace) })
    }
}

fn prompt_options() -> CFRetained<CFDictionary<CFString, CFType>> {
    // SAFETY: the two statics are Apple's exported CFString/CFBoolean
    // constants, immutable and valid for the process lifetime.
    let key: &CFString = unsafe { kAXTrustedCheckOptionPrompt };
    let value: &CFType = CFBoolean::new(true).as_ref();
    CFDictionary::from_slices(&[key], &[value])
}

fn ax_trusted() -> bool {
    // SAFETY: AXIsProcessTrusted takes no arguments and only queries the
    // process's Accessibility trust state.
    unsafe { AXIsProcessTrusted() }
}

fn app_info(app: &NSRunningApplication) -> AppInfo {
    let pid = app.processIdentifier();
    let name = app.localizedName().map(|value| value.to_string()).filter(|value| !value.is_empty());
    let id = app.bundleIdentifier().map(|value| value.to_string()).filter(|value| !value.is_empty());
    let app_name = name.or_else(|| id.clone()).unwrap_or_else(|| format!("pid {pid}"));
    let app_id = id.unwrap_or_else(|| app_name.clone());
    AppInfo { app_id, app_name, pid }
}

/// Owns the workspace notification observers and removes every token on drop.
struct WorkspaceObservers {
    center: Retained<NSNotificationCenter>,
    tokens: Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>,
}

// SAFETY: `NSNotificationCenter` and its observer tokens are documented
// thread-safe; the tokens are only ever held and passed back to
// `removeObserver:` on that same centre. Nothing else dereferences them.
unsafe impl Send for WorkspaceObservers {}

impl fmt::Debug for WorkspaceObservers {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WorkspaceObservers").field("tokens", &self.tokens.len()).finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WorkspacePurpose {
    ActivateApplication,
    Pause(PauseReason),
    Resume(PauseReason),
}

/// The workspace notification names and what each one means. Kept as a pure
/// table so a test can assert that activation observes the activation
/// notification rather than sleep.
fn workspace_notification_names() -> [(&'static objc2_foundation::NSNotificationName, WorkspacePurpose); 7] {
    [
        (activate_application_name(), WorkspacePurpose::ActivateApplication),
        (will_sleep_name(), WorkspacePurpose::Pause(PauseReason::Sleep)),
        (screens_sleep_name(), WorkspacePurpose::Pause(PauseReason::ScreensAsleep)),
        (session_resign_name(), WorkspacePurpose::Pause(PauseReason::SessionInactive)),
        (wake_name(), WorkspacePurpose::Resume(PauseReason::Sleep)),
        (screens_wake_name(), WorkspacePurpose::Resume(PauseReason::ScreensAsleep)),
        (session_active_name(), WorkspacePurpose::Resume(PauseReason::SessionInactive)),
    ]
}

fn app_from_notification(notification: &NSNotification) -> Option<Retained<NSRunningApplication>> {
    if let Some(info) = notification.userInfo() {
        // SAFETY: `NSWorkspaceDidActivateApplicationNotification` documents
        // its userInfo as holding the activated `NSRunningApplication` under
        // `NSWorkspaceApplicationKey`; only that key is queried.
        let applications: &NSDictionary<NSString, NSRunningApplication> = unsafe { info.cast_unchecked() };
        if let Some(app) = applications.objectForKey(application_key()) {
            return Some(app);
        }
    }
    NSWorkspace::sharedWorkspace().frontmostApplication()
}

impl WorkspaceObservers {
    fn install(handler: Arc<dyn Fn(ActivityEvent) + Send + Sync>, control: Arc<AxControl>) -> Self {
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        let mut tokens = Vec::new();

        for (name, purpose) in workspace_notification_names() {
            let handler = handler.clone();
            let control = control.clone();
            let block = RcBlock::new(move |notification: NonNull<NSNotification>| {
                guard_ffi_panic(|| {
                    if control.is_stopped() {
                        return;
                    }
                    match purpose {
                        WorkspacePurpose::ActivateApplication => {
                            // SAFETY: the notification is valid for the
                            // duration of the observer block call.
                            let notification = unsafe { notification.as_ref() };
                            let Some(app) = app_from_notification(notification) else {
                                return;
                            };
                            let info = app_info(&app);
                            control.observe_app(info.pid, info.app_id.clone());
                            handler(ActivityEvent::AppChanged(info));
                        }
                        WorkspacePurpose::Pause(reason) => handler(ActivityEvent::Paused(reason)),
                        WorkspacePurpose::Resume(reason) => handler(ActivityEvent::Resumed(reason)),
                    }
                });
            });
            tokens.push(observe(&center, name, block));
        }

        Self { center, tokens }
    }
}

impl Drop for WorkspaceObservers {
    fn drop(&mut self) {
        for token in self.tokens.drain(..) {
            let observer: &AnyObject = AsRef::<AnyObject>::as_ref(&*token);
            // SAFETY: the token was returned by addObserverForName:... on this
            // centre and hasn't been removed yet; NSNotificationCenter is
            // thread-safe and removing the observer is documented to release
            // the copied block.
            unsafe { self.center.removeObserver(observer) };
        }
    }
}

type NotificationBlock = RcBlock<dyn Fn(NonNull<NSNotification>)>;

fn observe(
    center: &NSNotificationCenter,
    name: &'static objc2_foundation::NSNotificationName,
    block: NotificationBlock,
) -> Retained<ProtocolObject<dyn NSObjectProtocol>> {
    // SAFETY: `name` is one of the workspace notification constants, object
    // nil matches every sender, queue nil runs the copied block on the
    // posting thread, and the block only captures Send + Sync state.
    unsafe { center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &block) }
}

// The notification names are exported CFString statics from AppKit.
fn activate_application_name() -> &'static objc2_foundation::NSNotificationName {
    // SAFETY: immutable exported string constant, valid for the process.
    unsafe { NSWorkspaceDidActivateApplicationNotification }
}
fn application_key() -> &'static NSString {
    // SAFETY: immutable exported string constant, valid for the process.
    unsafe { NSWorkspaceApplicationKey }
}
fn will_sleep_name() -> &'static objc2_foundation::NSNotificationName {
    // SAFETY: immutable exported string constant, valid for the process.
    unsafe { NSWorkspaceWillSleepNotification }
}
fn wake_name() -> &'static objc2_foundation::NSNotificationName {
    // SAFETY: immutable exported string constant, valid for the process.
    unsafe { NSWorkspaceDidWakeNotification }
}
fn screens_sleep_name() -> &'static objc2_foundation::NSNotificationName {
    // SAFETY: immutable exported string constant, valid for the process.
    unsafe { NSWorkspaceScreensDidSleepNotification }
}
fn screens_wake_name() -> &'static objc2_foundation::NSNotificationName {
    // SAFETY: immutable exported string constant, valid for the process.
    unsafe { NSWorkspaceScreensDidWakeNotification }
}
fn session_resign_name() -> &'static objc2_foundation::NSNotificationName {
    // SAFETY: immutable exported string constant, valid for the process.
    unsafe { NSWorkspaceSessionDidResignActiveNotification }
}
fn session_active_name() -> &'static objc2_foundation::NSNotificationName {
    // SAFETY: immutable exported string constant, valid for the process.
    unsafe { NSWorkspaceSessionDidBecomeActiveNotification }
}

/// Latest-wanted AX command slot plus a condition variable wake. App switches
/// replace the pending target instead of growing a queue, and the main thread
/// never blocks sending them.
struct AxControl {
    stopped: AtomicBool,
    desired: Mutex<Option<(i32, String)>>,
    wake: Condvar,
}

impl AxControl {
    fn new() -> Self {
        Self { stopped: AtomicBool::new(false), desired: Mutex::new(None), wake: Condvar::new() }
    }

    fn stop(&self) {
        let _guard = self.desired.lock().unwrap_or_else(PoisonError::into_inner);
        self.stopped.store(true, Ordering::SeqCst);
        self.wake.notify_all();
    }

    fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    fn observe_app(&self, pid: i32, app_id: String) {
        let mut guard = self.desired.lock().unwrap_or_else(PoisonError::into_inner);
        *guard = Some((pid, app_id));
        self.wake.notify_all();
    }

    fn take_desired(&self) -> Option<(i32, String)> {
        self.desired.lock().unwrap_or_else(PoisonError::into_inner).take()
    }

    fn wait_timeout(&self, duration: Duration) {
        let deadline = Instant::now() + duration;
        let mut guard = self.desired.lock().unwrap_or_else(PoisonError::into_inner);
        while !self.is_stopped() && guard.is_none() {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let remaining = deadline - now;
            let (next, outcome) =
                self.wake.wait_timeout(guard, remaining).unwrap_or_else(PoisonError::into_inner);
            guard = next;
            if outcome.timed_out() {
                break;
            }
        }
    }
}

pub struct Session {
    control: Arc<AxControl>,
    ax_thread: Option<JoinHandle<()>>,
    workspace: Option<WorkspaceObservers>,
}

impl fmt::Debug for Session {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Session").field("ax_thread", &self.ax_thread.is_some()).finish()
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.control.stop();
        // Remove workspace observers first so no new app events arrive.
        self.workspace.take();
        if let Some(thread) = self.ax_thread.take() {
            // AX calls are bounded by AXUIElementSetMessagingTimeout (0.25 s),
            // and traversals check the stop flag between nodes. Wait briefly
            // for a clean join, then detach the thread rather than ever
            // blocking Drop on a wedged Accessibility call; it exits after the
            // current bounded call.
            let deadline = Instant::now() + Duration::from_millis(120);
            while !thread.is_finished() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(5));
            }
            if thread.is_finished() {
                let _ = thread.join();
            }
        }
    }
}

fn spawn_ax_thread(
    handler: Arc<dyn Fn(ActivityEvent) + Send + Sync>,
    control: Arc<AxControl>,
) -> Result<JoinHandle<()>, ActivityError> {
    let panic_handler = handler.clone();
    thread::Builder::new()
        .name("quay-activity-ax".into())
        .spawn(move || {
            let thread_control = control.clone();
            let result = std::panic::catch_unwind(AssertUnwindSafe(|| {
                ax_thread_main(handler, control);
            }));
            if result.is_err() {
                let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
                    panic_handler(ActivityEvent::WatcherFailed {
                        message: "Accessibility watcher stopped unexpectedly".into(),
                    });
                }));
                thread_control.stop();
            }
        })
        .map_err(|error| ActivityError::Failed(format!("couldn't start title watcher: {error}")))
}

struct AxContext {
    handler: Arc<dyn Fn(ActivityEvent) + Send + Sync>,
    control: Arc<AxControl>,
    app_id: RefCell<String>,
    state: RefCell<AxState>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BrowserReading {
    title: String,
    page: Option<BrowserPage>,
    private: bool,
}

#[derive(Default)]
struct AxState {
    app_element: Option<CFRetained<AXUIElement>>,
    window: Option<CFRetained<AXUIElement>>,
    last_title: Option<String>,
    browser: Option<BrowserKind>,
    last_snapshot: Option<BrowserReading>,
    manual_accessibility: bool,
}

struct AttachedAx {
    observer: CFRetained<AXObserver>,
    source: CFRetained<CFRunLoopSource>,
}

fn ax_thread_main(handler: Arc<dyn Fn(ActivityEvent) + Send + Sync>, control: Arc<AxControl>) {
    let Some(run_loop) = CFRunLoop::current() else {
        return;
    };
    let context = Box::new(AxContext {
        handler,
        control: control.clone(),
        app_id: RefCell::new(String::new()),
        state: RefCell::new(AxState::default()),
    });
    let context_ptr = (&*context as *const AxContext).cast_mut();
    let refcon = context_ptr.cast::<c_void>();

    let mut desired: Option<(i32, String)> = None;
    let mut attached: Option<AttachedAx> = None;
    let mut attached_pid: Option<i32> = None;
    let mut trusted = ax_trusted();
    let mut next_trust_check = Instant::now() + UNTRUSTED_POLL;
    let mut next_attach = Instant::now();
    let mut next_state_poll = Instant::now();
    let mut fallback_backoff = FALLBACK_POLL;

    while !control.is_stopped() {
        if let Some(next) = control.take_desired() {
            desired = Some(next);
            next_attach = Instant::now();
        }
        let now = Instant::now();
        if now >= next_trust_check {
            trusted = ax_trusted();
            next_trust_check = now + UNTRUSTED_POLL;
        }

        if !trusted {
            // No AX work runs while untrusted. Wake on stop or app switches,
            // and otherwise poll trust slowly rather than every 100 ms.
            if attached_pid.is_some() {
                detach_ax(&run_loop, &context, &mut attached);
                attached_pid = None;
            }
            control.wait_timeout(UNTRUSTED_POLL);
            trusted = ax_trusted();
            next_trust_check = Instant::now() + UNTRUSTED_POLL;
            continue;
        }

        if desired.is_none()
            && let Some(app) = NSWorkspace::sharedWorkspace().frontmostApplication()
        {
            let info = app_info(&app);
            desired = Some((info.pid, info.app_id));
        }

        if let Some((pid, app_id)) = desired.as_ref().map(|(pid, id)| (*pid, id.clone()))
            && attached_pid != Some(pid)
            && Instant::now() >= next_attach
        {
            detach_ax(&run_loop, &context, &mut attached);
            attached_pid = None;
            *context.app_id.borrow_mut() = app_id.clone();
            match attach_ax(&run_loop, &context, refcon, pid) {
                Some(new_attached) => {
                    attached = Some(new_attached);
                    attached_pid = Some(pid);
                    next_state_poll = Instant::now() + fallback_backoff;
                    emit_current_state(&context);
                }
                None => {
                    next_attach = Instant::now() + ATTACH_RETRY;
                }
            }
        }

        // Slow fallback only while a browser is frontmost; title, focus and
        // window notifications drive normal updates. Some browsers (notably
        // Safari) do not fire title-change notifications reliably and in-page
        // navigation can change the URL without changing the window title.
        if Instant::now() >= next_state_poll {
            if context.state.try_borrow().is_ok_and(|state| state.browser.is_some()) {
                // One shared snapshot budget covers the focused-window refresh,
                // title and all page/private traversals. A hung browser backs
                // the fallback poll off instead of monopolising this thread.
                let budget = SnapshotBudget::new();
                if let Some(ax) = attached.as_ref() {
                    refresh_window_with_budget(&context, &ax.observer, refcon, &budget);
                }
                emit_current_state_with_budget(&context, &budget);
                if budget.timed_out() {
                    fallback_backoff = fallback_backoff.saturating_mul(2).min(FALLBACK_MAX);
                } else {
                    fallback_backoff = FALLBACK_POLL;
                }
            }
            next_state_poll = Instant::now() + fallback_backoff;
        }

        // Drive AX observer callbacks on this thread's run loop for one slice;
        // regularly returning lets us process stop requests and app switches.
        let _ = CFRunLoop::run_in_mode(default_mode(), RUN_LOOP_SLICE.as_secs_f64(), false);
    }

    detach_ax(&run_loop, &context, &mut attached);
    drop(context);
}

fn default_mode() -> Option<&'static CFRunLoopMode> {
    // SAFETY: immutable exported CoreFoundation constant, valid for the process.
    unsafe { kCFRunLoopDefaultMode }
}

fn set_timeout(element: &AXUIElement) {
    // SAFETY: `element` is a live AXUIElement. Setting the messaging timeout
    // bounds every later AX call; it only changes client-side behaviour.
    let _ = unsafe { element.set_messaging_timeout(AX_TIMEOUT_SECONDS) };
}

fn attach_ax(run_loop: &CFRunLoop, context: &AxContext, refcon: *mut c_void, pid: i32) -> Option<AttachedAx> {
    // SAFETY: pid is a live process identifier; AXUIElementCreateApplication
    // returns a +1 CoreFoundation object (never null per its contract).
    let app_element = unsafe { AXUIElement::new_application(pid) };
    set_timeout(&app_element);
    let app_id = context.app_id.borrow().clone();
    let (browser, is_electron) = browser_for_pid(pid, &app_id);

    let mut raw_observer: *mut AXObserver = ptr::null_mut();
    let out = NonNull::new(&mut raw_observer as *mut *mut AXObserver)?;
    // SAFETY: the callback has the required AXObserverCallback signature and
    // receives our context through refcon; out points to a writable pointer.
    let create_error = unsafe { AXObserver::create(pid, Some(ax_callback), out) };
    if create_error != AXError::Success {
        return None;
    }
    let raw_observer = NonNull::new(raw_observer)?;
    // SAFETY: AXObserverCreate returned success with a +1 reference in
    // raw_observer, so taking ownership releases it exactly once.
    let observer = unsafe { CFRetained::from_raw(raw_observer) };

    let focus_name = CFString::from_static_str("AXFocusedWindowChanged");
    // SAFETY: app_element and observer are valid; focus_name is the documented
    // notification name; refcon lives until after detach removes the observer.
    let focus_error = unsafe { observer.add_notification(&app_element, &focus_name, refcon) };
    if focus_error != AXError::Success && focus_error != AXError::NotificationAlreadyRegistered {
        return None;
    }

    // SAFETY: observer is alive; the returned run loop source is retained for
    // us and stays valid while `observer` lives.
    let source = unsafe { observer.run_loop_source() };
    run_loop.add_source(Some(&source), default_mode());

    // Register title changes on the currently focused window. Failure to
    // register the notification is not fatal: keep the window anyway so its
    // title and browser address/URL are still read by the initial snapshot and
    // the fallback poll (Safari can be slow to expose a focused window).
    let title_name = CFString::from_static_str("AXTitleChanged");
    let window = focused_window(&app_element, &context.control, &SnapshotBudget::new());
    if let Some(focused) = window.as_ref() {
        // SAFETY: observer, focused and title_name are valid; refcon is live.
        let _ = unsafe { observer.add_notification(focused, &title_name, refcon) };
    }

    // Only Electron-framework Chromium browsers need AXManualAccessibility for
    // their Views tree; read it first and only set it when explicitly false.
    let manual_accessibility = browser == Some(BrowserKind::Chromium)
        && is_electron
        && enable_manual_accessibility_if_needed(&app_element);

    {
        let mut state = context.state.borrow_mut();
        state.app_element = Some(app_element);
        state.window = window;
        state.last_title = None;
        state.browser = browser;
        state.last_snapshot = None;
        state.manual_accessibility = manual_accessibility;
    }
    Some(AttachedAx { observer, source })
}

fn detach_ax(run_loop: &CFRunLoop, context: &AxContext, attached: &mut Option<AttachedAx>) {
    let Some(ax) = attached.take() else {
        return;
    };
    let title_name = CFString::from_static_str("AXTitleChanged");
    let focus_name = CFString::from_static_str("AXFocusedWindowChanged");
    {
        let mut state = context.state.borrow_mut();
        if state.manual_accessibility
            && let Some(app) = state.app_element.as_ref()
        {
            set_manual_accessibility(app, false);
            state.manual_accessibility = false;
        }
        if let Some(window) = state.window.take() {
            // SAFETY: window is the element registered for title changes with
            // this observer and refcon; removing an absent notification is
            // harmless.
            let _ = unsafe { ax.observer.remove_notification(&window, &title_name) };
        }
        if let Some(app) = state.app_element.take() {
            // SAFETY: app is the element registered for focus changes with
            // this observer.
            let _ = unsafe { ax.observer.remove_notification(&app, &focus_name) };
        }
        state.last_title = None;
        state.last_snapshot = None;
        state.browser = None;
    }
    // The source belongs to the observer and was added to this run loop.
    run_loop.remove_source(Some(&ax.source), default_mode());
    drop(ax);
}

unsafe extern "C-unwind" fn ax_callback(
    observer: NonNull<AXObserver>,
    _element: NonNull<AXUIElement>,
    notification: NonNull<CFString>,
    refcon: *mut c_void,
) {
    if refcon.is_null() {
        return;
    }
    // A panic must never unwind across the AXObserver C callback boundary.
    guard_ffi_panic(|| {
        ax_callback_body(observer, notification, refcon);
    });
}

/// Runs an FFI callback body, swallowing any panic so unwinding never crosses
/// the Objective-C block or AXObserver boundary.
fn guard_ffi_panic(body: impl FnOnce()) {
    let _ = std::panic::catch_unwind(AssertUnwindSafe(body));
}

fn ax_callback_body(observer: NonNull<AXObserver>, notification: NonNull<CFString>, refcon: *mut c_void) {
    // SAFETY: refcon is the Box<AxContext> pointer passed to
    // AXObserverAddNotification; the Box stays alive on the AX thread until
    // detach has removed the observer and its run loop source.
    let context = unsafe { &*refcon.cast::<AxContext>() };
    if context.control.is_stopped() {
        return;
    }
    // SAFETY: notification is a valid CFString for the callback duration.
    let name = unsafe { notification.as_ref() }.to_string();
    if name == "AXFocusedWindowChanged" {
        // SAFETY: the observer argument is a valid AXObserverRef for the
        // duration of the callback.
        let observer_ref = unsafe { observer.as_ref() };
        let (app, old_window) = {
            let state = match context.state.try_borrow() {
                Ok(state) => state,
                Err(_) => return,
            };
            (state.app_element.clone(), state.window.clone())
        };
        if let Some(app) = app {
            let budget = SnapshotBudget::new();
            let new_window = focused_window(&app, &context.control, &budget);
            update_title_notification(observer_ref, old_window.as_ref(), new_window.as_ref(), refcon);
            if let Ok(mut state) = context.state.try_borrow_mut() {
                state.window = new_window;
            }
        }
        emit_current_state(context);
    } else if name == "AXTitleChanged" {
        emit_current_state(context);
    }
}

fn is_transient_ax_error(error: AXError) -> bool {
    error == AXError::CannotComplete || error == AXError::Failure
}

fn copy_attribute_result(element: &AXUIElement, attribute: &CFString) -> Result<CFRetained<CFType>, AXError> {
    set_timeout(element);
    let mut raw: *const CFType = ptr::null();
    let out = NonNull::new(&mut raw as *mut *const CFType).ok_or(AXError::Failure)?;
    // SAFETY: element and attribute are valid; out points to writable,
    // aligned storage for the returned CFTypeRef.
    let error = unsafe { element.copy_attribute_value(attribute, out) };
    if error != AXError::Success {
        return Err(error);
    }
    let ptr = NonNull::new(raw.cast_mut()).ok_or(AXError::Failure)?;
    // SAFETY: a successful AXUIElementCopyAttributeValue follows the Create
    // rule and returns a non-null +1 retained CFTypeRef, now owned here.
    Ok(unsafe { CFRetained::from_raw(ptr) })
}

fn copy_attribute(element: &AXUIElement, attribute: &CFString) -> Option<CFRetained<CFType>> {
    copy_attribute_result(element, attribute).ok()
}

fn copy_attribute_retry(
    element: &AXUIElement,
    attribute: &CFString,
    attempts: usize,
    control: &AxControl,
    budget: &SnapshotBudget,
) -> Option<CFRetained<CFType>> {
    for attempt in 0..attempts {
        if !budget.consume(control) {
            return None;
        }
        match copy_attribute_result(element, attribute) {
            Ok(value) => return Some(value),
            Err(error) => {
                if error == AXError::CannotComplete {
                    budget.mark_timeout();
                }
                if !is_transient_ax_error(error) {
                    return None;
                }
            }
        }
        if attempt + 1 < attempts {
            if control.is_stopped() {
                return None;
            }
            let remaining = budget.remaining_time();
            if remaining.is_zero() {
                budget.mark_timeout();
                return None;
            }
            thread::sleep(Duration::from_millis(10).min(remaining));
        }
    }
    None
}

fn copy_bool_attribute(
    element: &AXUIElement,
    name: &'static str,
    control: &AxControl,
    budget: &SnapshotBudget,
) -> Option<bool> {
    let attribute = CFString::from_static_str(name);
    copy_attribute_retry(element, &attribute, 2, control, budget)
        .and_then(|value| value.downcast::<CFBoolean>().ok())
        .map(|value| value.as_bool())
}

fn same_window(a: &CFRetained<AXUIElement>, b: &CFRetained<AXUIElement>) -> bool {
    CFRetained::as_ptr(a) == CFRetained::as_ptr(b)
}

fn update_title_notification(
    observer: &AXObserver,
    old: Option<&CFRetained<AXUIElement>>,
    new: Option<&CFRetained<AXUIElement>>,
    refcon: *mut c_void,
) {
    if let (Some(old), Some(new)) = (old, new)
        && same_window(old, new)
    {
        return;
    }
    let title_name = CFString::from_static_str("AXTitleChanged");
    if let Some(old) = old {
        // SAFETY: old was registered for title changes with this observer and
        // is still a valid AXUIElementRef; removing an absent notification is
        // harmless.
        let _ = unsafe { observer.remove_notification(old, &title_name) };
    }
    if let Some(new) = new {
        // SAFETY: new is a valid AXUIElementRef and refcon is the same live
        // context pointer passed when the observer was created.
        let _ = unsafe { observer.add_notification(new, &title_name, refcon) };
    }
}

/// Chooses the window to read: only a verified focused/main window, never a
/// guessed first window. `listed` tuples are `(window, AXFocused, AXMain)`.
fn choose_window<T: Clone>(
    focused: impl FnOnce() -> Option<T>,
    main: impl FnOnce() -> Option<T>,
    listed: impl FnOnce() -> Vec<(T, bool, bool)>,
) -> Option<T> {
    if let Some(window) = focused() {
        return Some(window);
    }
    if let Some(window) = main() {
        return Some(window);
    }
    let listed = listed();
    if let Some((window, _, _)) = listed.iter().find(|(_, focused, _)| *focused) {
        return Some(window.clone());
    }
    listed.into_iter().find(|(_, _, main)| *main).map(|(window, _, _)| window)
}

fn focused_window(
    app: &AXUIElement,
    control: &AxControl,
    budget: &SnapshotBudget,
) -> Option<CFRetained<AXUIElement>> {
    choose_window(
        || {
            let attribute = CFString::from_static_str("AXFocusedWindow");
            copy_attribute_retry(app, &attribute, 3, control, budget)
                .and_then(|value| value.downcast::<AXUIElement>().ok())
        },
        || {
            let attribute = CFString::from_static_str("AXMainWindow");
            copy_attribute_retry(app, &attribute, 3, control, budget)
                .and_then(|value| value.downcast::<AXUIElement>().ok())
        },
        || {
            let attribute = CFString::from_static_str("AXWindows");
            let Some(windows) = copy_attribute_retry(app, &attribute, 2, control, budget) else {
                return Vec::new();
            };
            children_from_value(Some(&windows))
                .into_iter()
                .map(|window| {
                    let focused = copy_bool_attribute(&window, "AXFocused", control, budget).unwrap_or(false);
                    let main = copy_bool_attribute(&window, "AXMain", control, budget).unwrap_or(false);
                    (window, focused, main)
                })
                .collect()
        },
    )
}

fn window_title(window: &AXUIElement, control: &AxControl, budget: &SnapshotBudget) -> String {
    let attribute = CFString::from_static_str("AXTitle");
    copy_attribute_retry(window, &attribute, 3, control, budget)
        .and_then(|value| value.downcast::<CFString>().ok())
        .map(|title| title.to_string())
        .unwrap_or_default()
}

/// Batches several attribute reads with AXUIElementCopyMultipleAttributeValues.
/// Missing or unsupported attributes come back as `None` in their slot.
fn copy_multiple_result(
    element: &AXUIElement,
    names: &[&'static str],
) -> Result<Vec<Option<CFRetained<CFType>>>, AXError> {
    let mut out = vec![None; names.len()];
    set_timeout(element);
    let strings: Vec<CFRetained<CFString>> =
        names.iter().map(|name| CFString::from_static_str(name)).collect();
    let refs: Vec<&CFString> = strings.iter().map(AsRef::as_ref).collect();
    let attrs: CFRetained<CFArray<CFString>> = CFArray::from_objects(&refs);
    let inner: &CFArray<CFString> = &attrs;
    let attrs_ref: &CFArray = inner.as_ref();
    let mut raw: *const CFArray = ptr::null();
    let slot = NonNull::new(&mut raw as *mut *const CFArray).ok_or(AXError::Failure)?;
    // SAFETY: attrs_ref is a live CFArray of CFString attribute names, slot
    // points to writable storage, and options 0 returns values per attribute.
    let error =
        unsafe { element.copy_multiple_attribute_values(attrs_ref, AXCopyMultipleAttributeOptions(0), slot) };
    if error != AXError::Success {
        return Err(error);
    }
    let ptr = NonNull::new(raw.cast_mut()).ok_or(AXError::Failure)?;
    // SAFETY: a successful CopyMultiple call returns a +1 CFArray (Create rule)
    // whose elements are CFType values in attribute order.
    let values: CFRetained<CFArray> = unsafe { CFRetained::from_raw(ptr) };
    let opaque: &CFArray = &values;
    // SAFETY: every element of the returned array is a CFType (or CFNull,
    // which is also a CFType and fails later downcasts safely).
    let typed: &CFArray<CFType> = unsafe { &*std::ptr::from_ref(opaque).cast::<CFArray<CFType>>() };
    for (index, value) in typed.iter().enumerate() {
        if index >= out.len() {
            break;
        }
        out[index] = Some(value);
    }
    Ok(out)
}

fn url_text_from_cf(value: &CFType) -> Option<String> {
    if let Some(text) = value.downcast_ref::<CFString>() {
        let text = text.to_string();
        return (!text.is_empty()).then_some(text);
    }
    if let Some(url) = value.downcast_ref::<CFURL>() {
        // NSURL is toll-free bridged with CFURL; convert through the
        // documented `absoluteString` accessor.
        let ns_url: &NSURL = url.as_ref();
        return ns_url.absoluteString().map(|text| text.to_string()).filter(|text| !text.is_empty());
    }
    None
}

fn attr_text_from_cf(value: &CFType) -> Option<String> {
    if let Some(text) = url_text_from_cf(value) {
        return Some(text);
    }
    value.downcast_ref::<CFBoolean>().map(|flag| if flag.as_bool() { "true" } else { "false" }.to_owned())
}

fn children_from_value(value: Option<&CFRetained<CFType>>) -> Vec<CFRetained<AXUIElement>> {
    let Some(value) = value else {
        return Vec::new();
    };
    let Some(array) = value.downcast_ref::<CFArray>() else {
        return Vec::new();
    };
    let opaque: &CFArray = array;
    // SAFETY: AXChildren is documented to return a CFArray of AXUIElementRef
    // values. CFArray<T> has the same layout for every element type and this
    // array is immutable while borrowed.
    let typed: &CFArray<CFType> = unsafe { &*std::ptr::from_ref(opaque).cast::<CFArray<CFType>>() };
    typed.iter().filter_map(|item| item.downcast::<AXUIElement>().ok()).take(AX_NODE_LIMIT).collect()
}

fn refresh_window_with_budget(
    context: &AxContext,
    observer: &AXObserver,
    refcon: *mut c_void,
    budget: &SnapshotBudget,
) {
    let (app, old) = {
        let state = match context.state.try_borrow() {
            Ok(state) => state,
            Err(_) => return,
        };
        (state.app_element.clone(), state.window.clone())
    };
    let Some(app) = app else {
        return;
    };
    let Some(fresh) = focused_window(&app, &context.control, budget) else {
        return;
    };
    if old.as_ref().is_some_and(|old| same_window(old, &fresh)) {
        return;
    }
    update_title_notification(observer, old.as_ref(), Some(&fresh), refcon);
    if let Ok(mut state) = context.state.try_borrow_mut() {
        state.window = Some(fresh);
    }
}

fn emit_current_state(context: &AxContext) {
    emit_current_state_with_budget(context, &SnapshotBudget::new());
}

fn emit_current_state_with_budget(context: &AxContext, budget: &SnapshotBudget) {
    let (app_id, browser, window, previous_title, previous_snapshot) = {
        let state = match context.state.try_borrow() {
            Ok(state) => state,
            Err(_) => return,
        };
        (
            context.app_id.borrow().clone(),
            state.browser,
            state.window.clone(),
            state.last_title.clone(),
            state.last_snapshot.clone(),
        )
    };
    if let Some(kind) = browser {
        let Some(window) = window.as_ref() else {
            // No verified focused/main window: never emit an empty snapshot
            // that would blank a title or page.
            return;
        };
        let title = window_title(window, &context.control, budget);
        let reading = read_browser_with_budget(Some(window), kind, &title, &context.control, budget);
        if previous_snapshot.as_ref() != Some(&reading) {
            if let Ok(mut state) = context.state.try_borrow_mut() {
                state.last_snapshot = Some(reading.clone());
            }
            if !context.control.is_stopped() {
                (context.handler)(ActivityEvent::BrowserSnapshot {
                    app_id,
                    title: reading.title,
                    page: reading.page,
                    private: reading.private,
                    late_since_ms: None,
                });
            }
        }
        return;
    }
    let title =
        window.as_ref().map(|window| window_title(window, &context.control, budget)).unwrap_or_default();
    if previous_title.as_deref() != Some(title.as_str()) {
        if let Ok(mut state) = context.state.try_borrow_mut() {
            state.last_title = Some(title.clone());
        }
        if !context.control.is_stopped() {
            (context.handler)(ActivityEvent::TitleChanged { app_id, title });
        }
    }
}

fn running_bundle_path(pid: i32) -> Option<std::path::PathBuf> {
    let app = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)?;
    let bundle = app.bundleURL()?;
    let path = bundle.path()?;
    Some(std::path::PathBuf::from(path.to_string()))
}

fn browser_for_pid(pid: i32, app_id: &str) -> (Option<BrowserKind>, bool) {
    static CACHE: OnceLock<BrowserKindCache> = OnceLock::new();
    let bundle_path = running_bundle_path(pid);
    let cache = CACHE.get_or_init(BrowserKindCache::new);
    cache.resolve_with_electron(app_id, bundle_path.as_deref())
}

fn should_enable_manual_accessibility(current: Option<bool>) -> bool {
    current == Some(false)
}

fn enable_manual_accessibility_if_needed(app: &AXUIElement) -> bool {
    let attribute = CFString::from_static_str("AXManualAccessibility");
    let current = copy_attribute(app, &attribute)
        .and_then(|value| value.downcast::<CFBoolean>().ok())
        .map(|flag| flag.as_bool());
    if !should_enable_manual_accessibility(current) {
        return false;
    }
    set_manual_accessibility(app, true);
    true
}

fn set_manual_accessibility(app: &AXUIElement, enabled: bool) {
    let attribute = CFString::from_static_str("AXManualAccessibility");
    let value: &CFType = CFBoolean::new(enabled).as_ref();
    // SAFETY: app is a live AXUIElement, attribute is the documented Electron
    // Accessibility attribute name, and value is a CFBoolean.
    let _ = unsafe { app.set_attribute_value(&attribute, value) };
}

struct ToolbarScan {
    private: bool,
    omnibox: Option<String>,
}

/// Read-only abstraction over an AX node tree so the same budgeted traversal
/// and privacy/URL decisions run against live AX elements and probe-derived
/// test fixtures.
trait AxSource {
    type Node: Clone;
    fn visit(&self) -> bool;
    /// True once any `visit` was refused, so a traversal may be incomplete.
    fn cut_short(&self) -> bool {
        false
    }
    fn read(&self, node: &Self::Node, names: &[&'static str]) -> AxRead<Self::Node>;
}

struct AxRead<N> {
    attrs: Vec<Option<String>>,
    children: Vec<N>,
}

struct LiveAx<'a> {
    control: &'a AxControl,
    budget: &'a SnapshotBudget,
}

impl AxSource for LiveAx<'_> {
    type Node = CFRetained<AXUIElement>;

    fn visit(&self) -> bool {
        self.budget.consume(self.control)
    }

    fn cut_short(&self) -> bool {
        self.budget.refused.get()
    }

    fn read(&self, node: &Self::Node, names: &[&'static str]) -> AxRead<Self::Node> {
        let mut all = Vec::with_capacity(names.len() + 1);
        all.extend_from_slice(names);
        all.push("AXChildren");
        let values = match copy_multiple_result(node, &all) {
            Ok(values) => values,
            Err(error) => {
                if error == AXError::CannotComplete {
                    self.budget.mark_timeout();
                }
                return AxRead { attrs: vec![None; names.len()], children: Vec::new() };
            }
        };
        let attrs = values
            .iter()
            .take(names.len())
            .map(|value| value.as_ref().and_then(|value| attr_text_from_cf(value.as_ref())))
            .collect();
        let children = children_from_value(values.get(names.len()).and_then(Option::as_ref));
        AxRead { attrs, children }
    }
}

fn attr(attrs: &[Option<String>], index: usize) -> Option<&str> {
    attrs.get(index).and_then(Option::as_deref)
}

fn read_browser_with_budget(
    window: Option<&CFRetained<AXUIElement>>,
    kind: BrowserKind,
    title: &str,
    control: &AxControl,
    budget: &SnapshotBudget,
) -> BrowserReading {
    let source = LiveAx { control, budget };
    read_browser_from(&source, window, kind, title)
}

fn read_browser_from<S: AxSource>(
    source: &S,
    window: Option<&S::Node>,
    kind: BrowserKind,
    title: &str,
) -> BrowserReading {
    let Some(window) = window else {
        return BrowserReading { title: title.to_owned(), page: None, private: false };
    };
    let scan = scan_toolbar(source, window, kind);
    // Chromium's and Safari's toolbar private signals need the whole main
    // toolbar. If the snapshot budget cut the scan short, privacy is unknown:
    // fail closed and record only the browser name, as for a private window.
    if source.cut_short() && !scan.private && matches!(kind, BrowserKind::Chromium | BrowserKind::Safari) {
        return BrowserReading { title: String::new(), page: None, private: true };
    }
    let window_url = top_group_url(source, window);
    let web_url = if window_url.as_deref().and_then(browser_page_from_url).is_none() {
        web_area_url(source, window)
    } else {
        None
    };
    resolve_browser_reading(kind, title, &scan, window_url.as_deref(), web_url.as_deref())
}

fn resolve_browser_reading(
    kind: BrowserKind,
    title: &str,
    scan: &ToolbarScan,
    window_url: Option<&str>,
    web_url: Option<&str>,
) -> BrowserReading {
    let private = match kind {
        BrowserKind::Chromium | BrowserKind::Safari => scan.private || title_marks_private(title),
        BrowserKind::Firefox => title_has_private_suffix(title),
        // Other WebKit-based browsers and Ladybird have no documented
        // Accessible private-window signal; never infer it from page text.
        BrowserKind::WebKit | BrowserKind::Ladybird => false,
    };
    if private {
        return BrowserReading { title: String::new(), page: None, private: true };
    }
    let page = window_url
        .and_then(browser_page_from_url)
        .or_else(|| web_url.and_then(browser_page_from_url))
        .or_else(|| scan.omnibox.as_deref().and_then(browser_page_from_omnibox));
    BrowserReading { title: title.to_owned(), page, private: false }
}

fn scan_toolbar<S: AxSource>(source: &S, window: &S::Node, kind: BrowserKind) -> ToolbarScan {
    let Some(toolbar) = find_main_toolbar(source, window) else {
        return ToolbarScan { private: false, omnibox: None };
    };
    scan_main_toolbar(source, toolbar, kind)
}

/// Finds the main AXToolbar without descending into web content. Bookmark
/// toolbars are siblings in Chromium's real tree and are not entered.
fn find_main_toolbar<S: AxSource>(source: &S, window: &S::Node) -> Option<S::Node> {
    const TOOLBAR_ATTRS: [&str; 1] = ["AXRole"];
    let mut stack = vec![(window.clone(), 0_usize)];
    while let Some((element, depth)) = stack.pop() {
        if !source.visit() || stack.len() > AX_NODE_LIMIT {
            return None;
        }
        let read = source.read(&element, &TOOLBAR_ATTRS);
        match attr(&read.attrs, 0) {
            Some("AXWebArea") => continue,
            Some("AXToolbar") => return Some(element),
            _ => {}
        }
        if depth < AX_DEPTH_LIMIT {
            for child in read.children.into_iter().rev() {
                stack.push((child, depth + 1));
            }
        }
    }
    None
}

fn is_chromium_omnibox_description(text: &str) -> bool {
    matches!(
        normalize_private_text(text).as_str(),
        "address and search bar" | "search or type url" | "search or enter web address"
    )
}

/// Scans the main toolbar only. Chromium's private signal is restricted to
/// the profile/avatar AXButton directly under the main toolbar (the "You"
/// button in the Helium probe; it becomes Incognito in private windows). The
/// address field is accepted only with its identity: Safari's invariant
/// `WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD` identifier, or Chromium's omnibox
/// description/structure under AXApplicationGroup, and never while focused.
fn scan_main_toolbar<S: AxSource>(source: &S, toolbar: S::Node, kind: BrowserKind) -> ToolbarScan {
    const TOOLBAR_ATTRS: [&str; 7] =
        ["AXRole", "AXTitle", "AXDescription", "AXValue", "AXIdentifier", "AXSubrole", "AXFocused"];
    let mut scan = ToolbarScan { private: false, omnibox: None };
    let mut stack = vec![(toolbar, 0_usize, false)];
    while let Some((element, depth, in_application_group)) = stack.pop() {
        if !source.visit() || stack.len() > AX_NODE_LIMIT {
            break;
        }
        let read = source.read(&element, &TOOLBAR_ATTRS);
        let role = attr(&read.attrs, 0);
        // Never descend into web content or a nested toolbar (bookmarks).
        if role == Some("AXWebArea") || (depth > 0 && role == Some("AXToolbar")) {
            continue;
        }
        if kind == BrowserKind::Chromium
            && depth == 1
            && role == Some("AXButton")
            && (attr(&read.attrs, 1).is_some_and(chromium_private_label)
                || attr(&read.attrs, 2).is_some_and(chromium_private_label))
        {
            scan.private = true;
        }
        let identifier = attr(&read.attrs, 4);
        let description = attr(&read.attrs, 2);
        let title = attr(&read.attrs, 1);
        let is_address_field = role == Some("AXTextField")
            && match kind {
                BrowserKind::Safari | BrowserKind::WebKit => {
                    identifier == Some("WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD")
                }
                BrowserKind::Chromium | BrowserKind::Ladybird => {
                    in_application_group
                        || title.is_some_and(is_chromium_omnibox_description)
                        || description.is_some_and(is_chromium_omnibox_description)
                }
                BrowserKind::Firefox => false,
            };
        if is_address_field {
            if matches!(kind, BrowserKind::Safari | BrowserKind::WebKit)
                && description.is_some_and(text_contains_private_marker)
            {
                scan.private = true;
            }
            let focused = attr(&read.attrs, 6) == Some("true");
            if !focused
                && scan.omnibox.is_none()
                && let Some(text) = attr(&read.attrs, 3).map(str::trim).filter(|text| !text.is_empty())
            {
                scan.omnibox = Some(text.to_owned());
            }
        }
        if depth < AX_DEPTH_LIMIT {
            let child_in_application_group = in_application_group
                || (role == Some("AXGroup") && attr(&read.attrs, 5) == Some("AXApplicationGroup"));
            for child in read.children.into_iter().rev() {
                stack.push((child, depth + 1, child_in_application_group));
            }
        }
    }
    scan
}

/// Reads AXURL from the window's top group (for example Chromium exposes the
/// full page URL on the AXGroup directly below the window). Bounded to the
/// top two levels and never descends into toolbars or web content.
fn top_group_url<S: AxSource>(source: &S, window: &S::Node) -> Option<String> {
    const TOP_ATTRS: [&str; 2] = ["AXRole", "AXURL"];
    let mut stack = vec![(window.clone(), 0_usize)];
    while let Some((element, depth)) = stack.pop() {
        if !source.visit() || stack.len() > AX_NODE_LIMIT {
            break;
        }
        let read = source.read(&element, &TOP_ATTRS);
        if let Some(url) = attr(&read.attrs, 1).map(str::trim).filter(|url| !url.is_empty()) {
            return Some(url.to_owned());
        }
        let role = attr(&read.attrs, 0);
        if role == Some("AXToolbar") || role == Some("AXWebArea") {
            continue;
        }
        if depth < 2 {
            for child in read.children.into_iter().rev() {
                stack.push((child, depth + 1));
            }
        }
    }
    None
}

/// Reads AXURL from a web area (Safari/Firefox/WebKit when exposed), accepting
/// either a CFURL or CFString value through the shared source adapter. Bounded
/// traversal that checks the shared snapshot budget per node.
fn web_area_url<S: AxSource>(source: &S, window: &S::Node) -> Option<String> {
    const WEB_ATTRS: [&str; 2] = ["AXRole", "AXURL"];
    let mut stack = vec![(window.clone(), 0_usize)];
    while let Some((element, depth)) = stack.pop() {
        if !source.visit() || stack.len() > AX_NODE_LIMIT {
            break;
        }
        let read = source.read(&element, &WEB_ATTRS);
        if attr(&read.attrs, 0) == Some("AXWebArea") {
            if let Some(url) = attr(&read.attrs, 1).map(str::trim).filter(|url| !url.is_empty()) {
                return Some(url.to_owned());
            }
            continue;
        }
        if attr(&read.attrs, 0) == Some("AXToolbar") || depth >= AX_DEPTH_LIMIT {
            continue;
        }
        for child in read.children.into_iter().rev() {
            stack.push((child, depth + 1));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::sync::mpsc;

    #[test]
    fn workspace_notifications_are_registered_for_the_right_purposes() {
        let table = workspace_notification_names();
        let activation: Vec<_> = table
            .iter()
            .filter(|(_, purpose)| *purpose == WorkspacePurpose::ActivateApplication)
            .map(|(name, _)| *name)
            .collect();
        assert_eq!(activation.len(), 1);
        assert!(ptr::eq(activation[0], activate_application_name()));
        assert!(!ptr::eq(activation[0], will_sleep_name()));

        let find_pause = |reason: PauseReason| {
            table
                .iter()
                .find(|(_, purpose)| *purpose == WorkspacePurpose::Pause(reason))
                .map(|(name, _)| *name)
                .expect("pause entry")
        };
        let find_resume = |reason: PauseReason| {
            table
                .iter()
                .find(|(_, purpose)| *purpose == WorkspacePurpose::Resume(reason))
                .map(|(name, _)| *name)
                .expect("resume entry")
        };
        assert!(ptr::eq(find_pause(PauseReason::Sleep), will_sleep_name()));
        assert!(ptr::eq(find_pause(PauseReason::ScreensAsleep), screens_sleep_name()));
        assert!(ptr::eq(find_pause(PauseReason::SessionInactive), session_resign_name()));
        assert!(ptr::eq(find_resume(PauseReason::Sleep), wake_name()));
        assert!(ptr::eq(find_resume(PauseReason::ScreensAsleep), screens_wake_name()));
        assert!(ptr::eq(find_resume(PauseReason::SessionInactive), session_active_name()));

        let mut names: Vec<String> = table.iter().map(|(name, _)| name.to_string()).collect();
        let total = names.len();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), total, "each notification is observed once");
    }

    #[test]
    fn activation_notification_reads_the_app_from_user_info() {
        let app = NSRunningApplication::currentApplication();
        let expected = app_info(&app);
        let dictionary =
            NSDictionary::<NSString, NSRunningApplication>::from_slices(&[application_key()], &[&app]);
        // SAFETY: the dictionary has string keys and object values, the same
        // unchecked representation as NSDictionary<AnyObject, AnyObject>.
        let any_dictionary: &NSDictionary = unsafe { dictionary.cast_unchecked() };
        // SAFETY: constructs a notification object with valid arguments; it is
        // never posted to a notification centre.
        let notification = unsafe {
            NSNotification::notificationWithName_object_userInfo(
                activate_application_name(),
                None,
                Some(any_dictionary),
            )
        };
        let resolved = app_from_notification(&notification).expect("userInfo app");
        let resolved = app_info(&resolved);
        assert_eq!(resolved.pid, expected.pid);
        assert_eq!(resolved.app_id, expected.app_id);
    }

    #[test]
    fn ffi_guard_swallows_panics() {
        guard_ffi_panic(|| panic!("boom"));
    }

    #[test]
    fn ax_commands_coalesce_to_the_latest_app_and_stop_wakes_the_thread() {
        let control = Arc::new(AxControl::new());
        control.observe_app(1, "one.app".into());
        control.observe_app(2, "two.app".into());
        assert_eq!(control.take_desired(), Some((2, "two.app".into())));
        assert_eq!(control.take_desired(), None);

        let waiter = control.clone();
        let handle = thread::spawn(move || {
            waiter.wait_timeout(Duration::from_secs(10));
        });
        thread::sleep(Duration::from_millis(20));
        let started = Instant::now();
        control.stop();
        handle.join().expect("waiter thread");
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(control.is_stopped());
    }

    #[test]
    fn reads_idle_seconds_and_frontmost_app_without_permission() {
        let watcher = Watcher::new();
        let idle = watcher.idle_state();
        assert!(
            matches!(idle, IdleState::Seconds(_)),
            "CGEventSourceSecondsSinceLastEventType should be readable"
        );
        // Frontmost app may be None on a headless runner; reading it must not
        // require or request Accessibility permission.
        let front = watcher.frontmost_app();
        if let Some(info) = front {
            assert!(!info.app_name.is_empty());
            assert!(!info.app_id.is_empty());
            assert!(info.pid > 0);
        }
        let permission = watcher.accessibility_permission();
        assert!(matches!(permission, AccessibilityPermission::Allowed | AccessibilityPermission::NotAllowed));
        eprintln!(
            "activity probe: idle={idle:?} front={:?} permission={permission:?}",
            watcher.frontmost_app()
        );
    }

    #[test]
    fn watcher_starts_and_stops_cleanly() {
        let watcher = Watcher::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let session = watcher
            .start(Box::new(move |_| {
                seen.fetch_add(1, Ordering::Relaxed);
            }))
            .expect("watcher should start without Accessibility permission");
        thread::sleep(Duration::from_millis(60));
        drop(session);
        // Dropping returns only after the AX thread has joined.
        assert!(calls.load(Ordering::Relaxed) < 1000);
    }

    #[test]
    #[ignore = "needs an interactive macOS session with a focused window; covered by the live PID probe"]
    fn reports_the_frontmost_window_title_when_accessibility_is_allowed() {
        let watcher = Watcher::new();
        if watcher.accessibility_permission() != AccessibilityPermission::Allowed {
            eprintln!("accessibility not allowed for this process; title observation skipped");
            return;
        }
        let (tx, rx) = mpsc::channel();
        let session = watcher
            .start(Box::new(move |event| {
                if let ActivityEvent::TitleChanged { app_id, title } = event {
                    let _ = tx.send((app_id, title));
                }
            }))
            .expect("watcher should start");
        let observed = rx.recv_timeout(Duration::from_millis(1500));
        drop(session);
        let (app_id, title) = observed.expect("AX observer should report a window title");
        assert!(!app_id.is_empty());
        eprintln!("observed AX title for {app_id}: {title:?}");
    }
    #[test]
    fn url_attribute_accepts_cfstring_as_well_as_cfurl() {
        let text = CFString::from_str("https://example.com/a");
        let cf: &CFType = text.as_ref();
        assert_eq!(url_text_from_cf(cf).as_deref(), Some("https://example.com/a"));
        let empty = CFString::from_str("");
        let cf_empty: &CFType = empty.as_ref();
        assert_eq!(url_text_from_cf(cf_empty), None);
        let url = CFURL::from_string(None, &CFString::from_str("https://example.com/b?x=1"), None)
            .expect("valid CFURL");
        let cf_url: &CFType = url.as_ref();
        assert_eq!(url_text_from_cf(cf_url).as_deref(), Some("https://example.com/b?x=1"));
    }

    #[test]
    fn only_transient_ax_errors_are_retried() {
        assert!(is_transient_ax_error(AXError::CannotComplete));
        assert!(is_transient_ax_error(AXError::Failure));
        for error in [
            AXError::AttributeUnsupported,
            AXError::NoValue,
            AXError::InvalidUIElement,
            AXError::APIDisabled,
            AXError::IllegalArgument,
        ] {
            assert!(!is_transient_ax_error(error));
        }
    }

    #[test]
    fn snapshot_budget_has_one_shared_node_limit() {
        let control = AxControl::new();
        let budget = SnapshotBudget::new();
        for _ in 0..AX_NODE_LIMIT {
            assert!(budget.consume(&control));
        }
        assert!(!budget.consume(&control));
    }

    #[test]
    fn window_selection_prefers_focused_then_main_then_marked_listed_window() {
        let focused = choose_window(
            || Some(1_u8),
            || -> Option<u8> { panic!("main must not be read after focused") },
            || -> Vec<(u8, bool, bool)> { panic!("AXWindows must not be read after focused") },
        );
        assert_eq!(focused, Some(1));
        let main = choose_window(
            || None::<u8>,
            || Some(2_u8),
            || -> Vec<(u8, bool, bool)> { panic!("AXWindows must not be read after main") },
        );
        assert_eq!(main, Some(2));
        let listed = choose_window(
            || None::<&str>,
            || None::<&str>,
            || vec![("normal A", false, false), ("incognito B", true, false), ("main C", false, true)],
        );
        assert_eq!(listed, Some("incognito B"));
        let main_listed = choose_window(
            || None::<&str>,
            || None::<&str>,
            || vec![("normal A", false, false), ("main C", false, true)],
        );
        assert_eq!(main_listed, Some("main C"));
        let none = choose_window(
            || None::<&str>,
            || None::<&str>,
            || vec![("normal A", false, false), ("normal B", false, false)],
        );
        assert_eq!(none, None);
    }

    #[test]
    fn manual_accessibility_is_only_set_when_read_as_false() {
        assert!(should_enable_manual_accessibility(Some(false)));
        assert!(!should_enable_manual_accessibility(Some(true)));
        assert!(!should_enable_manual_accessibility(None));
    }

    #[derive(Clone, Debug, Default)]
    struct TestNode {
        role: Option<String>,
        subrole: Option<String>,
        title: Option<String>,
        description: Option<String>,
        value: Option<String>,
        identifier: Option<String>,
        help: Option<String>,
        url: Option<String>,
        focused: Option<bool>,
        children: Vec<TestNode>,
    }

    fn ax_node(role: &str) -> TestNode {
        TestNode { role: Some(role.to_owned()), ..TestNode::default() }
    }

    impl TestNode {
        fn subrole(mut self, text: &str) -> Self {
            self.subrole = Some(text.to_owned());
            self
        }
        fn title(mut self, text: &str) -> Self {
            self.title = Some(text.to_owned());
            self
        }
        fn description(mut self, text: &str) -> Self {
            self.description = Some(text.to_owned());
            self
        }
        fn identifier(mut self, text: &str) -> Self {
            self.identifier = Some(text.to_owned());
            self
        }
        fn value(mut self, text: &str) -> Self {
            self.value = Some(text.to_owned());
            self
        }
        fn url(mut self, text: &str) -> Self {
            self.url = Some(text.to_owned());
            self
        }
        fn focused(mut self, value: bool) -> Self {
            self.focused = Some(value);
            self
        }
        fn child(mut self, child: TestNode) -> Self {
            self.children.push(child);
            self
        }
    }

    struct TestSource;

    /// Allows `limit` visits, then refuses, like an exhausted snapshot budget.
    struct LimitedSource {
        left: std::cell::Cell<usize>,
        refused: std::cell::Cell<bool>,
    }

    impl LimitedSource {
        fn new(limit: usize) -> Self {
            Self { left: std::cell::Cell::new(limit), refused: std::cell::Cell::new(false) }
        }
    }

    impl AxSource for LimitedSource {
        type Node = TestNode;

        fn visit(&self) -> bool {
            let left = self.left.get();
            if left == 0 {
                self.refused.set(true);
                return false;
            }
            self.left.set(left - 1);
            true
        }

        fn cut_short(&self) -> bool {
            self.refused.get()
        }

        fn read(&self, node: &TestNode, names: &[&'static str]) -> AxRead<TestNode> {
            TestSource.read(node, names)
        }
    }

    impl AxSource for TestSource {
        type Node = TestNode;

        fn visit(&self) -> bool {
            true
        }

        fn read(&self, node: &TestNode, names: &[&'static str]) -> AxRead<TestNode> {
            let attrs = names
                .iter()
                .map(|name| match *name {
                    "AXRole" => node.role.clone(),
                    "AXSubrole" => node.subrole.clone(),
                    "AXTitle" => node.title.clone(),
                    "AXDescription" => node.description.clone(),
                    "AXValue" => node.value.clone(),
                    "AXIdentifier" => node.identifier.clone(),
                    "AXHelp" => node.help.clone(),
                    "AXURL" => node.url.clone(),
                    "AXFocused" => node.focused.map(|value| value.to_string()),
                    _ => None,
                })
                .collect();
            AxRead { attrs, children: node.children.clone() }
        }
    }

    fn set_first_role_focused(node: &mut TestNode, role: &str, value: bool) -> bool {
        if node.role.as_deref() == Some(role) {
            node.focused = Some(value);
            return true;
        }
        node.children.iter_mut().any(|child| set_first_role_focused(child, role, value))
    }

    /// Safari probe-shaped tree: AXWebArea sits under
    /// AXSplitGroup > AXTabGroup > AXGroup(BrowserView) > AXGroup > AXScrollArea.
    fn safari_probe_window_with(
        title: &str,
        field_description: &str,
        web_url: Option<&str>,
        field_focused: bool,
        private_toolbar: bool,
    ) -> TestNode {
        let browser_view = if let Some(url) = web_url {
            ax_node("AXGroup").identifier("BrowserView?IsPageLoaded=true&WebViewProcessID=7152").child(
                ax_node("AXGroup").child(
                    ax_node("AXScrollArea")
                        .child(ax_node("AXWebArea").url(url))
                        .child(ax_node("AXScrollBar")),
                ),
            )
        } else {
            ax_node("AXGroup")
                .identifier("BrowserView?IsPageLoaded=true&WebViewProcessID=7152")
                .child(ax_node("AXGroup").child(ax_node("AXScrollArea").child(ax_node("AXScrollBar"))))
        };
        let toolbar_group = if private_toolbar {
            ax_node("AXGroup")
                .child(ax_node("AXButton").identifier("SidebarButton").description("show sidebar"))
                .child(ax_node("AXStaticText").description("Toggle sidebar").value("Private"))
        } else {
            ax_node("AXGroup")
                .child(ax_node("AXButton").identifier("SidebarButton").description("show sidebar"))
                .child(
                    ax_node("AXMenuButton")
                        .identifier("TabGroupPickerButton?TabGroup=")
                        .description("Tab Group picker"),
                )
        };
        let mut toolbar = ax_node("AXToolbar")
            .child(toolbar_group)
            .child(
                ax_node("AXGroup").child(
                    ax_node("AXGroup")
                        .identifier("BackForwardSegmentedControl")
                        .child(ax_node("AXButton").identifier("BackButton").description("Go back"))
                        .child(ax_node("AXButton").identifier("ForwardButton").description("Go forward")),
                ),
            )
            .child(
                ax_node("AXGroup")
                    .child(
                        ax_node("AXButton")
                            .identifier("AssistantButton")
                            .title("Page Menu")
                            .description("Page Menu"),
                    )
                    .child(
                        ax_node("AXButton")
                            .identifier("OneStepBookmarkingButton")
                            .title("Add page to Reading List")
                            .description("Add page to Reading List"),
                    )
                    .child(
                        ax_node("AXTextField")
                            .identifier("WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD")
                            .description(field_description)
                            .value("https://www.apple.com/uk/")
                            .focused(field_focused),
                    )
                    .child(
                        ax_node("AXButton")
                            .identifier("ReloadButton")
                            .title("Reload this page")
                            .description("Reload this page"),
                    ),
            );
        if private_toolbar {
            toolbar = toolbar
                .child(
                    ax_node("AXButton")
                        .identifier("PrivacyReportShieldButton")
                        .description("Show the privacy report for this site"),
                )
                .child(ax_node("AXButton").identifier("ShareButton").description("Share"))
                .child(ax_node("AXButton").identifier("NewTabButton").description("New Tab"))
                .child(ax_node("AXButton").identifier("TabOverviewButton").description("Tab Overview"));
        } else {
            toolbar = toolbar
                .child(ax_node("AXButton").identifier("ShareButton").description("Share"))
                .child(ax_node("AXButton").identifier("NewTabButton").description("New Tab"))
                .child(ax_node("AXButton").identifier("TabOverviewButton").description("Tab Overview"));
        }
        ax_node("AXWindow")
            .identifier("SafariWindow?IsSecure=true&UUID=BF646749-0A82-407E-B7E5-8BF0980B2979")
            .title(title)
            .child(
                ax_node("AXSplitGroup")
                    .child(ax_node("AXSplitter"))
                    .child(ax_node("AXTabGroup").child(browser_view)),
            )
            .child(toolbar)
            .child(ax_node("AXButton").identifier("AXCloseButton"))
            .child(ax_node("AXButton").identifier("AXFullScreenButton").child(ax_node("AXGroup")))
            .child(ax_node("AXButton").identifier("AXMinimizeButton"))
    }

    fn safari_probe_window() -> TestNode {
        safari_probe_window_with(
            "Apple (United Kingdom)",
            "smart search field",
            Some("https://www.apple.com/uk/"),
            false,
            false,
        )
    }

    /// Helium (Chromium) probe-shaped tree: the main AXToolbar and the
    /// Bookmarks AXToolbar are siblings under the same AXGroup, and the
    /// AXTextField sits inside AXGroup AXApplicationGroup.
    fn helium_probe_window() -> TestNode {
        let main_toolbar = ax_node("AXToolbar")
            .child(ax_node("AXButton").title("Expand Tabs").description("Expand Tabs"))
            .child(ax_node("AXButton").title("Back").description("Back"))
            .child(ax_node("AXButton").title("Forward").description("Forward"))
            .child(ax_node("AXButton").title("Reload").description("Reload"))
            .child(ax_node("AXButton").title("Home").description("Home"))
            .child(
                ax_node("AXGroup")
                    .subrole("AXApplicationGroup")
                    .child(
                        ax_node("AXPopUpButton")
                            .title("View site information")
                            .description("View site information"),
                    )
                    .child(
                        ax_node("AXTextField")
                            .title("Address and search bar")
                            .description("Address and search bar")
                            .value("mail.google.com/mail/u/0/")
                            .focused(false),
                    )
                    .child(ax_node("AXGroup").child(
                        ax_node("AXButton").title("Bookmark this tab").description("Bookmark this tab"),
                    )),
            )
            .child(
                ax_node("AXGroup")
                    .child(
                        ax_node("AXPopUpButton")
                            .title("uBlock Origin (263)\nHas access to this site")
                            .description("uBlock Origin (263)\nHas access to this site"),
                    )
                    .child(
                        ax_node("AXPopUpButton")
                            .title("Bitwarden\nHas access to this site")
                            .description("Bitwarden\nHas access to this site"),
                    )
                    .child(
                        ax_node("AXPopUpButton")
                            .title("Karakeep\nHas access to this site")
                            .description("Karakeep\nHas access to this site"),
                    )
                    .child(
                        ax_node("AXPopUpButton")
                            .title("OpenCode Browse · Click to let agents us")
                            .description("OpenCode Browse · Click to let agents us"),
                    )
                    .child(ax_node("AXPopUpButton").title("Extensions").description("Extensions")),
            )
            .child(ax_node("AXButton").title("You").description("You"))
            .child(ax_node("AXPopUpButton").title("Helium").description("Helium"));

        let bookmarks = ax_node("AXToolbar")
            .title("Bookmarks")
            .description("Bookmarks")
            .child(
                ax_node("AXToolbar")
                    .title("Saved tab groups")
                    .description("Saved tab groups")
                    .child(ax_node("AXButton").title("Tab groups").description("Tab groups")),
            )
            .child(ax_node("AXSplitter").title("Separator").description("Separator"))
            .child(ax_node("AXPopUpButton").title("Work").description("Work"))
            .child(ax_node("AXPopUpButton").title("Website Essentials").description("Website Essentials"))
            .child(ax_node("AXPopUpButton").title("consoles").description("consoles"))
            .child(ax_node("AXPopUpButton").title("other").description("other"))
            .child(ax_node("AXButton").title("Unnamed bookmark for https://www.steamgr"))
            .child(ax_node("AXButton").title("Unnamed bookmark for https://access.dwse"))
            .child(ax_node("AXButton").title("Unnamed bookmark for https://mail.google"))
            .child(ax_node("AXPopUpButton").title("mr brand").description("mr brand"))
            .child(ax_node("AXPopUpButton").title("best video").description("best video"))
            .child(ax_node("AXPopUpButton").title("2nd best video").description("2nd best video"))
            .child(ax_node("AXPopUpButton").title("squid.wtf").description("squid.wtf"))
            .child(
                ax_node("AXPopUpButton")
                    .title("Menu containing hidden bookmarks")
                    .description("Menu containing hidden bookmarks"),
            );

        ax_node("AXWindow")
            .title("Your parcel is on its way - pat@example.com - Gmail - Helium")
            .child(
                ax_node("AXGroup")
                    .title("Your parcel is on its way - pat@example.com - Gmail - Helium")
                    .url("https://mail.google.com/mail/u/0/")
                    .child(ax_node("AXGroup").child(ax_node("AXGroup").child(
                        ax_node("AXGroup").child(ax_node("AXGroup").child(main_toolbar).child(bookmarks)),
                    ))),
            )
            .child(ax_node("AXButton").identifier("AXCloseButton"))
            .child(ax_node("AXButton").identifier("AXFullScreenButton").child(ax_node("AXGroup")))
            .child(ax_node("AXButton").identifier("AXMinimizeButton"))
    }

    #[test]
    fn safari_probe_window_is_not_private_and_prefers_web_area_url() {
        let window = safari_probe_window();
        let title = "Apple (United Kingdom)";
        let reading = read_browser_from(&TestSource, Some(&window), BrowserKind::Safari, title);
        assert!(!reading.private);
        assert_eq!(reading.title, title);
        let page = reading.page.expect("Safari AXWebArea URL");
        assert_eq!(page.url.as_deref(), Some("https://www.apple.com/uk/"));
        assert_eq!(page.site.as_deref(), Some("apple.com"));
    }

    #[test]
    fn safari_address_field_is_fallback_and_not_read_while_focused() {
        let no_web =
            safari_probe_window_with("Apple (United Kingdom)", "smart search field", None, false, false);
        let reading =
            read_browser_from(&TestSource, Some(&no_web), BrowserKind::Safari, "Apple (United Kingdom)");
        assert!(!reading.private);
        let page = reading.page.expect("Safari smart search field URL");
        assert_eq!(page.site.as_deref(), Some("apple.com"));

        let focused =
            safari_probe_window_with("Apple (United Kingdom)", "smart search field", None, true, false);
        let reading =
            read_browser_from(&TestSource, Some(&focused), BrowserKind::Safari, "Apple (United Kingdom)");
        assert!(!reading.private);
        assert!(reading.page.is_none(), "focused address field value must not be recorded");
    }

    #[test]
    fn safari_private_window_tree_and_each_private_signal_are_private() {
        let tree = safari_probe_window_with(
            "Apple (United Kingdom), Private Browsing",
            "smart search field in a private window",
            Some("https://www.apple.com/uk/"),
            false,
            true,
        );
        let reading = read_browser_from(
            &TestSource,
            Some(&tree),
            BrowserKind::Safari,
            "Apple (United Kingdom), Private Browsing",
        );
        assert!(reading.private);
        assert!(reading.title.is_empty());
        assert!(reading.page.is_none());

        let field_only = safari_probe_window_with(
            "Apple (United Kingdom)",
            "smart search field in a private window",
            Some("https://www.apple.com/uk/"),
            false,
            true,
        );
        let reading =
            read_browser_from(&TestSource, Some(&field_only), BrowserKind::Safari, "Apple (United Kingdom)");
        assert!(reading.private);

        let title_only = safari_probe_window_with(
            "Apple (United Kingdom), Private Browsing",
            "smart search field",
            Some("https://www.apple.com/uk/"),
            false,
            false,
        );
        let reading = read_browser_from(
            &TestSource,
            Some(&title_only),
            BrowserKind::Safari,
            "Apple (United Kingdom), Private Browsing",
        );
        assert!(reading.private);
    }

    #[test]
    fn a_toolbar_scan_cut_short_by_the_budget_fails_closed() {
        let window = helium_probe_window();
        let title = "Your parcel is on its way - pat@example.com - Gmail - Helium";
        // Too few visits to reach the profile button: privacy is unknown.
        let cut = read_browser_from(&LimitedSource::new(4), Some(&window), BrowserKind::Chromium, title);
        assert!(cut.private);
        assert!(cut.title.is_empty());
        assert!(cut.page.is_none());
        let safari = safari_probe_window();
        let cut_safari = read_browser_from(
            &LimitedSource::new(3),
            Some(&safari),
            BrowserKind::Safari,
            "Apple (United Kingdom)",
        );
        assert!(cut_safari.private);
        assert!(cut_safari.title.is_empty());
        // With enough budget the same windows read normally.
        let full = read_browser_from(&LimitedSource::new(400), Some(&window), BrowserKind::Chromium, title);
        assert!(!full.private);
        assert_eq!(full.title, title);
    }

    #[test]
    fn helium_probe_window_is_not_private_and_reads_top_group_url_with_extensions_and_bookmarks() {
        let window = helium_probe_window();
        let title = "Your parcel is on its way - pat@example.com - Gmail - Helium";
        let reading = read_browser_from(&TestSource, Some(&window), BrowserKind::Chromium, title);
        assert!(!reading.private);
        assert_eq!(reading.title, title);
        let page = reading.page.as_ref().expect("Helium top group URL");
        assert_eq!(page.site.as_deref(), Some("mail.google.com"));
        assert_eq!(page.url.as_deref(), Some("https://mail.google.com/mail/u/0/"));

        // Without the top AXURL, the identified omnibox field is the fallback.
        let mut no_url_window = window.clone();
        no_url_window.children[0].url = None;
        let fallback = read_browser_from(&TestSource, Some(&no_url_window), BrowserKind::Chromium, title);
        assert!(!fallback.private);
        let fallback_page = fallback.page.expect("omnibox fallback");
        assert_eq!(fallback_page.site.as_deref(), Some("mail.google.com"));
        assert_eq!(fallback_page.url.as_deref(), Some("https://mail.google.com/mail/u/0/"));

        // A focused omnibox (typed-but-not-visited address) is not recorded.
        let mut focused_window = window.clone();
        focused_window.children[0].url = None;
        assert!(set_first_role_focused(&mut focused_window, "AXTextField", true));
        let focused = read_browser_from(&TestSource, Some(&focused_window), BrowserKind::Chromium, title);
        assert!(!focused.private);
        assert!(focused.page.is_none());
    }

    #[test]
    fn chromium_private_button_is_scoped_to_the_profile_button_and_covers_edge_opera_vivaldi_brave() {
        let window = ax_node("AXWindow").child(
            ax_node("AXToolbar")
                .child(ax_node("AXButton").title("Incognito").description("You're Incognito"))
                .child(ax_node("AXTextField").value("example.com/page")),
        );
        let reading = read_browser_from(&TestSource, Some(&window), BrowserKind::Chromium, "Example");
        assert!(reading.private);
        assert!(reading.title.is_empty());
        assert!(reading.page.is_none());

        for label in ["InPrivate", "Private Window", "New Private Window"] {
            let window = ax_node("AXWindow")
                .child(ax_node("AXToolbar").child(ax_node("AXButton").title(label).description(label)));
            let reading = read_browser_from(&TestSource, Some(&window), BrowserKind::Chromium, "Example");
            assert!(reading.private, "expected {label} profile button to be private");
        }

        // An extension button nested outside the main-toolbar button set must
        // not be treated as the profile/avatar button.
        let nested = ax_node("AXWindow").child(ax_node("AXToolbar").child(
            ax_node("AXGroup").child(ax_node("AXButton").title("Incognito").description("Incognito")),
        ));
        let reading = read_browser_from(&TestSource, Some(&nested), BrowserKind::Chromium, "Example");
        assert!(!reading.private);

        for (kind_title, expected) in [
            ("InPrivate - Microsoft Edge", true),
            ("Page - Private Window - Opera", true),
            ("Page - Vivaldi", false),
        ] {
            let empty = ax_node("AXWindow");
            let reading = read_browser_from(&TestSource, Some(&empty), BrowserKind::Chromium, kind_title);
            assert_eq!(reading.private, expected, "title {kind_title:?}");
        }
    }

    #[test]
    fn firefox_private_suffix_and_safari_no_guess_are_handled() {
        let page_window = ax_node("AXWindow").child(ax_node("AXGroup").url("https://docs.example.com/page"));
        let normal = read_browser_from(
            &TestSource,
            Some(&page_window),
            BrowserKind::Firefox,
            "Page — Mozilla Firefox",
        );
        assert!(!normal.private);
        assert_eq!(normal.page.and_then(|page| page.site).as_deref(), Some("docs.example.com"));
        for title in ["Page — Mozilla Firefox — Private Browsing", "Page — Private Browsing"] {
            let private = read_browser_from(&TestSource, Some(&page_window), BrowserKind::Firefox, title);
            assert!(private.private, "title {title:?}");
            assert!(private.title.is_empty());
            assert!(private.page.is_none());
        }
        // A page about private browsing is not a private window.
        let safari = read_browser_from(
            &TestSource,
            Some(&page_window),
            BrowserKind::Safari,
            "How to use Private Browsing",
        );
        assert!(!safari.private);
        assert_eq!(safari.title, "How to use Private Browsing");
        assert_eq!(safari.page.and_then(|page| page.site).as_deref(), Some("docs.example.com"));
    }

    #[test]
    #[ignore = "read-only live AX probe against a running browser; set QUAY_AX_PID"]
    fn live_probe_reads_running_browser_by_pid() {
        let pid: i32 = std::env::var("QUAY_AX_PID")
            .expect("set QUAY_AX_PID to a running browser process id")
            .parse()
            .expect("numeric pid");
        let app = NSRunningApplication::runningApplicationWithProcessIdentifier(pid).expect("running app");
        let app_id = app.bundleIdentifier().map(|value| value.to_string()).unwrap_or_default();
        let bundle_path =
            app.bundleURL().and_then(|url| url.path()).map(|path| std::path::PathBuf::from(path.to_string()));
        let cache = BrowserKindCache::new();
        let kind = cache.resolve(&app_id, bundle_path.as_deref()).expect("running browser kind");
        // SAFETY: pid is a live process identifier; AXUIElementCreateApplication
        // returns a +1 CoreFoundation object that we own for the probe.
        let app_element = unsafe { AXUIElement::new_application(pid) };
        set_timeout(&app_element);
        let control = AxControl::new();
        let budget = SnapshotBudget::new();
        let window = focused_window(&app_element, &control, &budget);
        let title = window.as_ref().map(|window| window_title(window, &control, &budget)).unwrap_or_default();
        let reading = read_browser_with_budget(window.as_ref(), kind, &title, &control, &budget);
        let url = reading.page.as_ref().and_then(|page| page.url.as_deref());
        let site = reading.page.as_ref().and_then(|page| page.site.as_deref());
        let display_title = if reading.title.is_empty() { "\"\"" } else { "\"<page title>\"" };
        eprintln!(
            "live AX probe: pid={pid} app_id={app_id} kind={kind:?} bundle={bundle_path:?} title={display_title} url={url:?} site={site:?} private={}",
            reading.private
        );
        if reading.private {
            assert!(reading.title.is_empty());
            assert!(reading.page.is_none());
        } else {
            assert_eq!(reading.title, title, "title should be preserved");
            assert!(!title.is_empty());
            assert!(site.is_some(), "running browser should yield a site");
        }
    }
}
