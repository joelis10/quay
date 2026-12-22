//! Non-macOS notification stub. Linux delivery (libnotify/notify-rust with a
//! default action) and the Windows path will slot in behind the same
//! `Notifier` trait; callers already handle `Unsupported`.

use super::{ClickHandler, DesktopNotification, Notifier, NotifyError, PermissionState};

/// Placeholder notifier: reports unsupported instead of pretending to send.
#[derive(Debug, Default)]
pub struct SystemNotifier;

impl SystemNotifier {
    #[must_use]
    pub fn new() -> Self {
        Self
    }
}

impl Notifier for SystemNotifier {
    fn permission(&self) -> PermissionState {
        PermissionState::Unsupported
    }

    fn request_permission(&self) -> PermissionState {
        PermissionState::Unsupported
    }

    fn send(&self, _: &DesktopNotification) -> Result<(), NotifyError> {
        Err(NotifyError::Unsupported("desktop notifications are only wired up on macOS so far"))
    }

    fn set_click_handler(&self, _: ClickHandler) {}
}

/// Opening the desktop notification settings isn't implemented on this OS.
pub fn open_notification_settings() -> Result<(), NotifyError> {
    Err(NotifyError::Unsupported("there is no standard notification settings URL here"))
}
