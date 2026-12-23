//! Platform-neutral activity tracking: frontmost app, window titles, page
//! URLs and sites, idle time and sleep/session suspension.
//!
//! macOS is implemented in `activity_macos.rs` (Accessibility API for titles
//! and browser URLs) and Linux X11 in `activity_linux.rs` (`_NET_ACTIVE_WINDOW`,
//! window properties and title-derived sites). Other platforms use a stub.
//! Site helpers below are shared so Linux derives a site from a window title
//! without inventing a URL. Browser-family detection combines known app ids /
//! Linux WM_CLASS heuristics with read-only bundle inspection (`BrowserKindCache`).

use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

/// Whether the OS lets Quay read window titles and browser pages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccessibilityPermission {
    Allowed,
    NotAllowed,
    Unsupported,
}

/// Why recording paused at the OS level.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum PauseReason {
    Sleep,
    ScreensAsleep,
    SessionInactive,
}

/// How shortcut combinations are written on the current platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShortcutStyle {
    /// Symbol glyphs, as used on macOS (`⌥⌘T`).
    Symbols,
    /// Words joined with `+`, as used on Linux and Windows (`Ctrl+Alt+T`).
    Words,
}

impl ShortcutStyle {
    #[must_use]
    pub fn current() -> Self {
        if cfg!(target_os = "macos") { Self::Symbols } else { Self::Words }
    }

    /// Default shortcut for toggling on-demand recording.
    #[must_use]
    pub fn default_activity_shortcut(self) -> &'static str {
        match self {
            Self::Symbols => "⌥⌘T",
            Self::Words => "Ctrl+Alt+T",
        }
    }

    /// Formats a shortcut in this style. `key` is the key label, such as `T`.
    #[must_use]
    pub fn format_activity_shortcut(
        self,
        ctrl: bool,
        alt: bool,
        shift: bool,
        meta: bool,
        key: &str,
    ) -> String {
        match self {
            Self::Symbols => {
                let mut out = String::new();
                if ctrl {
                    out.push('⌃');
                }
                if alt {
                    out.push('⌥');
                }
                if shift {
                    out.push('⇧');
                }
                if meta {
                    out.push('⌘');
                }
                out.push_str(key);
                out
            }
            Self::Words => {
                let mut parts: Vec<String> = Vec::new();
                if ctrl {
                    parts.push("Ctrl".into());
                }
                if alt {
                    parts.push("Alt".into());
                }
                if shift {
                    parts.push("Shift".into());
                }
                if meta {
                    parts.push("Super".into());
                }
                parts.push(key.to_owned());
                parts.join("+")
            }
        }
    }
}

/// The frontmost application.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppInfo {
    /// Bundle identifier on macOS; falls back to the app name when missing.
    pub app_id: String,
    pub app_name: String,
    pub pid: i32,
}

/// Canonical app id used for Quay's own windows on Linux (matching the Tauri
/// identifier; Linux notes it with WM_CLASS/`/proc/<pid>/exe`).
pub const QUAY_APP_ID: &str = "app.quay.desktop";

/// Candidate WM_CLASS names for Quay itself: the Tauri/GTK app id, the
/// executable name GTK uses by default (Tauri's `enableGTKAppId` defaults to
/// false, so GTK derives the program name from argv[0]), and this executable.
#[must_use]
pub fn quay_self_names() -> Vec<String> {
    let mut names = vec![QUAY_APP_ID.to_owned(), "quay".into(), "quay-app".into(), "quaydev".into()];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(name) = exe.file_name().and_then(|value| value.to_str()) {
            names.push(name.to_ascii_lowercase());
        }
        if let Some(stem) = exe.file_stem().and_then(|value| value.to_str()) {
            names.push(stem.to_ascii_lowercase());
        }
    }
    if let Some(arg0) = std::env::args_os().next()
        && let Some(name) = std::path::Path::new(&arg0).file_name().and_then(|value| value.to_str())
    {
        names.push(name.to_ascii_lowercase());
    }
    names.sort();
    names.dedup();
    names
}

/// Whether an X11 WM_CLASS instance/class names Quay itself.
#[must_use]
pub fn quay_class_matches(instance: &str, class: &str, names: &[String]) -> bool {
    let instance = instance.trim().to_ascii_lowercase();
    let class = class.trim().to_ascii_lowercase();
    names.iter().any(|name| {
        let name = name.trim().to_ascii_lowercase();
        !name.is_empty() && (instance == name || class == name)
    })
}

/// A browser's current page, read locally without Apple Events.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrowserPage {
    /// Full page URL when the browser exposes it (never for private windows
    /// or Linux titles). Only http(s) pages are recorded.
    pub url: Option<String>,
    /// Page host/domain, e.g. `docs.google.com` (never for private windows).
    pub site: Option<String>,
}

/// Browser families whose pages Quay knows how to look for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserKind {
    /// Safari exposes its address field or web area URL through the native
    /// Accessibility tree without extra enabling attributes.
    Safari,
    /// Chromium-family browsers (Chrome, Chromium, Arc, Edge, Brave, Vivaldi,
    /// Opera, Helium and other Chromium bundles) expose AXURL on the window's
    /// top group or their native toolbar/omnibox. Electron-framework builds
    /// may need `AXManualAccessibility` for their views tree.
    Chromium,
    /// Firefox-family (Gecko/XUL) browsers: Firefox, Zen, LibreWolf, Floorp,
    /// Waterfox and similar bundles.
    Firefox,
    /// Other browsers bundling WebKit.framework (for example Orion).
    WebKit,
    /// Ladybird, detected by bundle id/name, read through AXURL or its toolbar
    /// address field where the Qt accessibility tree exposes one.
    Ladybird,
}

/// Changes reported by the platform watcher.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ActivityEvent {
    /// The frontmost application changed.
    AppChanged(AppInfo),
    /// The focused window's title changed for the active app (empty when unknown).
    TitleChanged { app_id: String, title: String },
    /// Atomic browser update: title and page resolved together before
    /// emitting, so a new span never inherits the previous page's URL/site.
    BrowserSnapshot {
        app_id: String,
        title: String,
        page: Option<BrowserPage>,
        /// A private/incognito window was detected: record no title, URL or
        /// site for it (the span is stored as the browser app only).
        private: bool,
        /// Set when details arrive late for a page already showing: the Unix
        /// time in milliseconds it appeared, from which they apply.
        late_since_ms: Option<i64>,
    },
    /// The active browser's page URL/site was read, cleared, or is unavailable
    /// (private window or a browser that doesn't expose it). Older platform
    /// paths and tests use this; new browser watchers emit BrowserSnapshot.
    PageChanged { app_id: String, page: Option<BrowserPage> },
    /// No active window (Linux/X11); close the open span.
    NoActiveWindow,
    /// The platform watcher failed after starting (for example a panic).
    WatcherFailed { message: String },
    /// The machine is going to sleep, screens went off, or the session resigned.
    Paused(PauseReason),
    /// The given pause reason ended (wake for sleep, screens awake, session active).
    Resumed(PauseReason),
}

