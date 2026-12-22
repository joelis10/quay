//! Global mouse click watching for closing the tray popover on click away.
//!
//! On Linux X11 this uses XInput2 raw button events selected on the root
//! window for all master devices (`XIAllMasterDevices`), so clicks are seen
//! wherever focus is and whatever window is clicked. No pointer grab is taken
//! and no click is consumed. Other platforms compile a no-op variant that
//! reports an unsupported error.

use std::fmt;

/// An error starting the global click watcher.
#[derive(Debug, thiserror::Error)]
pub enum ClickWatchError {
    #[error("global click watching isn't available: {0}")]
    Unsupported(&'static str),
    #[error("couldn't start the X11 click watcher: {0}")]
    Failed(String),
}

/// Called on the watcher thread with root (screen) coordinates in physical
/// pixels for each watched button press.
pub(crate) type ClickCallback = Box<dyn Fn(f64, f64) + Send + 'static>;

/// Buttons 1 to 3 are left, middle and right. Buttons 4 to 7 are scroll wheel
/// and higher buttons are extra mouse buttons.
#[cfg(any(target_os = "linux", test))]
const FIRST_WATCHED_BUTTON: u32 = 1;
#[cfg(any(target_os = "linux", test))]
const LAST_WATCHED_BUTTON: u32 = 3;

#[cfg(any(target_os = "linux", test))]
pub(crate) fn is_watched_button(button: u32) -> bool {
    (FIRST_WATCHED_BUTTON..=LAST_WATCHED_BUTTON).contains(&button)
}

/// A running global click watcher. Dropping it stops the watcher thread.
pub struct ClickWatcher {
    /// Held so dropping this handle stops the platform watcher.
    _inner: imp::Watcher,
}

impl fmt::Debug for ClickWatcher {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClickWatcher").finish_non_exhaustive()
    }
}

impl ClickWatcher {
    /// Starts watching global mouse button presses.
    ///
    /// `on_click` runs on the watcher thread with the root (screen)
    /// coordinates of each press of buttons 1 to 3. Returns an error when the
    /// platform or display cannot watch clicks, so callers can keep their
    /// focus-based behaviour.
    ///
    /// # Errors
    /// Returns [`ClickWatchError::Unsupported`] or [`ClickWatchError::Failed`]
    /// when XInput2 or the X display is unavailable, or the watcher thread
    /// cannot start.
    pub fn start(on_click: impl Fn(f64, f64) + Send + 'static) -> Result<Self, ClickWatchError> {
        imp::Watcher::start(Box::new(on_click)).map(|inner| Self { _inner: inner })
    }
}

#[cfg(target_os = "linux")]
#[path = "click_watch_linux.rs"]
mod imp;

#[cfg(not(target_os = "linux"))]
#[path = "click_watch_other.rs"]
mod imp;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watches_buttons_one_to_three_only() {
        assert!(is_watched_button(1));
        assert!(is_watched_button(2));
        assert!(is_watched_button(3));
        assert!(!is_watched_button(0));
        for button in 4..=12 {
            assert!(!is_watched_button(button), "button {button} should be ignored");
        }
    }
}
