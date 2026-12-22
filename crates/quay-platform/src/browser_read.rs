//! Pure browser page polling state and the per-window address-path cache.
//!
//! Shared by the Linux watcher and unit tests (no D-Bus). The state keeps the
//! last completed AT-SPI page keyed by `(window, title)` so skipped polls
//! reuse it instead of letting the site vanish, while cached object paths are
//! re-read cheaply on each poll to catch a URL change with a stable title.
//! Any private, cut-short or failed read fails closed (no URL and no title).

use std::collections::{HashMap, VecDeque};

use crate::activity::{AppInfo, BrowserKind, BrowserPage};
use crate::atspi_tree::window_marks_private;

/// Most cached address paths kept at once.
pub(crate) const ADDRESS_CACHE_CAP: usize = 32;

/// Outcome of one AT-SPI read attempt.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct BrowserPageRead {
    pub page: Option<BrowserPage>,
    pub private: bool,
    pub cut_short: bool,
}

impl BrowserPageRead {
    #[must_use]
    pub(crate) fn failed(&self) -> bool {
        self.private || self.cut_short
    }
}

/// Cache key: an X11 window id alone is not enough because the process or app
/// can restart while a window id is reused.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct AddressKey {
    pub window: u32,
    pub pid: i32,
    pub app_id: String,
}

impl AddressKey {
    #[must_use]
    pub(crate) fn new(window: u32, app: &AppInfo) -> Self {
        Self { window, pid: app.pid, app_id: app.app_id.to_ascii_lowercase() }
    }
}

/// Cached accessible locations: the frame is re-read for private signals and
/// the address field for text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CachedAddress {
    pub frame_bus: String,
    pub frame_path: String,
    pub address_bus: String,
    pub address_path: String,
}

/// Bounded cache of completed address-path lookups.
#[derive(Debug, Default)]
pub(crate) struct AddressCache {
    entries: HashMap<AddressKey, CachedAddress>,
    order: VecDeque<AddressKey>,
}

impl AddressCache {
    #[must_use]
    pub(crate) fn get(&self, key: &AddressKey) -> Option<CachedAddress> {
        self.entries.get(key).cloned()
    }

    pub(crate) fn insert(&mut self, key: AddressKey, address: CachedAddress) {
        if let Some(existing) = self.entries.get_mut(&key) {
            *existing = address;
            return;
        }
        while self.entries.len() >= ADDRESS_CACHE_CAP {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.entries.remove(&oldest);
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, address);
    }

    pub(crate) fn remove(&mut self, key: &AddressKey) {
        self.entries.remove(key);
        self.order.retain(|existing| existing != key);
    }

    /// Clears every cached path for one destroyed X11 window.
    pub(crate) fn forget_window(&mut self, window: u32) {
        self.entries.retain(|key, _| key.window != window);
        self.order.retain(|key| key.window != window);
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Minimal source of page reads for the poll state; the Linux adapter uses
/// the AT-SPI reader and unit tests use a fake.
pub(crate) trait BrowserPageSource {
    /// Re-reads only a cached object path; `None` means no cached path was
    /// available so the poll is skipped.
    fn read_cached(
        &mut self,
        window: u32,
        app: &AppInfo,
        kind: BrowserKind,
        title: &str,
    ) -> Option<BrowserPageRead>;

    /// Full bounded read used when the `(window, title)` key changes.
    fn read_page(&mut self, window: u32, app: &AppInfo, kind: BrowserKind, title: &str) -> BrowserPageRead;
}

/// Inputs for one browser poll.
pub(crate) struct PollRequest<'a> {
    pub window: u32,
    pub app: &'a AppInfo,
    pub kind: BrowserKind,
    pub title: &'a str,
    pub title_page: Option<BrowserPage>,
    /// False when the setting is off, the browser is disabled, or the browser
    /// family has no Linux reader; no source method runs then.
    pub enabled: bool,
}

/// Per-active-browser AT-SPI poll state on the watcher thread.
#[derive(Debug, Default)]
pub(crate) struct BrowserPollState {
    key: Option<(u32, String)>,
    page: Option<BrowserPage>,
}

impl BrowserPollState {
    pub(crate) fn reset(&mut self) {
        self.key = None;
        self.page = None;
    }

