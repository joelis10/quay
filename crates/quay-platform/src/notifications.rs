//! Desktop notifications: permission checks, delivery and click callbacks.
//!
//! macOS uses `UNUserNotificationCenter` through `objc2` so clicks are
//! reported back with the ticket key. Linux uses the freedesktop
//! Notifications service over D-Bus (`zbus`). Other platforms keep a clear
//! stub; the trait keeps the rest of the app independent of the OS.

use std::fmt;
use std::sync::Arc;

/// Permission state as reported by the OS notification service.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionState {
    NotDetermined,
    Denied,
    Authorized,
    Unsupported,
}

/// One desktop notification to show.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopNotification {
    /// History row id, or a fresh id for a test notification.
    pub id: i64,
    /// Ticket to open when clicked. Empty for a summary or test notification.
    pub ticket_key: String,
    pub title: String,
    pub body: String,
    pub sound: bool,
    pub is_test: bool,
}

impl DesktopNotification {
    /// A test notification that bypasses the app's switches.
    #[must_use]
    pub fn test(sound: bool) -> Self {
        let id = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX));
        Self {
            id,
            ticket_key: String::new(),
            title: "Test notification".into(),
            body: "Notifications from Quay are working. Click to come back.".into(),
            sound,
            is_test: true,
        }
    }
}

/// What the user clicked on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationClick {
    pub ticket_key: Option<String>,
    pub notification_id: Option<i64>,
    pub is_test: bool,
}

pub type ClickHandler = Arc<dyn Fn(NotificationClick) + Send + Sync>;

#[derive(Debug, thiserror::Error)]
pub enum NotifyError {
    #[error("notifications are turned off for Quay")]
    Denied,
    #[error("desktop notifications aren't available: {0}")]
    Unsupported(&'static str),
    #[error("couldn't send the notification: {0}")]
    Failed(String),
}

/// Platform delivery behind one small interface, so tests can supply a fake.
pub trait Notifier: Send + Sync {
    fn permission(&self) -> PermissionState;
    fn request_permission(&self) -> PermissionState;
    fn send(&self, notification: &DesktopNotification) -> Result<(), NotifyError>;
    fn set_click_handler(&self, handler: ClickHandler);
    /// Why notifications can't be shown at all, when that's known.
    fn unavailable_reason(&self) -> Option<&'static str> {
        None
    }
}

/// Safe no-op notifier for headless tests and before the platform is wired.
#[derive(Debug, Default)]
pub struct NullNotifier;

impl Notifier for NullNotifier {
    fn permission(&self) -> PermissionState {
        PermissionState::Unsupported
    }

    fn request_permission(&self) -> PermissionState {
        PermissionState::Unsupported
    }

    fn send(&self, _: &DesktopNotification) -> Result<(), NotifyError> {
        Err(NotifyError::Unsupported("no notifier configured"))
    }

    fn set_click_handler(&self, _: ClickHandler) {}
}

impl fmt::Debug for dyn Notifier {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Notifier")
    }
}

#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::{SystemNotifier, open_notification_settings};

#[cfg(target_os = "linux")]
#[path = "notifications_linux.rs"]
mod linux;
#[cfg(target_os = "linux")]
pub use linux::{SystemNotifier, open_notification_settings};

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
#[path = "notifications_other.rs"]
mod other;
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub use other::{SystemNotifier, open_notification_settings};