/// Receives watcher events. Must not block for long; the recorder only does a
/// non-blocking send.
pub type EventHandler = Box<dyn Fn(ActivityEvent) + Send + Sync + 'static>;

/// Result of asking the platform how long the user has been idle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdleState {
    Seconds(u64),
    /// The platform's idle source isn't available on this session (for
    /// example X11 without MIT-SCREEN-SAVER or a Wayland session).
    Unavailable,
    /// A temporary failure reading the idle source; the pause still applies
    /// and should be retried.
    TransientError,
}

/// Why the watcher couldn't start.
#[derive(Debug, thiserror::Error)]
pub enum ActivityError {
    #[error("activity tracking isn't supported on this system yet")]
    Unsupported,
    #[error("couldn't start activity tracking: {0}")]
    Failed(String),
}

const FIREFOX_APP_IDS: &[&str] = &[
    "org.mozilla.firefox",
    "org.mozilla.firefoxdeveloperedition",
    "org.mozilla.firefox-esr",
    "org.mozilla.nightly",
    "org.mozilla.waterfox",
    "org.waterfoxproject.waterfox",
    "net.waterfox.waterfox",
    "one.ablaze.floorp",
    "io.librewolf.librewolf",
    "io.github.zen_browser.zen",
    "app.zen-browser.zen",
];

const FIREFOX_WM_CLASS_NAMES: &[&str] = &[
    "firefox",
    "firefox-esr",
    "firefox-nightly",
    "firefox-developer-edition",
    "librewolf",
    "waterfox",
    "waterfox-classic",
    "floorp",
    "zen",
    "zen-browser",
    "tor-browser",
    "torbrowser",
    "icecat",
    "palemoon",
    "basilisk",
    "mullvad-browser",
];

const CHROMIUM_APP_IDS: &[&str] = &[
    "com.google.chrome",
    "com.google.chrome.beta",
    "com.google.chrome.dev",
    "com.google.chrome.canary",
    "org.chromium.chromium",
    "company.thebrowser.browser",
    "company.thebrowser.browser.beta",
    "company.thebrowser.browser.dev",
    "com.microsoft.edgemac",
    "com.microsoft.edgemac.beta",
    "com.microsoft.edgemac.dev",
    "com.microsoft.edgemac.canary",
    "com.brave.browser",
    "com.brave.browser.beta",
    "com.brave.browser.dev",
    "com.brave.browser.nightly",
    "com.vivaldi.vivaldi",
    "com.vivaldi.vivaldi.snapshot",
    "com.operasoftware.opera",
    "com.operasoftware.operagx",
    "com.operasoftware.operanext",
    "net.imput.helium",
];

/// Browser bundle identifiers checked directly with LaunchServices on macOS.
#[cfg(target_os = "macos")]
pub(crate) fn known_browser_app_ids() -> Vec<&'static str> {
    let mut ids = vec![
        "com.apple.Safari",
        "com.apple.SafariTechnologyPreview",
        "com.kagi.kagiMacOS",
        "com.kagi.Orion",
        "org.ladybird.Ladybird",
    ];
    ids.extend_from_slice(CHROMIUM_APP_IDS);
    ids.extend_from_slice(FIREFOX_APP_IDS);
    ids
}

const CHROMIUM_WM_CLASS_NAMES: &[&str] = &[
    "helium",
    "google-chrome",
    "google-chrome-beta",
    "google-chrome-unstable",
    "google-chrome-dev",
    "google-chrome-canary",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "brave-browser",
    "brave-browser-beta",
    "brave-browser-dev",
    "brave-browser-nightly",
    "microsoft-edge",
    "microsoft-edge-beta",
    "microsoft-edge-dev",
    "microsoft-edge-stable",
    "vivaldi",
    "vivaldi-stable",
    "vivaldi-snapshot",
    "opera",
    "opera-beta",
    "opera-developer",
    "opera-stable",
    "thorium",
    "thorium-browser",
    "ungoogled-chromium",
    "iridium",
    "iridium-browser",
];

fn is_excluded_xul_app(app_id: &str) -> bool {
    let id = app_id.trim().to_ascii_lowercase();
    matches!(id.as_str(), "org.mozilla.thunderbird" | "org.mozilla.thunderbird-esr" | "org.mozilla.seamonkey")
        || id.starts_with("org.mozilla.thunderbird.")
}

/// The browser family for a known bundle identifier, app id or Linux
/// WM_CLASS. macOS additionally inspects the app bundle (see
/// `BrowserKindCache`), so Chromium-based browsers not listed here still work.
/// Linux names are exact known names/suffixes: for example `chromium-bsu` (a
/// game) is deliberately not a browser.
#[must_use]
pub fn browser_kind(app_id: &str) -> Option<BrowserKind> {
    let id = app_id.trim().to_ascii_lowercase();
    if id.is_empty() || is_excluded_xul_app(&id) {
        return None;
    }
    if matches!(id.as_str(), "com.apple.safari" | "com.apple.safaritechnologypreview") {
        return Some(BrowserKind::Safari);
    }
    if matches!(id.as_str(), "com.kagi.kagimacos" | "com.kagi.orion" | "orion") {
        return Some(BrowserKind::WebKit);
    }
    if id == "org.ladybird.ladybird" || id == "ladybird" || id.ends_with(".ladybird") {
        return Some(BrowserKind::Ladybird);
    }
    if FIREFOX_APP_IDS.contains(&id.as_str()) || FIREFOX_WM_CLASS_NAMES.contains(&id.as_str()) {
        return Some(BrowserKind::Firefox);
    }
    if CHROMIUM_APP_IDS.contains(&id.as_str())
        || CHROMIUM_WM_CLASS_NAMES.contains(&id.as_str())
        || id.starts_with("com.google.chrome.")
        || id.starts_with("company.thebrowser.")
        || id.starts_with("com.microsoft.edgemac.")
        || id.starts_with("com.brave.browser")
        || id.starts_with("com.vivaldi.vivaldi")
        || id.starts_with("com.operasoftware.opera")
    {
        return Some(BrowserKind::Chromium);
    }
    None
}

