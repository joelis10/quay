//! Linux notification delivery through the freedesktop Notifications service.
//!
//! The notifier talks to `org.freedesktop.Notifications` over the session bus
//! with `zbus`. One background thread owns one long-lived connection: it sends
//! `Notify` and `GetCapabilities` calls and listens for `ActionInvoked` and
//! `NotificationClosed` on the same connection. Callers hand work over a
//! bounded channel and wait at most a short timeout for the reply, so the
//! interface thread never performs D-Bus I/O.
//!
//! Contract:
//! - Desktop Notifications Specification (`Notify`, `GetCapabilities`,
//!   `ActionInvoked`, `NotificationClosed`, `actions` pairs and the
//!   `sound-name` / `suppress-sound` hints)
//!   <https://specifications.freedesktop.org/notification-spec/latest/>.
//! - Sound naming specification (`message-new-instant`)
//!   <https://specifications.freedesktop.org/sound-naming-spec/latest/>.
//! - `zbus` 5 proxy, signal stream and client channel APIs.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;

use futures::StreamExt;
use futures::channel::mpsc as async_mpsc;
use futures::future::Either;
use zbus::zvariant::Value;

use super::{ClickHandler, DesktopNotification, NotificationClick, Notifier, NotifyError, PermissionState};

const SERVICE: &str = "org.freedesktop.Notifications";
const OBJECT_PATH: &str = "/org/freedesktop/Notifications";
const INTERFACE: &str = "org.freedesktop.Notifications";
const APP_NAME: &str = "Quay";
const APP_ICON: &str = "quay-app";
const SOUND_NAME: &str = "message-new-instant";
const DEFAULT_ACTION: &str = "default";
const DEFAULT_ACTION_LABEL: &str = "Open";
/// Fixed capacity of the per-notification id map.
const MAX_TRACKED: usize = 256;
/// Bounded command queue between callers and the D-Bus worker.
const COMMAND_CAPACITY: usize = 32;
/// D-Bus method timeout for `Notify` and `GetCapabilities`.
const METHOD_TIMEOUT: Duration = Duration::from_millis(1000);
/// Longest a caller waits for the worker to answer.
const REPLY_WAIT: Duration = Duration::from_millis(1500);

/// A notification remembered until the server closes it or the user acts.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Tracked {
    ticket_key: String,
    history_id: i64,
    is_test: bool,
}

/// Bounded server id to notification map. Oldest ids are evicted when full.
#[derive(Debug, Default)]
struct TrackedNotifications {
    entries: BTreeMap<u32, Tracked>,
}

impl TrackedNotifications {
    fn record(&mut self, server_id: u32, notification: &DesktopNotification) {
        self.entries.insert(
            server_id,
            Tracked {
                ticket_key: notification.ticket_key.clone(),
                history_id: notification.id,
                is_test: notification.is_test,
            },
        );
        while self.entries.len() > MAX_TRACKED {
            self.entries.pop_first();
        }
    }

    fn close(&mut self, server_id: u32) {
        self.entries.remove(&server_id);
    }

    fn take_click(&mut self, server_id: u32, action: &str) -> Option<NotificationClick> {
        if action != DEFAULT_ACTION {
            return None;
        }
        let tracked = self.entries.remove(&server_id)?;
        Some(NotificationClick {
            ticket_key: (!tracked.ticket_key.is_empty()).then_some(tracked.ticket_key),
            notification_id: Some(tracked.history_id),
            is_test: tracked.is_test,
        })
    }
}

enum Command {
    Permission(SyncSender<PermissionState>),
    Send { notification: DesktopNotification, reply: SyncSender<Result<(), NotifyError>> },
}

/// The real Linux notifier. Construction starts one background worker thread.
pub struct SystemNotifier {
    commands: Mutex<Option<async_mpsc::Sender<Command>>>,
    thread: Mutex<Option<JoinHandle<()>>>,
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
        let (tx, rx) = async_mpsc::channel(COMMAND_CAPACITY);
        let worker_handler = handler.clone();
        let thread = std::thread::Builder::new()
            .name("quay-notifier".into())
            .spawn(move || {
                let _ = futures::executor::block_on(run_worker(rx, worker_handler));
            })
            .ok();
        Self { commands: Mutex::new(thread.as_ref().map(|_| tx)), thread: Mutex::new(thread), handler }
    }

    fn enqueue(&self, command: Command) -> Result<(), ()> {
        let mut guard = self.commands.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(sender) = guard.as_mut() else {
            return Err(());
        };
        match sender.try_send(command) {
            Ok(()) => Ok(()),
            Err(error) if error.is_disconnected() => {
                *guard = None;
                Err(())
            }
            Err(_) => Err(()),
        }
    }
}

