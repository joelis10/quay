//! Installed browser discovery, behind a platform-neutral API.
//!
//! macOS uses LaunchServices (`NSWorkspace.urlsForApplicationsToOpenURL:`,
//! macOS 12+) and renders each app's icon to a 64x64 PNG. Linux reads
//! `.desktop` files in the XDG application directories, including Flatpak and
//! Snap exports, and resolves PNG icons from the icon theme. Pure inspection
//! helpers live here so classification is unit-tested from fixtures on every
//! platform. Neither platform walks directories recursively, and only
//! classified browser candidates count toward the cap.
//!
//! On macOS, AppKit's `NSWorkspace` is not documented as thread-safe, so
//! [`installed_browsers`] must be called on the main thread there. The app
//! command hops to the main thread once per scan with
//! `AppHandle::run_on_main_thread` and caches the result. Linux only reads
//! files and can run anywhere.

use std::collections::HashMap;
#[cfg(any(target_os = "linux", test))]
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[cfg(any(target_os = "macos", test))]
use crate::activity::browser_kind_from_bundle;
use crate::activity::{BrowserKind, browser_kind};

/// Most installed browsers returned for Settings.
pub const MAX_INSTALLED_BROWSERS: usize = 64;
/// Most classified browser candidates kept from one scan before dedupe.
#[cfg(any(target_os = "macos", test))]
pub(crate) const MAX_BROWSER_CANDIDATES: usize = 128;

#[cfg(any(target_os = "macos", test))]
const MAX_INFO_PLIST_BYTES: u64 = 2 * 1024 * 1024;
#[cfg(any(target_os = "linux", test))]
const MAX_DESKTOP_BYTES: u64 = 256 * 1024;
#[cfg(any(target_os = "linux", test))]
const MAX_ICON_BYTES: u64 = 512 * 1024;

#[cfg(any(target_os = "linux", test))]
const ICON_THEMES: &[&str] =
    &["hicolor", "Adwaita", "breeze", "breeze-dark", "elementary", "Papirus", "Mint-Y"];
#[cfg(any(target_os = "linux", test))]
const ICON_SIZES: &[&str] = &["64x64", "48x48", "128x128", "32x32", "256x256"];

/// A browser installed on this computer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledBrowser {
    /// Bundle identifier on macOS; WM_CLASS (or known desktop app id) on Linux.
    pub app_id: String,
    /// Bundle display name on macOS; `.desktop` Name on Linux.
    pub name: String,
    pub kind: BrowserKind,
    /// 64x64 PNG icon when one could be rendered or found.
    pub icon_png: Option<Vec<u8>>,
    /// App bundle path on macOS; `.desktop` file path on Linux.
    pub path: PathBuf,
}

/// Discovers installed browsers for Settings › Browsers.
///
/// On macOS this calls `NSWorkspace` and `iconForFile:` and must run on the
/// main thread; on Linux it only reads `.desktop` files. Callers cache it
/// until the user rescans.
#[must_use]
pub fn installed_browsers() -> Vec<InstalledBrowser> {
    platform::installed_browsers()
}

/// Firefox-family browser app ids that are running on the accessibility bus
/// but can't expose an address bar yet (opened before "Read sites in Firefox
/// and Zen" was switched on in Linux). Empty on platforms without the AT-SPI
/// reader.
#[must_use]
pub fn browsers_needing_restart(browsers: &[InstalledBrowser]) -> Vec<String> {
    platform::browsers_needing_restart(browsers)
}

#[cfg(target_os = "macos")]
#[path = "browsers_macos.rs"]
mod platform;
#[cfg(target_os = "linux")]
#[path = "browsers_linux.rs"]
mod platform;
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
#[path = "browsers_other.rs"]
mod platform;

/// A classified app bundle before the icon is rendered.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BrowserBundle {
    pub app_id: String,
    pub name: String,
    pub kind: BrowserKind,
    pub path: PathBuf,
}