fn bundle_info_identifier(bundle: &Path) -> Option<String> {
    let file = std::fs::File::open(bundle.join("Contents/Info.plist")).ok()?;
    let value = plist::Value::from_reader(std::io::BufReader::new(file)).ok()?;
    value.as_dictionary()?.get("CFBundleIdentifier").and_then(plist::Value::as_string).map(str::to_owned)
}

fn bundle_declares_web_url_handlers(bundle: &Path) -> bool {
    let Ok(file) = std::fs::File::open(bundle.join("Contents/Info.plist")) else {
        return false;
    };
    let Ok(value) = plist::Value::from_reader(std::io::BufReader::new(file)) else {
        return false;
    };
    let Some(dictionary) = value.as_dictionary() else {
        return false;
    };
    let Some(types) = dictionary.get("CFBundleURLTypes").and_then(plist::Value::as_array) else {
        return false;
    };
    let mut http = false;
    let mut https = false;
    for url_type in types {
        let Some(fields) = url_type.as_dictionary() else {
            continue;
        };
        let Some(schemes) = fields.get("CFBundleURLSchemes").and_then(plist::Value::as_array) else {
            continue;
        };
        for scheme in schemes {
            match scheme.as_string().map(str::to_ascii_lowercase).as_deref() {
                Some("http") => http = true,
                Some("https") => https = true,
                _ => {}
            }
        }
    }
    http && https
}

/// Inspects an app bundle for browser frameworks without launching it.
/// Chromium-family bundles ship a `<Name> Framework.framework` containing
/// `Helpers` and `Libraries` (Electron and CEF are excluded). Gecko bundles
/// include `Contents/MacOS/XUL`; WebKit-based bundles include
/// `Contents/Frameworks/WebKit.framework` and declare http/https URL handlers
/// in their `Info.plist` (`CFBundleURLTypes`).
#[must_use]
pub fn browser_kind_from_bundle(bundle: &Path) -> Option<BrowserKind> {
    let xul = bundle.join("Contents/MacOS/XUL");
    if xul.is_dir() || xul.is_file() {
        let excluded = bundle_info_identifier(bundle).is_some_and(|id| is_excluded_xul_app(&id));
        return (!excluded).then_some(BrowserKind::Firefox);
    }
    let frameworks = bundle.join("Contents/Frameworks");
    let mut chromium = false;
    let mut webkit = false;
    if let Ok(entries) = std::fs::read_dir(&frameworks) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if name == "WebKit.framework" {
                webkit = true;
                continue;
            }
            if name == "Electron Framework.framework" || name == "Chromium Embedded Framework.framework" {
                continue;
            }
            if name.ends_with(" Framework.framework")
                && path.join("Helpers").is_dir()
                && path.join("Libraries").is_dir()
            {
                chromium = true;
            }
        }
    }
    if chromium {
        Some(BrowserKind::Chromium)
    } else if webkit && bundle_declares_web_url_handlers(bundle) {
        Some(BrowserKind::WebKit)
    } else {
        None
    }
}

fn bundle_is_electron(bundle: &Path) -> bool {
    bundle.join("Contents/Frameworks/Electron Framework.framework").exists()
}

#[derive(Debug, Clone, Copy)]
struct CachedBundle {
    kind: Option<BrowserKind>,
    electron: bool,
}

/// Caches browser and Electron-framework detection per app bundle path so
/// repeated window updates do not rescan the bundle. Computation happens
/// outside the lock; pure bundle inspection lives in `browser_kind_from_bundle`.
#[derive(Debug, Default)]
pub struct BrowserKindCache {
    entries: Mutex<HashMap<PathBuf, CachedBundle>>,
}

impl BrowserKindCache {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Resolves the browser family and whether the bundle is Electron-based.
    #[must_use]
    pub fn resolve_with_electron(
        &self,
        app_id: &str,
        bundle_path: Option<&Path>,
    ) -> (Option<BrowserKind>, bool) {
        let Some(path) = bundle_path.filter(|path| !path.as_os_str().is_empty()) else {
            return (browser_kind(app_id), false);
        };
        {
            let entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(cached) = entries.get(path).copied() {
                return (cached.kind, cached.electron);
            }
        }
        let kind = if is_excluded_xul_app(app_id) {
            None
        } else {
            browser_kind_from_bundle(path).or_else(|| browser_kind(app_id))
        };
        let electron = bundle_is_electron(path);
        let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        entries.insert(path.to_path_buf(), CachedBundle { kind, electron });
        (kind, electron)
    }

    /// Resolves the app's browser family, inspecting and caching its bundle
    /// path when available and falling back to the known app-id table.
    #[must_use]
    pub fn resolve(&self, app_id: &str, bundle_path: Option<&Path>) -> Option<BrowserKind> {
        self.resolve_with_electron(app_id, bundle_path).0
    }
}

/// Localized labels for Chromium's profile/avatar button in an Incognito
/// window (`IDS_AVATAR_BUTTON_INCOGNITO` / `..._TOOLTIP`). Only an AXButton's
/// whole label or a label starting with one of these strings counts; extension
/// and bookmark titles are never scanned for substrings.
const CHROMIUM_PRIVATE_LABELS: &[&str] = &[
    "incognito",
    "incógnito",
    "inkognito",
    "incognitovenster",
    "you're incognito",
    "you're browsing incognito",
    "navigation privée",
    "vous naviguez en mode privé",
    "navigation privada",
    "navegación privada",
    "navegacion privada",
    "estás en modo incógnito",
    "estas en modo incognito",
    "navegação privada",
    "navegacao privada",
    "você está no modo anônimo",
    "você está anônimo",
    "navigazione in incognito",
    "navigazione privata",
    "stai navigando in incognito",
    "privates surfen",
    "privater modus",
    "privates fenster",
    "du bist im inkognito-modus",
    "privénavigatie",
    "je bent incognito",
    "besloten venster",
    "инкогнито",
    "режим инкогнито",
    "シークレット",
    "シークレット ウィンドウ",
    "无痕浏览",
    "無痕瀏覽",
    "隐私浏览",
    "私密浏览",
    "隱私瀏覽",
    "시크릿",
    "시크릿 창",
    "시크릿 모드",
    "비공개",
    "tryb prywatny",
    "okno prywatne",
    "gizli pencere",
    "privat fönster",
    "privat läge",
    "privat vindu",
    "privat modus",
    "yksityinen selaus",
    "anonymní okno",
    "soukromé okno",
    "التصفح المتخفي",
    "تصفح خاص",
    "גלישה בסתר",
    "חלון פרטי",
    "inprivate",
    "inprivate browsing",
    "inprivate window",
    "inprivate mode",
    "private window",
    "new private window",
    "private browsing",
    "private mode",
    "private tab",
    "fenêtre privée",
    "fenetre privee",
    "privates fenster",
    "ventana privada",
    "janela privada",
    "finestra privata",
    "privat fönster",
    "privat vindu",
    "okno prywatne",
    "gizli pencere",
    "privénavigatie",
    "besloten venster",
];

