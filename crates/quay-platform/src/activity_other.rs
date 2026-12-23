//! Non-macOS activity watcher stub. Linux X11 (`x11rb`, event-driven on
//! `_NET_ACTIVE_WINDOW`) arrives with the Linux build; until then every call
//! reports unsupported instead of pretending to record.

use std::fmt;
use std::sync::Arc;

use super::{AccessibilityPermission, ActivityError, AppInfo, EventHandler, IdleState};

#[derive(Debug, Default)]
pub struct Watcher;

impl Watcher {
    #[must_use]
    pub fn new() -> Self {
        Self
    }

    #[must_use]
    pub fn supported(&self) -> bool {
        false
    }

    #[must_use]
    pub fn accessibility_permission(&self) -> AccessibilityPermission {
        AccessibilityPermission::Unsupported
    }

    #[must_use]
    pub fn request_accessibility(&self) -> AccessibilityPermission {
        AccessibilityPermission::Unsupported
    }

    pub fn open_accessibility_settings(&self) -> Result<(), ActivityError> {
        Err(ActivityError::Unsupported)
    }

    /// Reading browser addresses through AT-SPI is Linux-only.
    pub fn set_read_browser_sites(&self, _enabled: bool) {}

    pub fn set_read_chromium_history(&self, _enabled: bool) {}
    pub fn set_disabled_browsers(&self, _disabled: &[String]) {}
    pub fn set_a11y_ownership_listener(&self, _listener: Arc<dyn Fn(bool) -> bool + Send + Sync>) {}
    pub fn restore_stale_a11y_ownership(&self, _restore_now: bool) {}

    #[must_use]
    pub fn idle_state(&self) -> IdleState {
        IdleState::Unavailable
    }

    #[must_use]
    pub fn frontmost_app(&self) -> Option<AppInfo> {
        None
    }

    pub fn start(&self, _handler: EventHandler) -> Result<Session, ActivityError> {
        Err(ActivityError::Unsupported)
    }
}

/// Never constructed on non-macOS; kept so the public wrapper compiles.
pub struct Session;

impl fmt::Debug for Session {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Session")
    }
}
