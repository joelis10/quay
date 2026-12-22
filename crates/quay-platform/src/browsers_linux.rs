//! Linux installed browser discovery from XDG `.desktop` files.
//!
//! Application directories follow the XDG Base Directory Specification
//! (`$XDG_DATA_HOME`, `$XDG_DATA_DIRS`, defaulting to `~/.local/share` and
//! `/usr/local/share:/usr/share`) plus the Flatpak and Snap export directories:
//! - XDG desktop entry spec: <https://specifications.freedesktop.org/desktop-entry-spec/latest/>
//! - XDG base dirs: <https://specifications.freedesktop.org/basedir-spec/latest/>
//! - Flatpak exports live under `<data dir>/flatpak/exports/share/applications`
//!   and `/var/lib/flatpak/exports/share/applications`.
//! - Snap exports live under `/var/lib/snapd/desktop/applications`.
//!
//! Each directory is read flat (no recursion) and capped in `browsers.rs`.

use std::collections::HashSet;
use std::path::PathBuf;

use super::{InstalledBrowser, discover_linux_browsers};

fn data_home() -> Option<PathBuf> {
    std::env::var_os("XDG_DATA_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share")))
}

fn data_dirs() -> Vec<PathBuf> {
    match std::env::var_os("XDG_DATA_DIRS").filter(|value| !value.is_empty()) {
        Some(value) => std::env::split_paths(&value).filter(|path| !path.as_os_str().is_empty()).collect(),
        None => vec![PathBuf::from("/usr/local/share"), PathBuf::from("/usr/share")],
    }
}

fn application_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(home) = data_home() {
        dirs.push(home.join("applications"));
        dirs.push(home.join("flatpak/exports/share/applications"));
    }
    // Flatpak and Snap exports are scanned before the general system data
    // directories; only classified browser candidates count toward the cap.
    dirs.push(PathBuf::from("/var/lib/flatpak/exports/share/applications"));
    dirs.push(PathBuf::from("/var/lib/snapd/desktop/applications"));
    for root in data_dirs() {
        dirs.push(root.join("applications"));
        dirs.push(root.join("flatpak/exports/share/applications"));
    }
    if let Some(home) = std::env::var_os("HOME").filter(|value| !value.is_empty()) {
        dirs.push(PathBuf::from(home).join(".local/share/flatpak/exports/share/applications"));
    }
    dedupe_dirs(dirs)
}

fn icon_bases() -> Vec<PathBuf> {
    let mut bases: Vec<PathBuf> = Vec::new();
    if let Some(home) = std::env::var_os("HOME").filter(|value| !value.is_empty()) {
        bases.push(PathBuf::from(home).join(".icons"));
    }
    for root in data_home().into_iter().chain(data_dirs()) {
        bases.push(root.join("icons"));
        bases.push(root.join("pixmaps"));
    }
    bases.push(PathBuf::from("/usr/share/pixmaps"));
    dedupe_dirs(bases)
}

fn dedupe_dirs(dirs: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    dirs.into_iter().filter(|dir| seen.insert(dir.clone())).collect()
}

pub fn installed_browsers() -> Vec<InstalledBrowser> {
    discover_linux_browsers(&application_dirs(), &icon_bases())
}

/// Running Firefox-family browsers that are on the accessibility bus without
/// a readable address field yet (Chromium stays titles-only on Linux).
pub fn browsers_needing_restart(browsers: &[InstalledBrowser]) -> Vec<String> {
    crate::atspi_linux::browsers_needing_restart(browsers)
}