/// Localized whole-title labels and title suffixes for private windows.
/// Firefox on macOS appends " — Private Browsing" (localized
/// `browser-main-private-window-title` from `browser.ftl`); new Incognito tabs
/// use whole labels. Short ambiguous words such as "privat", "prywatne",
/// "gizli", "anonym" and "プライベート" are deliberately absent and matching is
/// whole-title or separator-delimited suffix only, never a substring.
const PRIVATE_TITLE_LABELS: &[&str] = &[
    "incognito",
    "new incognito tab",
    "incognito mode",
    "you're incognito",
    "incognitovenster",
    "incógnito",
    "inkognito",
    "private browsing",
    "private window",
    "new private window",
    "private mode",
    "inprivate",
    "inprivate browsing",
    "inprivate window",
    "navigation privée",
    "fenêtre privée",
    "fenetre privee",
    "navigateur privé",
    "privates surfen",
    "privater modus",
    "privates fenster",
    "navegación privada",
    "navegacion privada",
    "ventana privada",
    "navegação privada",
    "navegacao privada",
    "janela privada",
    "janela anónima",
    "janela anonima",
    "navigazione in incognito",
    "finestra privata",
    "navigazione privata",
    "privénavigatie",
    "besloten venster",
    "инкогнито",
    "приватное окно",
    "режим инкогнито",
    "シークレット ウィンドウ",
    "プライベートブラウジング",
    "隐私浏览",
    "私密浏览",
    "隱私瀏覽",
    "시크릿 창",
    "비공개",
    "tryb prywatny",
    "okno prywatne",
    "gizli pencere",
    "privat fönster",
    "privat läge",
    "privat vindu",
    "privat modus",
    "yksityinen selaus",
    "anonymní okno",
    "soukromé okno",
    "التصفح المتخفي",
    "تصفح خاص",
    "גלישה בסתר",
    "חלון פרטי",
];

pub(super) fn normalize_private_text(text: &str) -> String {
    text.trim().to_lowercase().replace(['’', '‘'], "'").split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Whether an AX control label identifies Chromium's Incognito profile/avatar
/// button. Matches the whole label or a label starting with the localized
/// Incognito string; it is never applied to arbitrary toolbar text.
#[must_use]
pub fn chromium_private_label(label: &str) -> bool {
    let label = normalize_private_text(label);
    if label.is_empty() {
        return false;
    }
    CHROMIUM_PRIVATE_LABELS.iter().any(|marker| label == *marker || label.starts_with(marker))
}

/// Labels that identify a browser private-window title in the first segment
/// before a trailing brand suffix (for example "New Incognito Tab - Google
/// Chrome" or "InPrivate - Microsoft Edge"). Generic "Private Browsing" is not
/// here so a page titled "Private Browsing - Wikipedia - Firefox" is not
/// treated as private.
const PRIVATE_FIRST_SEGMENT_LABELS: &[&str] = &[
    "incognito",
    "new incognito tab",
    "incognito mode",
    "you're incognito",
    "incognitovenster",
    "incógnito",
    "inkognito",
    "inprivate",
    "inprivate browsing",
    "inprivate window",
    "inprivate mode",
    "private window",
    "new private window",
    "private mode",
    "private tab",
    "fenêtre privée",
    "fenetre privee",
    "privates fenster",
    "ventana privada",
    "janela privada",
    "finestra privata",
    "privat fönster",
    "privat vindu",
    "okno prywatne",
    "gizli pencere",
    "privénavigatie",
    "besloten venster",
];

fn split_title_segments(title: &str) -> Vec<&str> {
    let mut segments = Vec::new();
    for part in title.split(['—', '–', '|', '·', ',']) {
        for sub in part.split(" - ") {
            let sub = sub.trim();
            if !sub.is_empty() {
                segments.push(sub);
            }
        }
    }
    segments
}

fn contains_whole_phrase(text: &str, phrase: &str) -> bool {
    if phrase.is_empty() {
        return false;
    }
    let mut offset = 0;
    while offset < text.len() {
        let Some(found) = text[offset..].find(phrase) else {
            return false;
        };
        let start = offset + found;
        let end = start + phrase.len();
        let before = text[..start].chars().next_back();
        let after = text[end..].chars().next();
        let boundary = |ch: Option<char>| ch.is_none_or(|ch| !(ch.is_alphanumeric() || ch == '_'));
        if boundary(before) && boundary(after) {
            return true;
        }
        offset = start + text[start..].chars().next().map_or(1, char::len_utf8);
    }
    false
}

/// Whether a Safari/WebKit address-field description contains a whole
/// private-window phrase (for example "smart search field in a private
/// window"). Only applied to the identified address field, never arbitrary
/// toolbar text.
#[must_use]
pub fn text_contains_private_marker(text: &str) -> bool {
    let text = normalize_private_text(text);
    PRIVATE_TITLE_LABELS.iter().any(|marker| contains_whole_phrase(&text, marker))
}

/// Whether text contains a strong private-window marker as a whole word or
/// phrase in a trailing title segment. Accepts real OS title forms:
/// `Page — Mozilla Firefox Private Browsing` (Linux Firefox),
/// `New Incognito Tab - Google Chrome`, `InPrivate - Microsoft Edge`,
/// `Page — Private Browsing` (macOS Firefox), and Safari's
/// `<page>, Private Browsing`. The first segment only matches whole
/// private-window labels, so ordinary page titles merely containing "private"
/// or "Private Browsing" mid-sentence stay non-private (for example
/// "Private equity news - FT" and
/// "How to use Private Browsing - Wikipedia - Firefox").
#[must_use]
pub fn title_marks_private(title: &str) -> bool {
    let title = normalize_private_text(title);
    if title.is_empty() {
        return false;
    }
    let segments = split_title_segments(&title);
    let Some(first) = segments.first().copied() else {
        return false;
    };
    if PRIVATE_FIRST_SEGMENT_LABELS.contains(&first) {
        return true;
    }
    if segments.len() == 1
        && PRIVATE_TITLE_LABELS.iter().any(|marker| {
            first == *marker
                || first.ends_with(&format!(" ({marker})"))
                || first.ends_with(&format!("({marker})"))
        })
    {
        return true;
    }
    segments
        .iter()
        .skip(1)
        .any(|segment| PRIVATE_TITLE_LABELS.iter().any(|marker| contains_whole_phrase(segment, marker)))
}

/// Firefox's macOS private-window signal: the title ends with the localized
/// " — Private Browsing" suffix. Unlike the general helper, this requires the
/// suffix rather than accepting a whole-title match.
#[must_use]
pub fn title_has_private_suffix(title: &str) -> bool {
    let title = normalize_private_text(title);
    if title.is_empty() {
        return false;
    }
    PRIVATE_TITLE_LABELS.iter().any(|marker| {
        [" — ", " – ", " - ", " | "].iter().any(|separator| title.ends_with(&format!("{separator}{marker}")))
    })
}

/// Normalises a hostname to a site: converts internationalised names to
/// punycode, lowercases, and removes a trailing dot or leading `www.`.
/// Returns `None` for hosts that aren't domains.
#[must_use]
pub fn host_site(host: &str) -> Option<String> {
    let raw = host.trim().trim_end_matches('.');
    if raw.is_empty() || raw.len() > 253 {
        return None;
    }
    let ascii = if !raw.is_ascii() {
        let parsed = url::Url::parse(&format!("https://{raw}/")).ok()?;
        parsed.host_str()?.to_owned()
    } else {
        raw.to_ascii_lowercase()
    };
    let host = ascii.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 {
        return None;
    }
    if host.starts_with('.') || host.ends_with('.') || host.contains("..") {
        return None;
    }
    if host.chars().any(|ch| !(ch.is_ascii_alphanumeric() || ch == '-' || ch == '.')) {
        return None;
    }
    let host = host.strip_prefix("www.").unwrap_or(&host);
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return None;
    }
    let valid_labels = labels.iter().all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
    });
    let tld = labels.last().copied().unwrap_or("");
    let valid_tld = (tld.len() >= 2 && tld.chars().all(|ch| ch.is_ascii_alphabetic()))
        || (tld.starts_with("xn--")
            && tld.len() > 4
            && !tld.ends_with('-')
            && tld.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-'));
    if !valid_labels || !valid_tld {
        return None;
    }
    Some(host.to_owned())
}

