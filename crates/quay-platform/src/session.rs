//! Session type detection used to adapt tray popover behaviour.

/// Whether this session is Wayland (`WAYLAND_DISPLAY` non-empty or
/// `XDG_SESSION_TYPE=wayland`). Wayland compositors may ignore global window
/// positioning, so the popover is shown where the compositor places it.
#[must_use]
pub fn is_wayland() -> bool {
    let wayland_display = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty());
    let session_type = std::env::var("XDG_SESSION_TYPE").ok();
    is_wayland_from(wayland_display, session_type.as_deref())
}

fn is_wayland_from(wayland_display: bool, session_type: Option<&str>) -> bool {
    wayland_display || session_type.is_some_and(|value| value.eq_ignore_ascii_case("wayland"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_wayland_from_display_or_session_type() {
        assert!(is_wayland_from(true, None));
        assert!(is_wayland_from(false, Some("wayland")));
        assert!(is_wayland_from(false, Some("Wayland")));
        assert!(!is_wayland_from(false, Some("x11")));
        assert!(!is_wayland_from(false, None));
    }
}
