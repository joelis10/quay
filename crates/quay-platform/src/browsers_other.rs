//! Browser discovery is implemented for macOS and Linux only.

use super::InstalledBrowser;

pub fn installed_browsers() -> Vec<InstalledBrowser> {
    Vec::new()
}

pub fn browsers_needing_restart(_browsers: &[InstalledBrowser]) -> Vec<String> {
    Vec::new()
}