impl Drop for SystemNotifier {
    fn drop(&mut self) {
        self.commands.lock().unwrap_or_else(PoisonError::into_inner).take();
        let handle = self.thread.lock().unwrap_or_else(PoisonError::into_inner).take();
        if let Some(handle) = handle {
            let _ = handle.join();
        }
    }
}

impl Notifier for SystemNotifier {
    fn permission(&self) -> PermissionState {
        let (tx, rx) = mpsc::sync_channel(1);
        if self.enqueue(Command::Permission(tx)).is_err() {
            return PermissionState::Unsupported;
        }
        rx.recv_timeout(REPLY_WAIT).unwrap_or(PermissionState::Unsupported)
    }

    fn request_permission(&self) -> PermissionState {
        // The freedesktop service has no permission prompt; the service being
        // present and answering is the whole check.
        self.permission()
    }

    fn send(&self, notification: &DesktopNotification) -> Result<(), NotifyError> {
        let (tx, rx) = mpsc::sync_channel(1);
        let command = Command::Send { notification: notification.clone(), reply: tx };
        if self.enqueue(command).is_err() {
            return Err(NotifyError::Failed("the notification worker is not available".into()));
        }
        match rx.recv_timeout(REPLY_WAIT) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                Err(NotifyError::Failed("the notification service did not answer".into()))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err(NotifyError::Failed("the notification worker stopped".into()))
            }
        }
    }

    fn set_click_handler(&self, handler: ClickHandler) {
        *self.handler.lock().unwrap_or_else(PoisonError::into_inner) = Some(handler);
    }
}

async fn run_worker(
    mut commands: async_mpsc::Receiver<Command>,
    handler: Arc<Mutex<Option<ClickHandler>>>,
) -> Result<(), zbus::Error> {
    let connection = zbus::connection::Builder::session()?.method_timeout(METHOD_TIMEOUT).build().await?;
    let proxy = zbus::Proxy::new(&connection, SERVICE, OBJECT_PATH, INTERFACE).await?;
    let mut signals = proxy.receive_all_signals().await?;
    let mut tracked = TrackedNotifications::default();
    loop {
        let signal_next = signals.next();
        let command_next = commands.next();
        futures::pin_mut!(signal_next, command_next);
        match futures::future::select(signal_next, command_next).await {
            Either::Left((Some(message), _)) => handle_signal(&message, &mut tracked, &handler),
            Either::Left((None, _)) => break,
            Either::Right((command, _)) => match command {
                Some(command) => handle_command(&proxy, &mut tracked, command).await,
                None => break,
            },
        }
    }
    Ok(())
}

fn handle_signal(
    message: &zbus::Message,
    tracked: &mut TrackedNotifications,
    handler: &Arc<Mutex<Option<ClickHandler>>>,
) {
    let header = message.header();
    let Some(member) = header.member().map(|member| member.as_str()) else {
        return;
    };
    match member {
        "ActionInvoked" => {
            if let Ok((server_id, action)) = message.body().deserialize::<(u32, String)>()
                && let Some(click) = tracked.take_click(server_id, &action)
            {
                let handler = handler.lock().unwrap_or_else(PoisonError::into_inner).clone();
                if let Some(handler) = handler {
                    handler(click);
                }
            }
        }
        "NotificationClosed" => {
            if let Ok((server_id, _reason)) = message.body().deserialize::<(u32, u32)>() {
                tracked.close(server_id);
            }
        }
        _ => {}
    }
}

async fn handle_command(proxy: &zbus::Proxy<'_>, tracked: &mut TrackedNotifications, command: Command) {
    match command {
        Command::Permission(reply) => {
            let state = if proxy.call::<_, _, Vec<String>>("GetCapabilities", &()).await.is_ok() {
                PermissionState::Authorized
            } else {
                PermissionState::Unsupported
            };
            let _ = reply.try_send(state);
        }
        Command::Send { notification, reply } => {
            let result = notify(proxy, tracked, &notification).await;
            let _ = reply.try_send(result);
        }
    }
}