#[cfg(any(target_os = "macos", test))]
fn plist_string(dict: &plist::Dictionary, key: &str) -> Option<String> {
    dict.get(key)
        .and_then(plist::Value::as_string)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

/// Reads an app bundle's identifier and display name from `Info.plist`
/// without launching it. The name falls back to `CFBundleName` and then the
/// bundle file name.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn bundle_identity(bundle: &Path) -> Option<(String, String)> {
    let info = bundle.join("Contents/Info.plist");
    let metadata = std::fs::metadata(&info).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_INFO_PLIST_BYTES {
        return None;
    }
    let file = std::fs::File::open(&info).ok()?;
    let value = plist::Value::from_reader(std::io::BufReader::new(file)).ok()?;
    let dict = value.as_dictionary()?;
    let app_id = plist_string(dict, "CFBundleIdentifier")?;
    let name = plist_string(dict, "CFBundleDisplayName")
        .or_else(|| plist_string(dict, "CFBundleName"))
        .or_else(|| bundle.file_stem().and_then(|stem| stem.to_str()).map(str::to_owned))?;
    Some((app_id, name))
}

/// Classifies one app bundle as a browser, using the same bundle inspection
/// and known-id table as the activity watcher. Electron shells and other
/// https handlers are dropped.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn bundle_browser(bundle: &Path) -> Option<BrowserBundle> {
    let (app_id, name) = bundle_identity(bundle)?;
    let kind = browser_kind_from_bundle(bundle).or_else(|| browser_kind(&app_id))?;
    Some(BrowserBundle { app_id, name, kind, path: bundle.to_path_buf() })
}

#[cfg(any(target_os = "macos", test))]
fn browser_path_excluded(path: &Path) -> bool {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    lower.contains("/library/caches/")
        || lower.contains("/apptranslocation/")
        || lower.contains("ms-playwright")
}

#[cfg(any(target_os = "macos", test))]
fn app_path_rank(path: &Path) -> u8 {
    let path = path.to_string_lossy();
    if path.starts_with("/Applications/") {
        2
    } else if path.starts_with("/System/Applications/")
        || path.starts_with("/System/Volumes/Preboot/Cryptexes/App/System/Applications/")
    {
        1
    } else {
        0
    }
}

/// Dedupes classified bundles case-insensitively by bundle id, preferring a
/// copy in `/Applications` (then `/System/Applications`), sorts by name and
/// caps the result.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn dedupe_browser_bundles(candidates: Vec<BrowserBundle>) -> Vec<BrowserBundle> {
    let mut by_id: HashMap<String, BrowserBundle> = HashMap::new();
    for candidate in candidates.into_iter().take(MAX_BROWSER_CANDIDATES) {
        let key = candidate.app_id.to_ascii_lowercase();
        match by_id.get(&key) {
            Some(existing) if app_path_rank(&existing.path) >= app_path_rank(&candidate.path) => {}
            _ => {
                by_id.insert(key, candidate);
            }
        }
    }
    let mut list: Vec<BrowserBundle> = by_id.into_values().collect();
    list.sort_by(|a, b| {
        a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()).then_with(|| a.app_id.cmp(&b.app_id))
    });
    list.truncate(MAX_INSTALLED_BROWSERS);
    list
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Default, PartialEq, Eq)]
struct DesktopEntry {
    name: Option<String>,
    startup_wm_class: Option<String>,
    mime_types: Vec<String>,
    icon: Option<String>,
    exec: Option<String>,
    entry_type: Option<String>,
    hidden: bool,
    no_display: bool,
}

/// Parses the `[Desktop Entry]` group of a `.desktop` file. Localised keys
/// (`Name[fr]`) are ignored; only plain keys are read.
#[cfg(any(target_os = "linux", test))]
fn parse_desktop_entry(text: &str) -> DesktopEntry {
    let mut entry = DesktopEntry::default();
    let mut in_main = false;
    let mut seen_main = false;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_main = line == "[Desktop Entry]";
            if in_main {
                if seen_main {
                    break;
                }
                seen_main = true;
            }
            continue;
        }
        if !in_main {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        match key {
            "Name" if entry.name.is_none() => {
                if !value.is_empty() {
                    entry.name = Some(value.to_owned());
                }
            }
            "StartupWMClass" if entry.startup_wm_class.is_none() && !value.is_empty() => {
                entry.startup_wm_class = Some(value.to_owned());
            }
            "MimeType" => {
                entry.mime_types = value
                    .split(';')
                    .map(str::trim)
                    .filter(|item| !item.is_empty())
                    .map(str::to_ascii_lowercase)
                    .collect();
            }
            "Icon" if entry.icon.is_none() && !value.is_empty() => {
                entry.icon = Some(value.to_owned());
            }
            "Exec" if entry.exec.is_none() && !value.is_empty() => {
                entry.exec = Some(value.to_owned());
            }
            "Type" if entry.entry_type.is_none() && !value.is_empty() => {
                entry.entry_type = Some(value.to_ascii_lowercase());
            }
            "Hidden" => entry.hidden = value.eq_ignore_ascii_case("true"),
            "NoDisplay" => entry.no_display = value.eq_ignore_ascii_case("true"),
            _ => {}
        }
    }
    entry
}

