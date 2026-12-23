//! Brings a window back with keyboard focus on Linux.

use gdkx11::X11Window;
use gtk::gdk;
use gtk::prelude::*;

/// Shows `window` (hidden, minimised or covered) and gives it the keyboard.
/// Call on the GTK main thread, and only in answer to something the user did.
///
/// GTK stamps a focus request with the last time the user touched this app.
/// When Quay is opened from the desktop's menu that is older than the click on
/// the menu, so an X11 window manager refuses it as stale. The X server's
/// current time is used instead. Elsewhere GTK's own choice stands.
pub fn present(window: &gtk::ApplicationWindow) {
    let now = window
        .window()
        .and_then(|window| window.downcast::<X11Window>().ok())
        .map_or(gdk::ffi::GDK_CURRENT_TIME as u32, |window| gdkx11::x11_get_server_time(&window));
    // GTK drops the time when it shows a hidden window again, so show it first
    // and ask for focus once it is visible.
    window.show();
    window.present_with_time(now);
}
