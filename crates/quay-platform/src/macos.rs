//! macOS notification delivery through `UNUserNotificationCenter`.
//!
//! The Objective-C calls are confined to this FFI module and every unsafe
//! block documents its safety preconditions. Notifications are identified by
//! a small string (`ticket:KEY:ROW`, `summary:ROW`, `test:ID`) so the click
//! delegate knows which ticket or settings page to open.

#![allow(unsafe_code)]

use std::fmt;
use std::ptr::NonNull;
use std::sync::mpsc;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AnyThread, DefinedClass, MainThreadMarker, define_class, msg_send};
use objc2_foundation::{NSBundle, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent, UNNotification,
    UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse, UNNotificationSettings,
    UNNotificationSound, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};

use super::{ClickHandler, DesktopNotification, NotificationClick, Notifier, NotifyError, PermissionState};

const SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=app.quay.desktop";
const PERMISSION_WAIT: Duration = Duration::from_millis(1500);
const PROMPT_WAIT: Duration = Duration::from_secs(15);
const UNBUNDLED: &str = "macOS only shows notifications from the Quay app, not from development builds";

/// `UNUserNotificationCenter` throws (and aborts the process) when the
/// running binary isn't inside an `.app` bundle, as with `tauri dev`.
fn running_in_app_bundle() -> bool {
    let bundle = NSBundle::mainBundle();
    bundle.bundleIdentifier().is_some() && bundle.bundlePath().to_string().ends_with(".app")
}

struct DelegateIvars {
    handler: Arc<Mutex<Option<ClickHandler>>>,
}

impl fmt::Debug for DelegateIvars {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DelegateIvars")
    }
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements, and Delegate has no Drop.
    #[unsafe(super(NSObject))]
    #[name = "QuayNotificationDelegate"]
    #[ivars = DelegateIvars]
    #[derive(Debug)]
    struct Delegate;

    // SAFETY: NSObjectProtocol has no extra requirements.
    unsafe impl NSObjectProtocol for Delegate {}

    // SAFETY: The method signatures match UNUserNotificationCenterDelegate.
    unsafe impl UNUserNotificationCenterDelegate for Delegate {
        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive_response(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            completion_handler: &block2::DynBlock<dyn Fn()>,
        ) {
            let identifier = response.notification().request().identifier().to_string();
            let click = parse_click(&identifier);
            let handler = self.ivars().handler.lock().unwrap_or_else(PoisonError::into_inner).clone();
            if let Some(handler) = handler {
                handler(click);
            }
            completion_handler.call(());
        }

        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present_notification(
            &self,
            _center: &UNUserNotificationCenter,
            _notification: &UNNotification,
            completion_handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            completion_handler.call((UNNotificationPresentationOptions::Banner
                | UNNotificationPresentationOptions::List
                | UNNotificationPresentationOptions::Sound,));
        }
    }
);

impl Delegate {
    fn new(handler: Arc<Mutex<Option<ClickHandler>>>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(DelegateIvars { handler });
        // SAFETY: NSObject's init returns an initialised instance of self.
        unsafe { msg_send![super(this), init] }
    }
}

/// Owns the notification centre and its delegate so both live as long as the
/// notifier. The centre is documented as safe to use from any thread, and the
/// delegate is only messaged by the system; Objective-C objects can be
/// retained and released from any thread.
struct SharedCenter {
    center: Retained<UNUserNotificationCenter>,
    _delegate: Option<Retained<Delegate>>,
}

// SAFETY: See the type comment; UNUserNotificationCenter is thread-safe and
// the delegate is only invoked by UserNotifications.
unsafe impl Send for SharedCenter {}
// SAFETY: Same reasoning as the Send implementation.
unsafe impl Sync for SharedCenter {}

/// The real macOS notifier. Create on the main thread so the click delegate
/// can be installed on the shared notification centre.
pub struct SystemNotifier {
    /// `None` when running outside an app bundle; everything reports unsupported.
    shared: Option<SharedCenter>,
    handler: Arc<Mutex<Option<ClickHandler>>>,
}

impl fmt::Debug for SystemNotifier {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SystemNotifier")
    }
}

impl Default for SystemNotifier {
    fn default() -> Self {
        Self::new()
    }
}

impl SystemNotifier {
    #[must_use]
    pub fn new() -> Self {
        let handler: Arc<Mutex<Option<ClickHandler>>> = Arc::new(Mutex::new(None));
        if !running_in_app_bundle() {
            return Self { shared: None, handler };
        }
        let center = UNUserNotificationCenter::currentNotificationCenter();
        let delegate = MainThreadMarker::new().map(|_mtm| {
            let delegate = Delegate::new(handler.clone());
            center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            delegate
        });
        Self { shared: Some(SharedCenter { center, _delegate: delegate }), handler }
    }

    fn current_permission(&self) -> PermissionState {
        let Some(shared) = &self.shared else { return PermissionState::Unsupported };
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
            // SAFETY: UserNotifications passes a valid settings object that is
            // alive for the duration of this callback.
            let status = unsafe { settings.as_ref().authorizationStatus() };
            let _ = tx.send(map_status(status));
        });
        shared.center.getNotificationSettingsWithCompletionHandler(&block);
        rx.recv_timeout(PERMISSION_WAIT).unwrap_or(PermissionState::NotDetermined)
    }
}

impl Notifier for SystemNotifier {
    fn permission(&self) -> PermissionState {
        self.current_permission()
    }