#[cfg(any(target_os = "linux", test))]
fn desktop_entry_is_browser(entry: &DesktopEntry) -> bool {
    if entry.hidden || entry.no_display {
        return false;
    }
    if entry.entry_type.as_deref().is_some_and(|kind| kind != "application") {
        return false;
    }
    entry.mime_types.iter().any(|mime| mime == "x-scheme-handler/https" || mime == "x-scheme-handler/http")
}

#[cfg(any(target_os = "linux", test))]
fn split_exec_tokens(exec: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;
    let mut chars = exec.chars().peekable();
    while let Some(ch) = chars.next() {
        match quote {
            Some(active) => {
                if ch == active {
                    quote = None;
                } else if ch == '\\' && active == '"' {
                    if let Some(next) = chars.next() {
                        current.push(next);
                    }
                } else {
                    current.push(ch);
                }
            }
            None => {
                if ch == '"' || ch == '\'' {
                    quote = Some(ch);
                    started = true;
                } else if ch.is_whitespace() {
                    if started || !current.is_empty() {
                        tokens.push(std::mem::take(&mut current));
                        started = false;
                    }
                } else if ch == '\\' {
                    if let Some(next) = chars.next() {
                        current.push(next);
                        started = true;
                    }
                } else {
                    current.push(ch);
                    started = true;
                }
            }
        }
    }
    if started || !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

#[cfg(any(target_os = "linux", test))]
fn is_env_assignment(token: &str) -> bool {
    let Some((name, _)) = token.split_once('=') else {
        return false;
    };
    !name.is_empty()
        && name.chars().next().is_some_and(|ch| ch.is_ascii_alphabetic() || ch == '_')
        && name.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

#[cfg(any(target_os = "linux", test))]
fn token_basename(token: &str) -> Option<String> {
    let name = token.rsplit('/').next().unwrap_or(token).trim_matches(['"', '\'']);
    (!name.is_empty()).then(|| name.to_ascii_lowercase())
}

/// Candidate program names from `Exec`, in the order they are most likely to
/// match the X11 `WM_CLASS` the watcher records. Quoted tokens are handled, as
/// are `env VAR=... cmd`, Snap wrappers and Flatpak's `--command=`.
#[cfg(any(target_os = "linux", test))]
fn exec_program_candidates(exec: &str) -> Vec<String> {
    let tokens = split_exec_tokens(exec);
    let mut candidates = Vec::new();
    let mut program_index = 0;
    while program_index < tokens.len() {
        let token = &tokens[program_index];
        if token == "env" || is_env_assignment(token) {
            program_index += 1;
        } else {
            break;
        }
    }
    let mut flatpak = false;
    if let Some(program) = tokens.get(program_index)
        && let Some(name) = token_basename(program)
    {
        if name == "flatpak" {
            flatpak = true;
        } else {
            candidates.push(name);
        }
    }
    for token in &tokens {
        if let Some(value) = token.strip_prefix("--command=")
            && let Some(name) = token_basename(value)
        {
            candidates.push(name);
        }
    }
    if flatpak
        && let Some(last) = tokens.iter().rev().find(|token| {
            !token.starts_with('-')
                && !token.contains('%')
                && !is_env_assignment(token)
                && Some(token.as_str()) != tokens.get(program_index).map(String::as_str)
        })
        && let Some(name) = token_basename(last)
    {
        candidates.push(name);
    }
    let mut expanded = Vec::new();
    for candidate in candidates {
        if !expanded.contains(&candidate) {
            expanded.push(candidate.clone());
        }
        if let Some((_, short)) = candidate.rsplit_once('.')
            && browser_kind(short).is_some()
            && !expanded.iter().any(|existing| existing == short)
        {
            expanded.push(short.to_owned());
        }
    }
    expanded
}

/// The app id the X11 watcher would report: `StartupWMClass` first, then the
/// program name from `Exec` (including Flatpak's `--command=` and reverse-DNS
/// short names), then the desktop file id, accepted only when it is one of
/// the exact browser names in `activity.rs`.
#[cfg(any(target_os = "linux", test))]
fn desktop_browser_identity(file_name: &str, entry: &DesktopEntry) -> Option<(String, BrowserKind)> {
    let stem = file_name.strip_suffix(".desktop").unwrap_or(file_name).to_ascii_lowercase();
    let mut candidates: Vec<String> = Vec::new();
    if let Some(wm_class) = entry.startup_wm_class.as_deref() {
        let candidate = wm_class.trim().to_ascii_lowercase();
        if !candidate.is_empty() {
            candidates.push(candidate);
        }
    }
    if let Some(exec) = entry.exec.as_deref() {
        candidates.extend(exec_program_candidates(exec));
    }
    if !stem.is_empty() {
        candidates.push(stem.clone());
        if let Some((_, short)) = stem.rsplit_once('.')
            && browser_kind(short).is_some()
        {
            candidates.push(short.to_owned());
        }
    }
    for candidate in candidates {
        if let Some(kind) = browser_kind(&candidate) {
            return Some((candidate, kind));
        }
    }
    None
}

#[cfg(any(target_os = "linux", test))]
fn read_png_if_valid(path: &Path) -> Option<Vec<u8>> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() < 8 || metadata.len() > MAX_ICON_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    bytes.starts_with(b"\x89PNG\r\n\x1a\n").then_some(bytes)
}

/// Resolves a `.desktop` `Icon` value to PNG bytes when the icon theme has a
/// PNG for it. SVG, XPM and missing icons return `None`. Only fixed theme and
/// size paths plus `pixmaps` are checked, with no directory walking.
#[cfg(any(target_os = "linux", test))]
fn resolve_desktop_icon(icon: Option<&str>, icon_bases: &[PathBuf]) -> Option<Vec<u8>> {
    let icon = icon?.trim();
    if icon.is_empty() {
        return None;
    }
    let lower = icon.to_ascii_lowercase();
    if lower.ends_with(".svg") || lower.ends_with(".svgz") || lower.ends_with(".xpm") {
        return None;
    }
    if icon.starts_with('/') {
        let path = Path::new(icon);
        if path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| !ext.eq_ignore_ascii_case("png")) {
            return None;
        }
        if lower.ends_with(".png") {
            return read_png_if_valid(path);
        }
        return read_png_if_valid(&PathBuf::from(format!("{icon}.png")));
    }
    let name = if lower.ends_with(".png") { &icon[..icon.len() - 4] } else { icon };
    if name.is_empty() || name.contains('/') || name.contains("..") {
        return None;
    }
    let file = format!("{name}.png");
    for base in icon_bases {
        if let Some(bytes) = read_png_if_valid(&base.join(&file)) {
            return Some(bytes);
        }
        for theme in ICON_THEMES {
            for size in ICON_SIZES {
                let path = base.join(theme).join(size).join("apps").join(&file);
                if let Some(bytes) = read_png_if_valid(&path) {
                    return Some(bytes);
                }
            }
        }
    }
    None
}

