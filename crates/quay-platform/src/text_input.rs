//! Typing behaviour in the app's web content.

/// Turns off automatic spelling correction, capitalisation and dash
/// substitution for this app only, so replies keep exactly what was typed.
/// Call before the first webview is created. Does nothing off macOS.
pub fn disable_automatic_text_changes() {
    #[cfg(target_os = "macos")]
    {
        use objc2_foundation::{NSString, NSUserDefaults};
        // AppKit's names and WebKit's own copies, which WebKit checks first.
        const KEYS: [&str; 6] = [
            "NSAutomaticSpellingCorrectionEnabled",
            "WebAutomaticSpellingCorrectionEnabled",
            "NSAutomaticCapitalizationEnabled",
            "WebAutomaticCapitalizationEnabled",
            "NSAutomaticDashSubstitutionEnabled",
            "WebAutomaticDashSubstitutionEnabled",
        ];
        let defaults = NSUserDefaults::standardUserDefaults();
        for key in KEYS {
            defaults.setBool_forKey(false, &NSString::from_str(key));
        }
    }
}