    /// Runs one poll for the active browser.
    pub(crate) fn poll<S: BrowserPageSource>(
        &mut self,
        source: &mut S,
        request: PollRequest<'_>,
    ) -> BrowserPageRead {
        let PollRequest { window, app, kind, title, title_page, enabled } = request;
        if window_marks_private(kind, title) {
            self.reset();
            return BrowserPageRead { page: None, private: true, cut_short: false };
        }
        if !enabled {
            self.reset();
            return BrowserPageRead { page: title_page, private: false, cut_short: false };
        }
        let key = (window, title.to_owned());
        let outcome = if self.key.as_ref() == Some(&key) {
            match source.read_cached(window, app, kind, title) {
                Some(read) => read,
                None => {
                    // Skipped poll: reuse the last completed AT-SPI page for
                    // this (window, title) instead of letting the site vanish.
                    return BrowserPageRead {
                        page: self.page.clone().or(title_page),
                        private: false,
                        cut_short: false,
                    };
                }
            }
        } else {
            source.read_page(window, app, kind, title)
        };
        if outcome.failed() {
            self.reset();
            return BrowserPageRead { page: None, private: true, cut_short: outcome.cut_short };
        }
        self.key = Some(key);
        self.page = outcome.page.clone();
        BrowserPageRead { page: outcome.page.or(title_page), private: false, cut_short: false }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(pid: i32, app_id: &str) -> AppInfo {
        AppInfo { app_id: app_id.into(), app_name: app_id.into(), pid }
    }

    fn page(site: &str) -> BrowserPage {
        BrowserPage { url: Some(format!("https://{site}/page")), site: Some(site.into()) }
    }

    #[derive(Default)]
    struct FakeSource {
        full: Vec<BrowserPageRead>,
        cached: Vec<Option<BrowserPageRead>>,
        full_calls: usize,
        cached_calls: usize,
    }

    impl FakeSource {
        fn push_full(&mut self, read: BrowserPageRead) {
            self.full.push(read);
        }
        fn push_cached(&mut self, read: Option<BrowserPageRead>) {
            self.cached.push(read);
        }
    }

    impl BrowserPageSource for FakeSource {
        fn read_cached(
            &mut self,
            _window: u32,
            _app: &AppInfo,
            _kind: BrowserKind,
            _title: &str,
        ) -> Option<BrowserPageRead> {
            self.cached_calls += 1;
            if self.cached.is_empty() { None } else { self.cached.remove(0) }
        }

        fn read_page(
            &mut self,
            _window: u32,
            _app: &AppInfo,
            _kind: BrowserKind,
            _title: &str,
        ) -> BrowserPageRead {
            self.full_calls += 1;
            if self.full.is_empty() { BrowserPageRead::default() } else { self.full.remove(0) }
        }
    }

    fn completed(site: &str) -> BrowserPageRead {
        BrowserPageRead { page: Some(page(site)), private: false, cut_short: false }
    }

    #[test]
    fn watch_loop_repeated_polls_keep_the_last_site_and_pick_up_cached_changes() {
        let mut state = BrowserPollState::default();
        let app = app(42, "firefox");
        let mut source = FakeSource::default();
        source.push_full(completed("example.com"));
        // Poll 1: first key runs a full read.
        let first = state.poll(
            &mut source,
            PollRequest {
                window: 7,
                app: &app,
                kind: BrowserKind::Firefox,
                title: "Page - Firefox",
                title_page: None,
                enabled: true,
            },
        );
        assert_eq!(first.page.and_then(|p| p.site).as_deref(), Some("example.com"));
        // Poll 2: same (window, title), no cached path -> skipped poll reuses
        // the last AT-SPI page instead of dropping the site to None.
        source.push_cached(None);
        let second = state.poll(
            &mut source,
            PollRequest {
                window: 7,
                app: &app,
                kind: BrowserKind::Firefox,
                title: "Page - Firefox",
                title_page: None,
                enabled: true,
            },
        );
        assert_eq!(second.page.and_then(|p| p.site).as_deref(), Some("example.com"));
        // Poll 3: cached path exists and now reads a new URL with the same
        // title; the page updates. Polls 4+ with more repeated polls keep it.
        source.push_cached(Some(completed("docs.example.com")));
        let third = state.poll(
            &mut source,
            PollRequest {
                window: 7,
                app: &app,
                kind: BrowserKind::Firefox,
                title: "Page - Firefox",
                title_page: None,
                enabled: true,
            },
        );
        assert_eq!(third.page.and_then(|p| p.site).as_deref(), Some("docs.example.com"));
        source.push_cached(None);
        let fourth = state.poll(
            &mut source,
            PollRequest {
                window: 7,
                app: &app,
                kind: BrowserKind::Firefox,
                title: "Page - Firefox",
                title_page: None,
                enabled: true,
            },
        );
        assert_eq!(fourth.page.and_then(|p| p.site).as_deref(), Some("docs.example.com"));
        assert_eq!(source.full_calls, 1);
        assert_eq!(source.cached_calls, 3);
        // A title change triggers a full read again.
        source.push_full(completed("jira.example.com"));
        let changed = state.poll(
            &mut source,
            PollRequest {
                window: 7,
                app: &app,
                kind: BrowserKind::Firefox,
                title: "Jira - Firefox",
                title_page: None,
                enabled: true,
            },
        );
        assert_eq!(changed.page.and_then(|p| p.site).as_deref(), Some("jira.example.com"));
        assert_eq!(source.full_calls, 2);
    }

    #[test]
    fn failed_or_private_reads_fail_closed_and_do_not_cache_the_key() {
        let mut state = BrowserPollState::default();
        let app = app(42, "firefox");
        let mut source = FakeSource::default();
        source.push_full(completed("example.com"));
        let ok = state.poll(
            &mut source,
            PollRequest {
                window: 7,
                app: &app,
                kind: BrowserKind::Firefox,
                title: "Page - Firefox",
                title_page: None,
                enabled: true,
            },
        );
        assert_eq!(ok.page.and_then(|p| p.site).as_deref(), Some("example.com"));

        // A cut-short/error cached poll records no URL and is treated as
        // private (no title).
        source.push_cached(Some(BrowserPageRead { page: None, private: false, cut_short: true }));
        let failed = state.poll(
            &mut source,
            PollRequest {
                window: 7,
                app: &app,
                kind: BrowserKind::Firefox,
                title: "Page - Firefox",
                title_page: None,
                enabled: true,
            },
        );
        assert!(failed.private);
        assert!(failed.page.is_none());

        // The key was not cached after the failed read, so the next same-key
        // poll performs a full read, not a skipped reuse.
        source.push_full(completed("recovered.example.com"));
        let next = state.poll(
            &mut source,
            PollRequest {
                window: 7,
                app: &app,
                kind: BrowserKind::Firefox,
                title: "Page - Firefox",
                title_page: None,
                enabled: true,
            },
        );
        assert_eq!(next.page.and_then(|p| p.site).as_deref(), Some("recovered.example.com"));
        assert_eq!(source.full_calls, 2);

        // Private titles are rejected before any source call.
        let calls_before = source.full_calls + source.cached_calls;
        let private = state.poll(
            &mut source,
            PollRequest {
                window: 7,
                app: &app,
                kind: BrowserKind::Firefox,
                title: "Page — Mozilla Firefox — Private Browsing",
                title_page: None,
                enabled: true,
            },
        );
        assert!(private.private);
        assert!(private.page.is_none());
        assert_eq!(source.full_calls + source.cached_calls, calls_before);
    }

    #[test]
    fn disabled_or_unsupported_polls_never_call_the_source() {
        let mut state = BrowserPollState::default();
        let app = app(42, "google-chrome");
        let mut source = FakeSource::default();
        let title_page = Some(page("title.example"));
        let disabled = state.poll(
            &mut source,
            PollRequest {
                window: 7,
                app: &app,
                kind: BrowserKind::Firefox,
                title: "Page - Firefox",
                title_page: title_page.clone(),
                enabled: false,
            },
        );
        assert!(!disabled.private);
        assert_eq!(disabled.page.and_then(|p| p.site).as_deref(), Some("title.example"));
        assert_eq!(source.full_calls, 0);
        assert_eq!(source.cached_calls, 0);
    }

    #[test]
    fn address_cache_keys_by_window_pid_and_app_id_and_forgets_windows() {
        let mut cache = AddressCache::default();
        let address = |suffix: &str| CachedAddress {
            frame_bus: format!(":1.{suffix}"),
            frame_path: "/frame".into(),
            address_bus: format!(":1.{suffix}"),
            address_path: "/address".into(),
        };
        let first = AddressKey::new(7, &app(100, "firefox"));
        let same_window_other_pid = AddressKey::new(7, &app(200, "firefox"));
        let same_window_other_app = AddressKey::new(7, &app(100, "zen"));
        cache.insert(first.clone(), address("1"));
        cache.insert(same_window_other_pid.clone(), address("2"));
        cache.insert(same_window_other_app.clone(), address("3"));
        assert_eq!(cache.get(&first).map(|a| a.address_bus), Some(":1.1".to_string()));
        assert_eq!(cache.get(&same_window_other_pid).map(|a| a.address_bus), Some(":1.2".to_string()));
        assert_eq!(cache.get(&same_window_other_app).map(|a| a.address_bus), Some(":1.3".to_string()));
        // Destroying the X11 window clears every pid/app entry for it.
        cache.forget_window(7);
        assert!(cache.get(&first).is_none());
        assert!(cache.get(&same_window_other_pid).is_none());
        assert!(cache.get(&same_window_other_app).is_none());

        cache.insert(first.clone(), address("1"));
        cache.remove(&first);
        assert!(cache.get(&first).is_none());
        cache.insert(first.clone(), address("1"));
        cache.clear();
        assert_eq!(cache.len(), 0);
        assert!(cache.get(&first).is_none());

        for pid in 1..=(ADDRESS_CACHE_CAP as i32 + 5) {
            cache.insert(AddressKey::new(pid as u32, &app(pid, "firefox")), address("x"));
        }
        assert_eq!(cache.len(), ADDRESS_CACHE_CAP);
    }
}