async fn notify(
    proxy: &zbus::Proxy<'_>,
    tracked: &mut TrackedNotifications,
    notification: &DesktopNotification,
) -> Result<(), NotifyError> {
    let actions = [DEFAULT_ACTION, DEFAULT_ACTION_LABEL];
    let hints = hints_for(notification.sound);
    let expire_timeout: i32 = -1;
    let server_id: u32 = proxy
        .call(
            "Notify",
            &(
                APP_NAME,
                0u32,
                APP_ICON,
                notification.title.as_str(),
                notification.body.as_str(),
                &actions[..],
                hints,
                expire_timeout,
            ),
        )
        .await
        .map_err(|error| NotifyError::Failed(error.to_string()))?;
    tracked.record(server_id, notification);
    Ok(())
}

fn hints_for(sound: bool) -> HashMap<&'static str, Value<'static>> {
    let mut hints = HashMap::new();
    if sound {
        hints.insert("sound-name", Value::from(SOUND_NAME));
    } else {
        hints.insert("suppress-sound", Value::from(true));
    }
    hints
}

/// Opens the desktop's notification settings, without a shell.
pub fn open_notification_settings() -> Result<(), NotifyError> {
    const CANDIDATES: [(&str, &str); 2] =
        [("cinnamon-settings", "notifications"), ("gnome-control-center", "notifications")];
    for (program, page) in CANDIDATES {
        if let Ok(mut child) = std::process::Command::new(program).arg(page).spawn() {
            let _ = std::thread::Builder::new().name("quay-settings-wait".into()).spawn(move || {
                let _ = child.wait();
            });
            return Ok(());
        }
    }
    Err(NotifyError::Unsupported("no notification settings app is available"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notification(id: i64, key: &str, is_test: bool) -> DesktopNotification {
        DesktopNotification {
            id,
            ticket_key: key.into(),
            title: "Title".into(),
            body: "Body".into(),
            sound: true,
            is_test,
        }
    }

    #[test]
    fn sound_hints_follow_the_notification_sound_flag() {
        let with_sound = hints_for(true);
        assert_eq!(with_sound.get("sound-name"), Some(&Value::from(SOUND_NAME)));
        assert!(!with_sound.contains_key("suppress-sound"));

        let silent = hints_for(false);
        assert_eq!(silent.get("suppress-sound"), Some(&Value::from(true)));
        assert!(!silent.contains_key("sound-name"));
    }

    #[test]
    fn tracked_notifications_map_actions_and_close() {
        let mut tracked = TrackedNotifications::default();
        tracked.record(7, &notification(42, "HAL-482", false));
        assert!(tracked.take_click(7, "other").is_none());
        assert_eq!(
            tracked.take_click(7, "default"),
            Some(NotificationClick {
                ticket_key: Some("HAL-482".into()),
                notification_id: Some(42),
                is_test: false,
            })
        );
        assert!(tracked.take_click(7, "default").is_none());

        tracked.record(8, &notification(43, "", true));
        assert_eq!(
            tracked.take_click(8, "default"),
            Some(NotificationClick { ticket_key: None, notification_id: Some(43), is_test: true })
        );

        tracked.record(9, &notification(44, "HAL-1", false));
        tracked.close(9);
        assert!(tracked.take_click(9, "default").is_none());
    }

    #[test]
    fn tracked_notifications_are_capped_and_evict_the_oldest() {
        let mut tracked = TrackedNotifications::default();
        for server_id in 1..=(MAX_TRACKED as u32 + 10) {
            tracked.record(server_id, &notification(i64::from(server_id), "HAL-1", false));
        }
        assert_eq!(tracked.entries.len(), MAX_TRACKED);
        assert!(!tracked.entries.contains_key(&1));
        assert!(!tracked.entries.contains_key(&10));
        assert!(tracked.entries.contains_key(&11));
        assert!(tracked.entries.contains_key(&(MAX_TRACKED as u32 + 10)));
    }

    #[test]
    fn unavailable_worker_reports_unsupported_and_failed() {
        let notifier = SystemNotifier {
            commands: Mutex::new(None),
            thread: Mutex::new(None),
            handler: Arc::new(Mutex::new(None)),
        };
        assert_eq!(notifier.permission(), PermissionState::Unsupported);
        assert_eq!(notifier.request_permission(), PermissionState::Unsupported);
        assert!(matches!(notifier.send(&notification(1, "HAL-1", false)), Err(NotifyError::Failed(_))));
    }
}
