#![allow(unsafe_code)]
//! Window collection behaviour for the tray popover on macOS.
//!
//! Tauri's `visible_on_all_workspaces(true)` calls tao's
//! `set_visible_on_all_workspaces`, which only adds
//! `NSWindowCollectionBehavior::CanJoinAllSpaces`
//! (`tao-0.38.0/src/platform_impl/macos/window_delegate.rs`, lines 1409-1418)
//! and does not add `FullScreenAuxiliary`. That flag lets the popover appear
//! over a full-screen Space as an auxiliary window. See Apple's
//! [NSWindow.CollectionBehavior](https://developer.apple.com/documentation/appkit/nswindow/collectionbehavior-swift.struct).
//!
//! Other platforms have no equivalent call, so the helper is a no-op there.

/// Adds `FullScreenAuxiliary | CanJoinAllSpaces` to the macOS window's
/// collection behaviour. A no-op on other platforms.
///
/// `ns_window` must be the live NSWindow pointer from Tauri's `ns_window()`,
/// and this must be called on the main thread.
pub fn join_all_spaces_fullscreen_auxiliary(ns_window: *mut std::ffi::c_void) -> Result<(), String> {
    imp::join_all_spaces_fullscreen_auxiliary(ns_window)
}

#[cfg(target_os = "macos")]
mod imp {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior};

    pub fn join_all_spaces_fullscreen_auxiliary(ns_window: *mut std::ffi::c_void) -> Result<(), String> {
        let _mtm = MainThreadMarker::new()
            .ok_or_else(|| "window collection behaviour must be set on the main thread".to_owned())?;
        if ns_window.is_null() {
            return Err("the popover window has no native handle yet".to_owned());
        }
        // SAFETY: Tauri's ns_window() returns the live NSWindow pointer for
        // the just-created popover window on the main thread. We only read
        // and update its collectionBehaviour during this call and do not
        // retain or free the pointer.
        let window: &NSWindow = unsafe { &*ns_window.cast::<NSWindow>() };
        let behaviour = window.collectionBehavior()
            | NSWindowCollectionBehavior::FullScreenAuxiliary
            | NSWindowCollectionBehavior::CanJoinAllSpaces;
        window.setCollectionBehavior(behaviour);
        Ok(())
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn join_all_spaces_fullscreen_auxiliary(_ns_window: *mut std::ffi::c_void) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn null_handle_is_rejected_on_macos_and_ignored_elsewhere() {
        let result = super::join_all_spaces_fullscreen_auxiliary(std::ptr::null_mut());
        #[cfg(target_os = "macos")]
        assert!(result.is_err());
        #[cfg(not(target_os = "macos"))]
        assert!(result.is_ok());
    }
}
