//! Linux X11 global click watching through XInput2 raw button events.
//!
//! Contracts:
//! - XInput2 protocol: `XIQueryVersion`, `XISelectEvents` on the root window
//!   for `XIAllMasterDevices` (device id 1) and `XI_RawButtonPress`, raw
//!   events delivered to the root window
//!   (<https://www.x.org/releases/current/doc/inputproto/XInput2proto.txt>).
//! - `QueryPointer` returns pointer coordinates relative to the root window,
//!   in physical pixels spanning all screens
//!   (<https://www.x.org/releases/current/doc/xproto/x11protocol.html>).
//!
//! Listening only: no pointer grab and no event is consumed. The watcher runs
//! on its own thread; drop sets the stop flag and joins with a bounded wait.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use x11rb::connection::{Connection, RequestConnection};
use x11rb::protocol::Event;
use x11rb::protocol::xinput::{self, EventMask, XIEventMask};
use x11rb::protocol::xproto::{ConnectionExt as XprotoExt, Window};
use x11rb::rust_connection::RustConnection;

use super::{ClickCallback, ClickWatchError, is_watched_button};

/// `XIAllMasterDevices` from the XInput2 protocol (device ids are `u16` in
/// x11rb).
const XI_ALL_MASTER_DEVICES: u16 = 1;
/// Short polling tick so dropping the watcher stops promptly.
const POLL_INTERVAL: Duration = Duration::from_millis(20);
/// Longest drop waits for the watcher thread to finish.
const JOIN_WAIT: Duration = Duration::from_millis(250);

pub(super) struct Watcher {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl Watcher {
    pub(super) fn start(on_click: ClickCallback) -> Result<Self, ClickWatchError> {
        let (conn, screen_num) = x11rb::connect(None)
            .map_err(|error| ClickWatchError::Failed(format!("couldn't connect to X11: {error}")))?;
        let root = conn
            .setup()
            .roots
            .get(screen_num)
            .map(|screen| screen.root)
            .ok_or_else(|| ClickWatchError::Failed("the X11 screen is missing".into()))?;
        match conn.extension_information(xinput::X11_EXTENSION_NAME) {
            Ok(Some(_)) => {}
            Ok(None) => {
                return Err(ClickWatchError::Unsupported("the X server has no XInput extension"));
            }
            Err(error) => {
                return Err(ClickWatchError::Failed(format!("couldn't query XInput: {error}")));
            }
        }
        // Ask for 2.2: from 2.1 the server delivers raw events even while
        // another client holds a grab. The reply is the version both support.
        let version = xinput::xi_query_version(&conn, 2, 2)
            .map_err(|error| ClickWatchError::Failed(format!("couldn't query XInput2: {error}")))?
            .reply()
            .map_err(|error| ClickWatchError::Failed(format!("couldn't read the XInput version: {error}")))?;
        if version.major_version < 2 {
            return Err(ClickWatchError::Unsupported(
                "the X server only has XInput 1, which has no raw events",
            ));
        }
        let masks =
            [EventMask { deviceid: XI_ALL_MASTER_DEVICES, mask: vec![XIEventMask::RAW_BUTTON_PRESS] }];
        xinput::xi_select_events(&conn, root, &masks)
            .map_err(|error| ClickWatchError::Failed(format!("couldn't select XInput events: {error}")))?
            .check()
            .map_err(|error| ClickWatchError::Failed(format!("couldn't select XInput events: {error}")))?;
        conn.flush().map_err(|error| {
            ClickWatchError::Failed(format!("couldn't flush the X11 connection: {error}"))
        })?;

        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let handle = thread::Builder::new()
            .name("quay-click-watch".into())
            .spawn(move || watch_loop(&on_click, &thread_stop, &conn, root))
            .map_err(|error| ClickWatchError::Failed(format!("couldn't start the click watcher: {error}")))?;
        Ok(Self { stop, handle: Some(handle) })
    }
}

impl Drop for Watcher {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            let deadline = Instant::now() + JOIN_WAIT;
            while !handle.is_finished() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(5));
            }
            if handle.is_finished() {
                let _ = handle.join();
            }
        }
    }
}

fn watch_loop(on_click: &ClickCallback, stop: &AtomicBool, conn: &RustConnection, root: Window) {
    while !stop.load(Ordering::SeqCst) {
        loop {
            match conn.poll_for_event() {
                Ok(Some(Event::XinputRawButtonPress(event))) => {
                    if is_watched_button(event.detail) {
                        report_pointer(conn, root, on_click);
                    }
                }
                Ok(Some(_)) => {}
                Ok(None) => break,
                Err(_) => return,
            }
        }
        thread::sleep(POLL_INTERVAL);
    }
}

fn report_pointer(conn: &RustConnection, root: Window, on_click: &ClickCallback) {
    let Ok(cookie) = conn.query_pointer(root) else { return };
    let Ok(reply) = cookie.reply() else { return };
    on_click(f64::from(reply.root_x), f64::from(reply.root_y));
}