    fn request_permission(&self) -> PermissionState {
        let current = self.current_permission();
        if matches!(current, PermissionState::Authorized | PermissionState::Unsupported) {
            return current;
        }
        let Some(shared) = &self.shared else { return PermissionState::Unsupported };
        let (tx, rx) = mpsc::channel();
        let block: RcBlock<dyn Fn(Bool, *mut objc2_foundation::NSError)> =
            RcBlock::new(move |granted: Bool, _error: *mut objc2_foundation::NSError| {
                let _ = tx.send(granted.as_bool());
            });
        let options = UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound;
        shared.center.requestAuthorizationWithOptions_completionHandler(options, &block);
        let _ = rx.recv_timeout(PROMPT_WAIT);
        self.current_permission()
    }

    fn send(&self, notification: &DesktopNotification) -> Result<(), NotifyError> {
        let Some(shared) = &self.shared else { return Err(NotifyError::Unsupported(UNBUNDLED)) };
        match self.current_permission() {
            PermissionState::Authorized => {}
            PermissionState::NotDetermined => {
                // Ask without waiting, so a sync never blocks on the prompt.
                // This one is skipped; later ones show once allowed.
                let block: RcBlock<dyn Fn(Bool, *mut objc2_foundation::NSError)> =
                    RcBlock::new(|_granted: Bool, _error: *mut objc2_foundation::NSError| {});
                let options = UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound;
                shared.center.requestAuthorizationWithOptions_completionHandler(options, &block);
                return Err(NotifyError::Denied);
            }
            PermissionState::Denied => return Err(NotifyError::Denied),
            PermissionState::Unsupported => {
                return Err(NotifyError::Unsupported("macOS notifications unavailable"));
            }
        }
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&notification.title));
        content.setBody(&NSString::from_str(&notification.body));
        if notification.sound {
            content.setSound(Some(&UNNotificationSound::defaultSound()));
        }
        let identifier = notification_identifier(notification);
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(&identifier),
            &content,
            None,
        );
        shared.center.addNotificationRequest_withCompletionHandler(&request, None);
        Ok(())
    }

    fn set_click_handler(&self, handler: ClickHandler) {
        *self.handler.lock().unwrap_or_else(PoisonError::into_inner) = Some(handler);
    }

    fn unavailable_reason(&self) -> Option<&'static str> {
        self.shared.is_none().then_some(UNBUNDLED)
    }
}

/// Opens System Settings at Quay's notification pane.
pub fn open_notification_settings() -> Result<(), NotifyError> {
    let status = std::process::Command::new("open")
        .arg(SETTINGS_URL)
        .status()
        .map_err(|e| NotifyError::Failed(e.to_string()))?;
    if status.success() { Ok(()) } else { Err(NotifyError::Failed("System Settings did not open".into())) }
}

fn map_status(status: UNAuthorizationStatus) -> PermissionState {
    if status == UNAuthorizationStatus::Authorized || status == UNAuthorizationStatus::Provisional {
        PermissionState::Authorized
    } else if status == UNAuthorizationStatus::Denied {
        PermissionState::Denied
    } else {
        PermissionState::NotDetermined
    }
}

fn notification_identifier(notification: &DesktopNotification) -> String {
    if notification.is_test {
        format!("test:{}", notification.id)
    } else if notification.ticket_key.is_empty() {
        format!("summary:{}", notification.id)
    } else {
        format!("ticket:{}:{}", notification.ticket_key, notification.id)
    }
}

fn parse_click(identifier: &str) -> NotificationClick {
    let mut parts = identifier.splitn(3, ':');
    match parts.next() {
        Some("test") => NotificationClick {
            ticket_key: None,
            notification_id: parts.next().and_then(|part| part.parse().ok()),
            is_test: true,
        },
        Some("ticket") => NotificationClick {
            ticket_key: parts.next().filter(|key| !key.is_empty()).map(str::to_owned),
            notification_id: parts.next().and_then(|part| part.parse().ok()),
            is_test: false,
        },
        _ => NotificationClick { ticket_key: None, notification_id: None, is_test: false },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notification_identifiers_round_trip() {
        let ticket = DesktopNotification {
            id: 42,
            ticket_key: "HAL-482".into(),
            title: "Title".into(),
            body: "Body".into(),
            sound: true,
            is_test: false,
        };
        assert_eq!(notification_identifier(&ticket), "ticket:HAL-482:42");
        assert_eq!(
            parse_click("ticket:HAL-482:42"),
            NotificationClick {
                ticket_key: Some("HAL-482".into()),
                notification_id: Some(42),
                is_test: false
            }
        );
        let test = DesktopNotification::test(false);
        let id = notification_identifier(&test);
        assert!(id.starts_with("test:"));
        assert!(parse_click(&id).is_test);
        assert!(parse_click("summary:7").ticket_key.is_none());
        assert!(parse_click("nonsense").notification_id.is_none());
    }

    #[test]
    fn outside_an_app_bundle_reports_unsupported_instead_of_aborting() {
        // Test binaries, like `tauri dev`, aren't inside an `.app` bundle.
        let notifier = SystemNotifier::new();
        assert_eq!(notifier.permission(), PermissionState::Unsupported);
        assert_eq!(notifier.request_permission(), PermissionState::Unsupported);
        assert!(notifier.unavailable_reason().is_some());
        assert!(matches!(notifier.send(&DesktopNotification::test(false)), Err(NotifyError::Unsupported(_))));
    }

    #[test]
    fn permission_status_mapping() {
        assert_eq!(map_status(UNAuthorizationStatus::Authorized), PermissionState::Authorized);
        assert_eq!(map_status(UNAuthorizationStatus::Provisional), PermissionState::Authorized);
        assert_eq!(map_status(UNAuthorizationStatus::Denied), PermissionState::Denied);
        assert_eq!(map_status(UNAuthorizationStatus::NotDetermined), PermissionState::NotDetermined);
    }
}