/// Scans the given application directories (not recursive) for `.desktop`
/// files that handle `https` and classify as browsers.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn discover_linux_browsers(
    application_dirs: &[PathBuf],
    icon_bases: &[PathBuf],
) -> Vec<InstalledBrowser> {
    // Desktop file ids are shadowed by directory precedence: the first
    // directory in XDG order wins, even when its entry is Hidden=true.
    let mut seen_desktop_ids = HashSet::new();
    let mut by_id: HashMap<String, InstalledBrowser> = HashMap::new();
    'dirs: for dir in application_dirs {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        let mut files: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("desktop"))
            })
            .collect();
        files.sort();
        for file in files {
            let Some(file_name) = file.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if !seen_desktop_ids.insert(file_name.to_ascii_lowercase()) {
                continue;
            }
            let Ok(metadata) = std::fs::metadata(&file) else {
                continue;
            };
            if !metadata.is_file() || metadata.len() > MAX_DESKTOP_BYTES {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&file) else {
                continue;
            };
            let entry = parse_desktop_entry(&text);
            if !desktop_entry_is_browser(&entry) {
                continue;
            }
            let Some((app_id, kind)) = desktop_browser_identity(file_name, &entry) else {
                continue;
            };
            let key = app_id.to_ascii_lowercase();
            if by_id.contains_key(&key) {
                continue;
            }
            if by_id.len() >= MAX_INSTALLED_BROWSERS {
                break 'dirs;
            }
            let name =
                entry.name.clone().filter(|name| !name.trim().is_empty()).unwrap_or_else(|| app_id.clone());
            let icon_png = resolve_desktop_icon(entry.icon.as_deref(), icon_bases);
            by_id.insert(key, InstalledBrowser { app_id, name, kind, icon_png, path: file });
        }
    }
    let mut list: Vec<InstalledBrowser> = by_id.into_values().collect();
    list.sort_by(|a, b| {
        a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()).then_with(|| a.app_id.cmp(&b.app_id))
    });
    list
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn temp_dir(name: &str) -> PathBuf {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "quay-browsers-{name}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("fixture dir");
        dir
    }

    const PIXEL_PNG: &[u8] = b"\x89PNG\r\n\x1a\nstub";

    fn write_file(path: &Path, contents: &[u8]) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("parent dir");
        }
        std::fs::write(path, contents).expect("fixture file");
    }

    fn make_bundle(root: &Path, name: &str, bundle_id: &str, display_name: Option<&str>) -> PathBuf {
        let bundle = root.join(format!("{name}.app"));
        let display = display_name
            .map(|value| format!("<key>CFBundleDisplayName</key><string>{value}</string>"))
            .unwrap_or_default();
        write_file(
            &bundle.join("Contents/Info.plist"),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\"><dict>\
                 <key>CFBundleIdentifier</key><string>{bundle_id}</string>{display}\
                 <key>CFBundleName</key><string>{name}</string></dict></plist>"
            )
            .as_bytes(),
        );
        bundle
    }

    #[test]
    fn bundle_classification_keeps_browsers_and_drops_electron_and_other_https_handlers() {
        let root = temp_dir("bundles");
        let chromium = make_bundle(&root, "Surf", "com.example.Surf", Some("Surf Browser"));
        write_file(&chromium.join("Contents/Frameworks/Surf Framework.framework/Helpers/x"), b"");
        write_file(&chromium.join("Contents/Frameworks/Surf Framework.framework/Libraries/x"), b"");
        let surf = bundle_browser(&chromium).expect("chromium bundle");
        assert_eq!(surf.app_id, "com.example.Surf");
        assert_eq!(surf.name, "Surf Browser");
        assert_eq!(surf.kind, BrowserKind::Chromium);

        let electron = make_bundle(&root, "Chat", "com.example.Chat", Some("Chat"));
        write_file(&electron.join("Contents/Frameworks/Electron Framework.framework/Helpers/x"), b"");
        write_file(&electron.join("Contents/Frameworks/Electron Framework.framework/Libraries/x"), b"");
        assert_eq!(bundle_browser(&electron), None, "Electron https handlers are not browsers");

        let safari = make_bundle(&root, "Safari", "com.apple.Safari", Some("Safari"));
        assert_eq!(bundle_browser(&safari).map(|b| b.kind), Some(BrowserKind::Safari));

        let firefox = make_bundle(&root, "Firefox", "org.mozilla.firefox", None);
        write_file(&firefox.join("Contents/MacOS/XUL"), b"stub");
        let firefox = bundle_browser(&firefox).expect("firefox bundle");
        assert_eq!(firefox.kind, BrowserKind::Firefox);
        assert_eq!(firefox.name, "Firefox", "falls back to CFBundleName");

        let thunderbird = make_bundle(&root, "Thunderbird", "org.mozilla.thunderbird", None);
        write_file(&thunderbird.join("Contents/MacOS/XUL"), b"stub");
        assert_eq!(bundle_browser(&thunderbird), None);

        let ladybird = make_bundle(&root, "Ladybird", "org.ladybird.Ladybird", None);
        assert_eq!(bundle_browser(&ladybird).map(|b| b.kind), Some(BrowserKind::Ladybird));

        let webkit = make_bundle(&root, "Orion", "com.kagi.kagimacOS", None);
        write_file(&webkit.join("Contents/Frameworks/WebKit.framework/x"), b"");
        let webkit = bundle_browser(&webkit).expect("webKit bundle");
        assert_eq!(webkit.kind, BrowserKind::WebKit);
        assert_eq!(webkit.name, "Orion");

        let plain = make_bundle(&root, "Plain", "com.example.Plain", Some("Plain"));
        assert_eq!(bundle_browser(&plain), None);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn dedupe_prefers_applications_sorts_by_name_and_caps_the_list() {
        let root = temp_dir("dedupe");
        let mut candidates = vec![
            BrowserBundle {
                app_id: "com.google.Chrome".into(),
                name: "Google Chrome".into(),
                kind: BrowserKind::Chromium,
                path: PathBuf::from("/Users/sam/Applications/Google Chrome.app"),
            },
            BrowserBundle {
                app_id: "com.google.chrome".into(),
                name: "Google Chrome".into(),
                kind: BrowserKind::Chromium,
                path: PathBuf::from("/Applications/Google Chrome.app"),
            },
            BrowserBundle {
                app_id: "com.apple.Safari".into(),
                name: "Safari".into(),
                kind: BrowserKind::Safari,
                path: PathBuf::from("/System/Applications/Safari.app"),
            },
            BrowserBundle {
                app_id: "net.imput.helium".into(),
                name: "Helium".into(),
                kind: BrowserKind::Chromium,
                path: PathBuf::from("/Applications/Helium.app"),
            },
        ];
        for index in 0..(MAX_INSTALLED_BROWSERS + 10) {
            candidates.push(BrowserBundle {
                app_id: format!("com.example.browser{index}"),
                name: format!("Zed {index:02}"),
                kind: BrowserKind::Chromium,
                path: PathBuf::from(format!("/Applications/Zed {index}.app")),
            });
        }
        let deduped = dedupe_browser_bundles(candidates);
        assert_eq!(deduped.len(), MAX_INSTALLED_BROWSERS);
        assert_eq!(deduped[0].name, "Google Chrome");
        assert_eq!(deduped[1].name, "Helium");
        assert_eq!(deduped[2].name, "Safari");
        let chrome: Vec<_> =
            deduped.iter().filter(|b| b.app_id.eq_ignore_ascii_case("com.google.chrome")).collect();
        assert_eq!(chrome.len(), 1);
        assert_eq!(chrome[0].path, PathBuf::from("/Applications/Google Chrome.app"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn desktop_entries_classify_browsers_by_mime_type_and_exact_wm_class() {
        let root = temp_dir("desktop");
        let apps = root.join("applications");
        let icons = root.join("icons");
        write_file(
            &apps.join("google-chrome.desktop"),
            b"[Desktop Entry]\nType=Application\nName=Google Chrome\nExec=/opt/google/chrome/chrome %U\nIcon=google-chrome\nStartupWMClass=Google-chrome\nMimeType=text/html;x-scheme-handler/http;x-scheme-handler/https;\n",
        );
        write_file(
            &apps.join("firefox.desktop"),
            b"[Desktop Entry]\nType=Application\nName=Firefox\nExec=/usr/bin/firefox %u\nIcon=firefox\nMimeType=text/html;x-scheme-handler/https\n",
        );
        write_file(
            &apps.join("firefox_firefox.desktop"),
            b"[Desktop Entry]\nType=Application\nName=Firefox Snap\nExec=env BAMF_DESKTOP_FILE_HINT=/var/lib/snapd/desktop/applications/firefox_firefox.desktop /snap/bin/firefox %u\nIcon=firefox\nMimeType=x-scheme-handler/https;\n",
        );
        write_file(
            &apps.join("slack.desktop"),
            b"[Desktop Entry]\nType=Application\nName=Slack\nExec=/opt/Slack/slack %U\nIcon=slack\nStartupWMClass=Slack\nMimeType=x-scheme-handler/http;x-scheme-handler/https;\n",
        );
        write_file(
            &apps.join("gimp.desktop"),
            b"[Desktop Entry]\nType=Application\nName=GIMP\nExec=gimp %U\nIcon=gimp\nMimeType=image/png;\n",
        );
        write_file(
            &apps.join("hidden-browser.desktop"),
            b"[Desktop Entry]\nType=Application\nName=Hidden Chrome\nExec=google-chrome\nStartupWMClass=google-chrome\nHidden=true\nMimeType=x-scheme-handler/https;\n",
        );
        write_file(
            &apps.join("no-display.desktop"),
            b"[Desktop Entry]\nType=Application\nName=No Display\nExec=brave-browser\nStartupWMClass=brave-browser\nNoDisplay=true\nMimeType=x-scheme-handler/https;\n",
        );
        write_file(
            &apps.join("http-only.desktop"),
            b"[Desktop Entry]\nType=Application\nName=Opera\nExec=\"/usr/bin/opera\" --user-data-dir=\"/tmp/a b\" %U\nIcon=opera\nMimeType=x-scheme-handler/http;\n",
        );
        write_file(&icons.join("hicolor/64x64/apps/google-chrome.png"), PIXEL_PNG);
        write_file(&icons.join("hicolor/64x64/apps/firefox.svg"), b"<svg/>");
        write_file(&root.join("pixmaps/firefox.svg"), b"<svg/>");

        let browsers = discover_linux_browsers(std::slice::from_ref(&apps), std::slice::from_ref(&icons));
        let names: Vec<&str> = browsers.iter().map(|b| b.name.as_str()).collect();
        assert_eq!(names, vec!["Firefox", "Google Chrome", "Opera"], "browsers: {browsers:?}");
        let chrome = browsers.iter().find(|b| b.name == "Google Chrome").expect("chrome");
        assert_eq!(chrome.app_id, "google-chrome");
        assert_eq!(chrome.kind, BrowserKind::Chromium);
        assert_eq!(chrome.icon_png.as_deref(), Some(PIXEL_PNG));
        assert_eq!(chrome.path, apps.join("google-chrome.desktop"));
        let firefox = browsers.iter().find(|b| b.name == "Firefox").expect("firefox");
        assert_eq!(firefox.app_id, "firefox");
        assert_eq!(firefox.kind, BrowserKind::Firefox);
        assert_eq!(firefox.icon_png, None, "SVG icons are not returned");
        let opera = browsers.iter().find(|b| b.name == "Opera").expect("opera");
        assert_eq!(opera.app_id, "opera", "quoted Exec tokens and http handlers are accepted");
        // The Snap entry resolves to the same WM_CLASS (`firefox`) and is deduped.
        assert_eq!(browsers.iter().filter(|b| b.app_id == "firefox").count(), 1);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn flatpak_desktop_entries_use_the_wm_class_the_watcher_records() {
        let root = temp_dir("flatpak");
        let apps = root.join("applications");
        write_file(
            &apps.join("org.mozilla.firefox.desktop"),
            b"[Desktop Entry]\nType=Application\nName=Firefox\nExec=/usr/bin/flatpak run --branch=stable --arch=x86_64 --command=firefox org.mozilla.firefox %u\nIcon=org.mozilla.firefox\nMimeType=x-scheme-handler/https;\n",
        );
        let browsers = discover_linux_browsers(std::slice::from_ref(&apps), &[]);
        assert_eq!(browsers.len(), 1, "browsers: {browsers:?}");
        assert_eq!(browsers[0].app_id, "firefox", "must match the X11 WM_CLASS app id the watcher emits");
        assert_eq!(browsers[0].kind, BrowserKind::Firefox);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn linux_desktop_ids_are_shadowed_by_directory_precedence() {
        let root = temp_dir("shadow");
        let user = root.join("user/applications");
        let system = root.join("system/applications");
        write_file(
            &user.join("google-chrome.desktop"),
            b"[Desktop Entry]\nType=Application\nName=Google Chrome\nHidden=true\nMimeType=x-scheme-handler/https;\n",
        );
        write_file(
            &system.join("google-chrome.desktop"),
            b"[Desktop Entry]\nType=Application\nName=Google Chrome System\nExec=/opt/google/chrome/chrome %U\nStartupWMClass=Google-chrome\nMimeType=x-scheme-handler/https;\n",
        );
        write_file(
            &user.join("brave-browser.desktop"),
            b"[Desktop Entry]\nType=Application\nName=Brave User\nExec=/usr/bin/brave-browser %U\nMimeType=x-scheme-handler/https;\n",
        );
        write_file(
            &system.join("brave-browser.desktop"),
            b"[Desktop Entry]\nType=Application\nName=Brave System\nExec=/usr/bin/brave-browser %U\nMimeType=x-scheme-handler/https;\n",
        );
        let browsers = discover_linux_browsers(&[user, system], &[]);
        assert_eq!(browsers.len(), 1, "browsers: {browsers:?}");
        assert_eq!(browsers[0].name, "Brave User");
        assert_eq!(browsers[0].app_id, "brave-browser");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn linux_cap_counts_only_classified_browser_candidates() {
        let root = temp_dir("linux-cap");
        let apps = root.join("applications");
        for index in 0..(MAX_BROWSER_CANDIDATES + 10) {
            write_file(
                &apps.join(format!("aaa-helper-{index:03}.desktop")),
                b"[Desktop Entry]\nType=Application\nName=Helper\nExec=helper\nMimeType=text/plain;\n",
            );
        }
        write_file(
            &apps.join("zzz-google-chrome.desktop"),
            b"[Desktop Entry]\nType=Application\nName=Google Chrome\nExec=/opt/google/chrome/chrome %U\nStartupWMClass=Google-chrome\nMimeType=x-scheme-handler/https;\n",
        );
        let browsers = discover_linux_browsers(std::slice::from_ref(&apps), &[]);
        assert_eq!(browsers.len(), 1, "non-browser desktop files must not hit the cap: {browsers:?}");
        assert_eq!(browsers[0].app_id, "google-chrome");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn macos_paths_exclude_caches_translocation_and_playwright_and_rank_cryptex_as_system() {
        assert!(browser_path_excluded(Path::new(
            "/Users/sam/Library/Caches/ms-playwright/chromium-1254/chrome-mac-arm64/Google Chrome for Testing.app"
        )));
        assert!(browser_path_excluded(Path::new(
            "/private/var/folders/xx/AppTranslocation/ABC/d/Helium.app"
        )));
        assert!(browser_path_excluded(Path::new("/Users/sam/Library/Caches/com.example/Browser.app")));
        assert!(!browser_path_excluded(Path::new("/Applications/Helium.app")));
        assert_eq!(
            app_path_rank(Path::new("/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app")),
            app_path_rank(Path::new("/System/Applications/Safari.app"))
        );
        assert!(
            app_path_rank(Path::new("/Applications/Helium.app"))
                > app_path_rank(Path::new("/System/Applications/Safari.app"))
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "read-only live discovery of browsers installed on this Mac"]
    fn real_macos_discovery_lists_installed_browsers_and_icons() {
        let browsers = installed_browsers();
        assert!(!browsers.is_empty(), "expected at least one installed browser");
        for browser in &browsers {
            let icon_bytes = browser.icon_png.as_ref().map(Vec::len).unwrap_or(0);
            if let Some(png) = browser.icon_png.as_ref() {
                assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
                assert!(png.len() > 24, "icon PNG is truncated");
                let width = u32::from_be_bytes([png[16], png[17], png[18], png[19]]);
                let height = u32::from_be_bytes([png[20], png[21], png[22], png[23]]);
                assert_eq!((width, height), (64, 64), "icon must be 64x64 for 32px at 2x");
            }
            eprintln!(
                "browser: name={:?} id={:?} kind={:?} icon_bytes={} path={}",
                browser.name,
                browser.app_id,
                browser.kind,
                icon_bytes,
                browser.path.display()
            );
        }
    }

    #[test]
    fn desktop_icon_resolution_handles_pixmaps_absolute_paths_and_missing_icons() {
        let root = temp_dir("icons");
        let theme_icon = root.join("icons/hicolor/48x48/apps/brave.png");
        write_file(&theme_icon, PIXEL_PNG);
        let absolute = root.join("custom-icon.png");
        write_file(&absolute, PIXEL_PNG);
        let bases = vec![root.join("icons"), root.join("pixmaps")];
        assert_eq!(resolve_desktop_icon(Some("brave"), &bases), Some(PIXEL_PNG.to_vec()));
        assert_eq!(
            resolve_desktop_icon(Some(absolute.to_str().expect("utf8 path")), &bases),
            Some(PIXEL_PNG.to_vec())
        );
        assert_eq!(resolve_desktop_icon(Some("missing"), &bases), None);
        assert_eq!(resolve_desktop_icon(Some("brave.svg"), &bases), None);
        assert_eq!(resolve_desktop_icon(Some("../brave"), &bases), None);
        assert_eq!(resolve_desktop_icon(None, &bases), None);
        let _ = std::fs::remove_dir_all(&root);
    }
}
