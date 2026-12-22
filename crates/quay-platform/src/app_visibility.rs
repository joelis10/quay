//! Whether the app has a Dock icon, behind a platform-neutral call.
//!
//! macOS switches `NSApplication.activationPolicy` between `Regular` (Dock
//! icon and app switcher entry) and `Accessory` (no Dock icon while the app
//! keeps running and can still show windows, such as the tray popover). See
//! [NSApplicationActivationPolicy](https://developer.apple.com/documentation/appkit/nsapplication/activationpolicy-swift.enum)
//! and `-[NSApplication setActivationPolicy:]`.
//!
//! Other platforms have no Dock icon to hide, so the call is a no-op.

/// Shows or hides the app's Dock icon on macOS. A no-op elsewhere.
///
/// On macOS this must be called on the main thread, which is where Tauri's
/// window and menu events run.
pub fn set_dock_icon_visible(visible: bool) -> Result<(), String> {
    imp::set_dock_icon_visible(visible)
}

#[cfg(target_os = "macos")]
mod imp {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy};

    pub fn set_dock_icon_visible(visible: bool) -> Result<(), String> {
        let mtm = MainThreadMarker::new()
            .ok_or_else(|| "the Dock icon can only be changed on the main thread".to_owned())?;
        let app = NSApplication::sharedApplication(mtm);
        let policy = if visible {
            NSApplicationActivationPolicy::Regular
        } else {
            NSApplicationActivationPolicy::Accessory
        };
        if app.setActivationPolicy(policy) {
            Ok(())
        } else {
            Err("macOS refused to change the app's activation policy".to_owned())
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn set_dock_icon_visible(_visible: bool) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn non_macos_is_a_no_op() {
        #[cfg(not(target_os = "macos"))]
        assert!(super::set_dock_icon_visible(false).is_ok());
    }
}