/// Longest path kept in a stored URL, in bytes.
const MAX_URL_PATH_LEN: usize = 512;

/// Turns an http(s) URL into the page record Quay stores: origin and path
/// only, without userinfo, query string, fragment or an oversized path. Other
/// schemes and invalid URLs return `None` so titles are kept without a URL.
#[must_use]
pub fn browser_page_from_url(url: &str) -> Option<BrowserPage> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return None;
    }
    let mut parsed = url::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    parsed.set_username("").ok()?;
    parsed.set_password(None).ok()?;
    parsed.set_query(None);
    parsed.set_fragment(None);
    let full = parsed.as_str().to_owned();
    let path_len = parsed.path().len();
    let origin_len = full.len().saturating_sub(path_len);
    let max_len = origin_len + MAX_URL_PATH_LEN.max(1);
    let mut end = full.len().min(max_len);
    while end > origin_len && !full.is_char_boundary(end) {
        end -= 1;
    }
    let stored = full[..end].to_owned();
    let site = parsed.host_str().and_then(host_site);
    Some(BrowserPage { url: Some(stored), site })
}

/// Reads the Chromium omnibox text, which may omit the scheme when it isn't
/// focused (for example `example.com/path`). Returns origin and path when the
/// text parses as a web address with a domain.
#[must_use]
pub fn browser_page_from_omnibox(text: &str) -> Option<BrowserPage> {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let candidate = if trimmed.contains("://") { trimmed.to_owned() } else { format!("https://{trimmed}") };
    let page = browser_page_from_url(&candidate)?;
    page.site.as_ref()?;
    Some(page)
}

fn looks_like_file_name(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    let Some((_, tld)) = lower.rsplit_once('.') else {
        return false;
    };
    matches!(
        tld,
        "rs" | "js"
            | "ts"
            | "tsx"
            | "jsx"
            | "md"
            | "txt"
            | "pdf"
            | "html"
            | "htm"
            | "css"
            | "json"
            | "yaml"
            | "yml"
            | "xml"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "svg"
            | "webp"
            | "zip"
            | "tar"
            | "gz"
            | "log"
            | "csv"
            | "py"
            | "rb"
            | "go"
            | "java"
            | "cpp"
            | "toml"
            | "lock"
            | "exe"
            | "dmg"
            | "app"
            | "sh"
    )
}

/// Linux has no general URL source. A site is derived only when the window
/// title itself contains a literal domain or http(s) URL; no URL is recorded
/// and no site is guessed from the page title. See `docs/acceptance/activity-sites.md`.
#[must_use]
pub fn browser_page_from_title(title: &str) -> Option<BrowserPage> {
    for raw in title.split(|ch: char| {
        ch.is_whitespace()
            || matches!(
                ch,
                '(' | ')'
                    | '['
                    | ']'
                    | '{'
                    | '}'
                    | '<'
                    | '>'
                    | '|'
                    | ','
                    | ';'
                    | '"'
                    | '\''
                    | '“'
                    | '”'
                    | '‘'
                    | '’'
            )
    }) {
        let token = raw.trim_matches(|ch: char| {
            !(ch.is_ascii_alphanumeric() || matches!(ch, '.' | ':' | '/' | '-' | '_'))
        });
        let token = token.trim_end_matches(['.', ',', ':', ';', '!', '?']);
        if token.is_empty() {
            continue;
        }
        // A full URL in the title (usually prefixed to the page title).
        for scheme in ["https://", "http://"] {
            if let Some(rest) = token.strip_prefix(scheme)
                && let Some(page) = browser_page_from_url(&format!("{scheme}{rest}"))
                && let Some(site) = page.site
            {
                return Some(BrowserPage { url: None, site: Some(site) });
            }
        }
        // A bare domain: strip any path/query and an optional port.
        let host_part = token.split(['/', '?', '#']).next().unwrap_or(token);
        let host_part = match host_part.rsplit_once(':') {
            Some((host, port)) if !port.is_empty() && port.chars().all(|ch| ch.is_ascii_digit()) => host,
            _ => host_part,
        };
        if !host_part.contains('.') || looks_like_file_name(host_part) {
            continue;
        }
        if let Some(site) = host_site(host_part) {
            return Some(BrowserPage { url: None, site: Some(site) });
        }
    }
    None
}

