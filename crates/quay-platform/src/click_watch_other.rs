//! Global click watching stub for platforms other than Linux. Callers keep
//! their focus-loss behaviour when the watcher is unavailable.

use super::{ClickCallback, ClickWatchError};

pub(super) struct Watcher;

impl Watcher {
    pub(super) fn start(_on_click: ClickCallback) -> Result<Self, ClickWatchError> {
        Err(ClickWatchError::Unsupported("global click watching is only implemented on Linux X11"))
    }
}