#[cfg(target_os = "macos")]
#[path = "activity_macos.rs"]
mod platform;
#[cfg(target_os = "linux")]
#[path = "activity_linux.rs"]
mod platform;
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
#[path = "activity_other.rs"]
mod platform;

/// Entry point to the platform activity watcher.
#[derive(Debug)]
pub struct ActivityWatcher {
    inner: platform::Watcher,
    read_browser_sites: AtomicBool,
    read_chromium_history: AtomicBool,
    disabled_browsers: Mutex<Vec<String>>,
    stale_recovery: Mutex<Option<bool>>,
}

impl Default for ActivityWatcher {
    fn default() -> Self {
        Self::new()
    }
}

impl ActivityWatcher {
    #[must_use]
    pub fn new() -> Self {
        Self {
            inner: platform::Watcher::new(),
            read_browser_sites: AtomicBool::new(false),
            read_chromium_history: AtomicBool::new(false),
            disabled_browsers: Mutex::new(Vec::new()),
            stale_recovery: Mutex::new(None),
        }
    }

    /// Whether this platform's tracker exists yet.
    #[must_use]
    pub fn supported(&self) -> bool {
        self.inner.supported()
    }

    /// Current Accessibility (window title) access.
    #[must_use]
    pub fn accessibility_permission(&self) -> AccessibilityPermission {
        self.inner.accessibility_permission()
    }

    /// Asks the OS to show the Accessibility permission prompt; returns the
    /// current state (the dialog is asynchronous).
    #[must_use]
    pub fn request_accessibility(&self) -> AccessibilityPermission {
        self.inner.request_accessibility()
    }

    /// Opens the Accessibility pane in System Settings.
    pub fn open_accessibility_settings(&self) -> Result<(), ActivityError> {
        self.inner.open_accessibility_settings()
    }

    /// Linux: enables or disables Firefox/Zen address reading through the
    /// accessibility bus while recording (and reconciles the desktop flag).
    /// No-op on platforms that read pages another way.
    pub fn set_read_browser_sites(&self, enabled: bool) {
        self.read_browser_sites.store(enabled, Ordering::SeqCst);
        self.inner.set_read_browser_sites(enabled);
    }

    /// Linux: enables or disables looking pages up in Chromium browsers' own
    /// history. No-op on platforms that read pages another way.
    pub fn set_read_chromium_history(&self, enabled: bool) {
        self.read_chromium_history.store(enabled, Ordering::SeqCst);
        self.inner.set_read_chromium_history(enabled);
    }

    /// Last configured Chromium history switch value seen by this watcher.
    #[must_use]
    pub fn read_chromium_history_enabled(&self) -> bool {
        self.read_chromium_history.load(Ordering::SeqCst)
    }

    /// Browsers switched off in Settings. The Linux watcher never reads
    /// addresses or history for these app ids.
    pub fn set_disabled_browsers(&self, disabled: &[String]) {
        let mut normalized: Vec<String> =
            disabled.iter().map(|id| id.trim().to_ascii_lowercase()).filter(|id| !id.is_empty()).collect();
        normalized.sort();
        normalized.dedup();
        *self.disabled_browsers.lock().unwrap_or_else(PoisonError::into_inner) = normalized.clone();
        self.inner.set_disabled_browsers(&normalized);
    }

    /// Persists/clears the ownership marker when Quay turns the Linux desktop
    /// accessibility switch on/off. The listener returns false if the store
    /// write failed, in which case Quay does not change the setting.
    pub fn set_a11y_ownership_listener(&self, listener: Arc<dyn Fn(bool) -> bool + Send + Sync>) {
        self.inner.set_a11y_ownership_listener(listener);
    }

    /// Startup repair for a persisted ownership marker: restore immediately
    /// when not recording, or defer adoption to the first activation.
    pub fn restore_stale_a11y_ownership(&self, restore_now: bool) {
        *self.stale_recovery.lock().unwrap_or_else(PoisonError::into_inner) = Some(restore_now);
        self.inner.restore_stale_a11y_ownership(restore_now);
    }

    /// Last configured Firefox/Zen switch value seen by this watcher.
    #[must_use]
    pub fn read_browser_sites_enabled(&self) -> bool {
        self.read_browser_sites.load(Ordering::SeqCst)
    }

    /// Configured disabled browser app ids (normalised).
    #[must_use]
    pub fn disabled_browsers_snapshot(&self) -> Vec<String> {
        self.disabled_browsers.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// Last stale-ownership recovery decision requested on this watcher.
    #[must_use]
    pub fn stale_recovery_requested(&self) -> Option<bool> {
        *self.stale_recovery.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Seconds since the last keyboard or mouse input, or why that could not
    /// be read.
    #[must_use]
    pub fn idle_state(&self) -> IdleState {
        self.inner.idle_state()
    }

    /// Seconds since the last keyboard or mouse input, if available.
    #[must_use]
    pub fn idle_seconds(&self) -> Option<u64> {
        match self.idle_state() {
            IdleState::Seconds(seconds) => Some(seconds),
            IdleState::Unavailable | IdleState::TransientError => None,
        }
    }

    /// The current frontmost application, if available.
    #[must_use]
    pub fn frontmost_app(&self) -> Option<AppInfo> {
        self.inner.frontmost_app()
    }

    /// Starts watching. Dropping the returned session stops observers, the
    /// AX thread and its run loop cleanly.
    pub fn start(&self, handler: EventHandler) -> Result<ActivitySession, ActivityError> {
        Ok(ActivitySession { _inner: self.inner.start(handler)? })
    }
}

/// A running watcher. Dropping it stops everything.
pub struct ActivitySession {
    _inner: platform::Session,
}

impl fmt::Debug for ActivitySession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ActivitySession").finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_common_browsers_and_ignores_others() {
        assert_eq!(browser_kind("com.apple.Safari"), Some(BrowserKind::Safari));
        assert_eq!(browser_kind("com.google.Chrome"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("com.google.Chrome.canary"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("org.chromium.Chromium"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("company.thebrowser.Browser"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("com.microsoft.edgemac"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("com.brave.Browser"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("com.vivaldi.Vivaldi"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("com.operasoftware.Opera"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("org.mozilla.firefox"), Some(BrowserKind::Firefox));
        assert_eq!(browser_kind("app.zen-browser.zen"), Some(BrowserKind::Firefox));
        assert_eq!(browser_kind("net.imput.helium"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("org.ladybird.Ladybird"), Some(BrowserKind::Ladybird));
        assert_eq!(browser_kind("com.kagi.kagimacOS"), Some(BrowserKind::WebKit));
        assert_eq!(browser_kind("helium"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("org.mozilla.firefox-esr"), Some(BrowserKind::Firefox));
        assert_eq!(browser_kind("io.librewolf.librewolf"), Some(BrowserKind::Firefox));
        assert_eq!(browser_kind("brave-browser"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("chromium-browser"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("google-chrome-beta"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("microsoft-edge"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("vivaldi-stable"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("opera"), Some(BrowserKind::Chromium));
        assert_eq!(browser_kind("chromium-bsu"), None);
        assert_eq!(browser_kind("org.mozilla.thunderbird"), None);
        assert_eq!(browser_kind("org.mozilla.seamonkey"), None);
        assert_eq!(browser_kind("com.microsoft.VSCode"), None);
        assert_eq!(browser_kind("com.example.Slack"), None);
        assert_eq!(browser_kind(""), None);
    }

    #[test]
    fn bundle_detection_handles_chromium_gecko_webkit_and_excludes_electron_and_cef() {
        let base = std::env::temp_dir().join(format!("quay-browser-bundles-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let make = |relative: &str| {
            let path = base.join(relative);
            std::fs::create_dir_all(&path).expect("fixture dir");
            path
        };

        let chromium = base.join("Fake Browser.app");
        make("Fake Browser.app/Contents/Frameworks/Fake Browser Framework.framework/Helpers");
        make("Fake Browser.app/Contents/Frameworks/Fake Browser Framework.framework/Libraries");
        assert_eq!(browser_kind_from_bundle(&chromium), Some(BrowserKind::Chromium));

        let electron = base.join("Electron App.app");
        make("Electron App.app/Contents/Frameworks/Electron Framework.framework/Helpers");
        make("Electron App.app/Contents/Frameworks/Electron Framework.framework/Libraries");
        assert_eq!(browser_kind_from_bundle(&electron), None);

        let cef = base.join("Embedded App.app");
        make("Embedded App.app/Contents/Frameworks/Chromium Embedded Framework.framework/Helpers");
        make("Embedded App.app/Contents/Frameworks/Chromium Embedded Framework.framework/Libraries");
        assert_eq!(browser_kind_from_bundle(&cef), None);

        let gecko = base.join("Gecko Browser.app");
        make("Gecko Browser.app/Contents/MacOS");
        std::fs::write(gecko.join("Contents/MacOS/XUL"), b"stub").expect("XUL stub");
        assert_eq!(browser_kind_from_bundle(&gecko), Some(BrowserKind::Firefox));

        let webkit = base.join("WebKit Browser.app");
        make("WebKit Browser.app/Contents/Frameworks/WebKit.framework");
        assert_eq!(browser_kind_from_bundle(&webkit), None, "WebKit alone is not enough");
        std::fs::write(
            webkit.join("Contents/Info.plist"),
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleURLTypes</key><array><dict>
<key>CFBundleURLSchemes</key><array><string>http</string><string>https</string></array>
</dict></array></dict></plist>"#,
        )
        .expect("Info.plist");
        assert_eq!(browser_kind_from_bundle(&webkit), Some(BrowserKind::WebKit));

        let thunderbird = base.join("Thunderbird.app");
        make("Thunderbird.app/Contents/MacOS");
        std::fs::write(thunderbird.join("Contents/MacOS/XUL"), b"stub").expect("XUL stub");
        std::fs::write(
            thunderbird.join("Contents/Info.plist"),
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.mozilla.thunderbird</string></dict></plist>"#,
        )
        .expect("Info.plist");
        assert_eq!(browser_kind_from_bundle(&thunderbird), None);

        let plain = base.join("Plain.app");
        make("Plain.app/Contents/MacOS");
        assert_eq!(browser_kind_from_bundle(&plain), None);

        let cache = BrowserKindCache::new();
        assert_eq!(cache.resolve("com.example.Custom", Some(&chromium)), Some(BrowserKind::Chromium));
        assert_eq!(
            cache.resolve_with_electron("com.example.Custom", Some(&chromium)),
            (Some(BrowserKind::Chromium), false)
        );
        // A cached bundle path keeps its answer without rescanning the files.
        std::fs::remove_dir_all(&chromium).expect("remove fixture");
        assert_eq!(cache.resolve("com.example.Custom", Some(&chromium)), Some(BrowserKind::Chromium));
        assert_eq!(cache.resolve("net.imput.Helium", None), Some(BrowserKind::Chromium));
        assert_eq!(cache.resolve("org.mozilla.thunderbird", Some(&thunderbird)), None);
        assert_eq!(cache.resolve("org.mozilla.seamonkey", Some(&thunderbird)), None);
        assert_eq!(cache.resolve_with_electron("com.example.Electron", Some(&electron)), (None, true));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn page_from_url_stores_origin_and_path_only() {
        let page = browser_page_from_url("https://www.Example.com:443/watch?v=1#t").unwrap();
        assert_eq!(page.url.as_deref(), Some("https://www.example.com/watch"));
        assert_eq!(page.site.as_deref(), Some("example.com"));
        let docs = browser_page_from_url("https://docs.google.com/document/d/1").unwrap();
        assert_eq!(docs.site.as_deref(), Some("docs.google.com"));
        assert_eq!(docs.url.as_deref(), Some("https://docs.google.com/document/d/1"));
        assert!(browser_page_from_url("chrome://settings").is_none());
        assert!(browser_page_from_url("file:///tmp/a.html").is_none());
        assert!(browser_page_from_url("about:blank").is_none());
        assert!(browser_page_from_url("").is_none());
        // Credentials, query strings and fragments never reach the store;
        // the path is truncated to a bounded length.
        let secret = browser_page_from_url("https://user:pw@Example.com:8443/a/b?code=secret#token").unwrap();
        assert_eq!(secret.url.as_deref(), Some("https://example.com:8443/a/b"));
        assert!(!secret.url.as_deref().unwrap().contains("user"));
        assert!(!secret.url.as_deref().unwrap().contains("code="));
        assert!(!secret.url.as_deref().unwrap().contains('#'));
        let long = format!("https://example.com/{}", "a".repeat(2_000));
        let bounded = browser_page_from_url(&long).unwrap();
        let stored = bounded.url.as_deref().unwrap();
        assert!(stored.len() < 600, "stored URL was {} bytes", stored.len());
        assert!(stored.starts_with("https://example.com/"));
    }

    #[test]
    fn omnibox_scheme_less_urls_and_idn_are_parsed() {
        let page = browser_page_from_omnibox("Example.com:8443/watch?x=1#y").unwrap();
        assert_eq!(page.url.as_deref(), Some("https://example.com:8443/watch"));
        assert_eq!(page.site.as_deref(), Some("example.com"));
        let idn = browser_page_from_omnibox("www.bücher.example/books").unwrap();
        assert_eq!(idn.url.as_deref(), Some("https://www.xn--bcher-kva.example/books"));
        assert_eq!(idn.site.as_deref(), Some("xn--bcher-kva.example"));
        assert!(browser_page_from_omnibox("search for something").is_none());
        assert!(browser_page_from_omnibox("chrome://settings").is_none());
        assert!(browser_page_from_omnibox("http://user:pw@example.com/x?code=1").is_some());
    }

    #[test]
    fn host_site_rejects_non_domains() {
        assert_eq!(host_site("WWW.Example.COM.").as_deref(), Some("example.com"));
        assert_eq!(host_site("a.b.example.co.uk").as_deref(), Some("a.b.example.co.uk"));
        assert_eq!(host_site("localhost"), None);
        assert_eq!(host_site("127.0.0.1"), None);
        assert_eq!(host_site("bad host"), None);
        assert_eq!(host_site(""), None);
    }

    #[test]
    fn title_site_only_uses_literal_domains_and_never_a_url() {
        let page = browser_page_from_title("Jira board - jira.example.com - Firefox").unwrap();
        assert_eq!(page.url, None);
        assert_eq!(page.site.as_deref(), Some("jira.example.com"));
        let url = browser_page_from_title("https://docs.example.com/page - Chrome").unwrap();
        assert_eq!(url.url, None);
        assert_eq!(url.site.as_deref(), Some("docs.example.com"));
        assert!(browser_page_from_title("Brightwell invoice PDF - Google Chrome").is_none());
        assert!(browser_page_from_title("main.rs - VS Code").is_none());
        assert!(browser_page_from_title("README.MD - Firefox").is_none());
        assert!(browser_page_from_title("Issue HAL-482 - Chrome").is_none());
    }

    #[test]
    fn quay_wm_class_candidates_cover_app_id_and_program_name() {
        let names = quay_self_names();
        assert!(names.iter().any(|name| name == "app.quay.desktop"));
        assert!(quay_class_matches("Quay-app", "", &names));
        assert!(quay_class_matches("app.quay.desktop", "App.quay.desktop", &names));
        assert!(quay_class_matches("", "quay", &names));
        assert!(!quay_class_matches("google-chrome", "Google-chrome", &names));
        assert!(!quay_class_matches("", "", &names));
    }

    #[test]
    fn private_detection_matches_whole_labels_not_short_substrings() {
        // Real title forms from Linux/Firefox, Chrome/Edge and macOS/Firefox
        // and Safari's private-window suffix.
        assert!(title_marks_private("Page — Mozilla Firefox Private Browsing"));
        assert!(title_marks_private("New Incognito Tab - Google Chrome"));
        assert!(title_marks_private("InPrivate - Microsoft Edge"));
        assert!(title_marks_private("Page — Private Browsing"));
        assert!(title_marks_private("Page — Mozilla Firefox — Private Browsing"));
        assert!(title_marks_private("Apple (United Kingdom), Private Browsing"));
        assert!(title_marks_private("Page - Private Window - Opera"));
        assert!(title_marks_private("Private Browsing"));
        assert!(title_marks_private("New Incognito Tab"));
        assert!(title_marks_private("Private Window"));
        assert!(title_marks_private("Page - Mozilla Firefox — Navigation privée"));
        assert!(title_marks_private("Neues Fenster - Privates Surfen"));
        assert!(title_marks_private("Página - Navegação privada"));
        assert!(title_marks_private("Google Chrome (Incognito)"));
        assert!(title_has_private_suffix("Page — Mozilla Firefox — Private Browsing"));
        assert!(title_has_private_suffix("Page - Mozilla Firefox — Navigation privée"));
        assert!(title_has_private_suffix("Mozilla Firefox — Private Browsing"));
        assert!(!title_has_private_suffix("Private Browsing"));
        assert!(!title_has_private_suffix("Private Browsing - Wikipedia - Firefox"));
        // Normal page titles mentioning private phrases in the first segment
        // are not private-window titles.
        assert!(!title_marks_private("Private Browsing - Wikipedia - Firefox"));
        assert!(!title_marks_private("How to use Private Browsing - Wikipedia - Firefox"));
        assert!(!title_marks_private("Private equity news - FT"));
        assert!(!title_marks_private("Jira board - Google Chrome"));
        assert!(!title_marks_private("Public browsing"));
        // Short ambiguous words are not markers on their own or inside titles.
        for text in ["prywatne", "gizli", "privat", "プライベート", "anonym", "soukromé", "anonymní"]
        {
            assert!(!title_marks_private(text), "unexpected private marker in {text:?}");
            assert!(!title_marks_private(&format!("Reading about {text} - Browser")));
        }
        assert!(!title_marks_private("Page about Gizli Bahçe — Firefox"));
        assert!(text_contains_private_marker("smart search field in a private window"));
        assert!(!text_contains_private_marker("smart search field"));
        assert_eq!(host_site("www.youtube.com").as_deref(), Some("youtube.com"));
    }

    #[test]
    fn chromium_private_button_labels_match_exact_or_prefix_only() {
        assert!(chromium_private_label("Incognito"));
        assert!(chromium_private_label("You're Incognito"));
        assert!(chromium_private_label("Incognito mode"));
        assert!(chromium_private_label("Navigation privée"));
        assert!(chromium_private_label("InPrivate"));
        assert!(chromium_private_label("Private Window"));
        assert!(chromium_private_label("New Private Window"));
        assert!(!chromium_private_label("You"));
        assert!(!chromium_private_label("Helium"));
        assert!(!chromium_private_label("uBlock Origin (263)\nHas access to this site"));
        assert!(!chromium_private_label("OpenCode Browse · Click to let agents use this browser"));
        assert!(!chromium_private_label("Bookmark: prywatne"));
        assert!(!chromium_private_label("Bookmark: privat fönster"));
        assert!(!chromium_private_label("gizli"));
        assert!(!chromium_private_label("プライベート"));
        assert!(!chromium_private_label("anonym"));
    }
}
