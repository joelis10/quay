//! Finds the page a Chromium-family window shows by looking its title up in
//! the browser's own `History` database (Linux).
//!
//! X11 gives Quay a window's title but not its address, and Chromium only
//! exposes its address bar when the desktop says a screen reader is running.
//! Every Chromium browser keeps a SQLite `History` file per profile, whose
//! `urls(url, title, last_visit_time)` table has the page behind each title.
//! Chromium writes it in batches, about 10 seconds behind the page.
//!
//! Private windows look exactly like normal ones on X11, but their pages are
//! never written to history. A window is therefore only trusted once a page
//! opened in it, while it was the active window, has turned up in history.
//! Until then nothing about it is recorded beyond the browser itself.
//!
//! The database is opened read-only and `immutable`, because the running
//! browser holds an exclusive lock on it. SQLite then can't tell whether it is
//! being written, so a read is thrown away when a transaction was open or the
//! file changed meanwhile, and tried again on the next poll.

use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use rusqlite::{Connection, OpenFlags, OptionalExtension, params};

use crate::activity::{BrowserPage, browser_page_from_url};

/// Most windows remembered at once.
const MAX_WINDOWS: usize = 64;
/// Most profiles searched for one browser.
const MAX_HISTORY_FILES: usize = 8;
/// Larger databases are skipped so a lookup never holds up tracking.
const MAX_HISTORY_BYTES: u64 = 512 * 1024 * 1024;
/// Milliseconds from Chromium's epoch (1601) to the Unix epoch.
const CHROMIUM_EPOCH_MS: i64 = 11_644_473_600_000;
/// A page's title can follow its visit by this long while it loads.
const SLOW_LOAD_MS: i64 = 15_000;
/// Allowance for noticing a window or title change late.
const NOTICE_MS: i64 = 500;

/// What a window's title and the browser's history say about its page.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct HistoryRead {
    /// The page, once history has it.
    pub page: Option<BrowserPage>,
    /// Not yet known to be a normal window: record no title, URL or site.
    pub withheld: bool,
    /// When this page started showing: the latest of the window becoming
    /// active, the title appearing and the visit itself.
    pub since_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Visit {
    url: String,
    at_ms: i64,
}

/// Identifies one version of a database file.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Stamp {
    path: PathBuf,
    modified: SystemTime,
    len: u64,
}

#[derive(Debug)]
struct Current {
    title: String,
    title_since_ms: i64,
    files: Vec<PathBuf>,
    /// The file versions already searched for this title.
    searched: Vec<Stamp>,
    visit: Option<Visit>,
}

#[derive(Debug)]
struct WindowState {
    key: (u32, i32),
    /// When the window last became active showing something new.
    since_ms: i64,
    trusted: bool,
    current: Current,
}

/// Lookup state for Chromium windows, on the watcher thread.
#[derive(Debug, Default)]
pub(crate) struct HistoryReader {
    /// The active window and when it became active.
    active: Option<((u32, i32), i64)>,
    /// Least recently active first.
    windows: VecDeque<WindowState>,
}

impl HistoryReader {
    /// Another window became active. What this one showed is remembered, since
    /// history may only have its page by the time the user comes back.
    pub(crate) fn leave(&mut self) {
        self.active = None;
    }

    /// Reads the page for the active window. `find_files` lists the browser's
    /// open `History` files and runs only when the window or its title changes
    /// or none were found yet; a database is searched only when it changed.
    pub(crate) fn read(
        &mut self,
        window: u32,
        pid: i32,
        title: &str,
        now_ms: i64,
        find_files: impl FnOnce() -> Vec<PathBuf>,
    ) -> HistoryRead {
        let key = (window, pid);
        let activated = self.active.is_none_or(|(active, _)| active != key);
        if activated {
            self.active = Some((key, now_ms));
        }
        let active_since_ms = self.active.map_or(now_ms, |(_, since)| since);
        let known = self.windows.iter().position(|state| state.key == key);
        let mut state = known.and_then(|index| self.windows.remove(index)).unwrap_or_else(|| WindowState {
            key,
            since_ms: now_ms,
            trusted: false,
            current: Current::new(title, now_ms),
        });
        if state.current.title != title {
            state.current = Current::new(title, now_ms);
            if activated {
                state.since_ms = now_ms;
            }
        } else if activated {
            state.current.files.clear();
        }
        if state.current.files.is_empty() {
            state.current.files = find_files();
            state.current.files.truncate(MAX_HISTORY_FILES);
        }
        state.current.search();

        let title_since_ms = state.current.title_since_ms;
        let visit = state.current.visit.as_ref();
        state.trusted |= visit.is_some_and(|visit| opened_here(visit.at_ms, state.since_ms, title_since_ms));
        let read = HistoryRead {
            page: visit.filter(|_| state.trusted).and_then(|visit| browser_page_from_url(&visit.url)),
            withheld: !state.trusted,
            since_ms: visit
                .map_or(title_since_ms, |visit| visit.at_ms.min(now_ms).max(title_since_ms))
                .max(active_since_ms),
        };
        if self.windows.len() >= MAX_WINDOWS {
            self.windows.pop_front();
        }
        self.windows.push_back(state);
        read
    }
}

impl Current {
    fn new(title: &str, now_ms: i64) -> Self {
        Self {
            title: title.to_owned(),
            title_since_ms: now_ms,
            files: Vec::new(),
            searched: Vec::new(),
            visit: None,
        }
    }

    /// Searches the databases that changed since the last search, keeping the
    /// newest visit. An unfinished read is retried on the next poll.
    fn search(&mut self) {
        let titles = page_titles(&self.title);
        if titles.is_empty() {
            return;
        }
        for path in &self.files {
            let Some(stamp) = stamp(path) else { continue };
            if self.searched.contains(&stamp) {
                continue;
            }
            let Some(found) = search_file(path, &titles) else { continue };
            if self::stamp(path).as_ref() != Some(&stamp) {
                continue;
            }
            self.searched.retain(|searched| searched.path != stamp.path);
            self.searched.push(stamp);
            if let Some(found) = found
                && self.visit.as_ref().is_none_or(|visit| visit.at_ms <= found.at_ms)
            {
                self.visit = Some(found);
            }
        }
    }
}

/// Whether a visit was made in the active window for the title it shows: after
/// the window became active, and just before the title appeared. A page opened
/// in a normal window moments before switching to a private one doesn't count.
fn opened_here(visit_ms: i64, window_since_ms: i64, title_since_ms: i64) -> bool {
    visit_ms >= window_since_ms - NOTICE_MS
        && visit_ms >= title_since_ms - SLOW_LOAD_MS
        && visit_ms <= title_since_ms + NOTICE_MS
}

/// The page titles a window title may stand for. Chromium appends its own name
/// (`Page - Vivaldi`); Edge also puts the profile's name before that.
fn page_titles(window_title: &str) -> Vec<String> {
    let Some((page, browser)) = window_title.rsplit_once(" - ") else {
        return Vec::new();
    };
    let mut titles = vec![page.trim().to_owned()];
    if browser.ends_with("Edge")
        && let Some((page, _profile)) = page.rsplit_once(" - ")
    {
        titles.push(page.trim().to_owned());
    }
    titles.retain(|title| !title.is_empty());
    titles
}

/// Drops a leading unread counter: `(3) Inbox` becomes `Inbox`.
fn without_counter(title: &str) -> &str {
    title
        .strip_prefix('(')
        .and_then(|rest| rest.split_once(") "))
        .filter(|(count, _)| count.starts_with(|ch: char| ch.is_ascii_digit()))
        .map_or(title, |(_, rest)| rest)
}

fn journal_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push("-journal");
    PathBuf::from(name)
}

/// Whether a transaction is being written. Chromium keeps its journal file and
/// empties it, or zeroes its header, once the transaction is done.
fn transaction_open(path: &Path) -> bool {
    let mut header = [0_u8; 8];
    match File::open(journal_path(path)) {
        Ok(mut journal) => journal.read(&mut header).is_ok_and(|read| read > 0) && header != [0; 8],
        Err(_) => false,
    }
}

/// The file's current version, or `None` while it can't be read safely.
fn stamp(path: &Path) -> Option<Stamp> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_HISTORY_BYTES || transaction_open(path) {
        return None;
    }
    Some(Stamp { path: path.to_owned(), modified: metadata.modified().ok()?, len: metadata.len() })
}

/// The newest visit to a page with one of `titles`. The outer `None` means the
/// file couldn't be read.
fn search_file(path: &Path, titles: &[String]) -> Option<Option<Visit>> {
    let mut uri = url::Url::from_file_path(path).ok()?;
    uri.set_query(Some("immutable=1"));
    let connection = Connection::open_with_flags(
        uri.as_str(),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let mut statement = connection
        .prepare(
            "SELECT url, last_visit_time FROM urls
             WHERE title = ?1 OR title = ?2
                OR (title GLOB '([0-9]*) *' AND substr(title, instr(title, ') ') + 2) = ?2)
             ORDER BY last_visit_time DESC LIMIT 1",
        )
        .ok()?;
    for title in titles {
        let visit = statement
            .query_row(params![title, without_counter(title)], |row| {
                Ok(Visit { url: row.get(0)?, at_ms: row.get::<_, i64>(1)? / 1_000 - CHROMIUM_EPOCH_MS })
            })
            .optional()
            .ok()?;
        if visit.is_some() {
            return Some(visit);
        }
    }
    Some(None)
}

/// The `History` files a browser process has open, which covers every loaded
/// profile wherever its data directory is.
#[cfg(target_os = "linux")]
pub(crate) fn open_history_files(pid: i32) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(format!("/proc/{pid}/fd")) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .take(8_192)
        .flatten()
        .filter_map(|entry| fs::read_link(entry.path()).ok())
        .filter(|path| path.is_absolute() && path.file_name().is_some_and(|name| name == "History"))
        .collect();
    files.sort();
    files.dedup();
    files
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    const T0: i64 = 1_790_000_000_000;

    struct Profile {
        dir: PathBuf,
        writer: Connection,
    }

    impl Profile {
        fn new() -> Self {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let dir = std::env::temp_dir().join(format!(
                "quay history #{} {}%?",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&dir).unwrap();
            let writer = Connection::open(dir.join("History")).unwrap();
            // As Chromium opens it: one process, an exclusive lock.
            writer.execute_batch("PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=TRUNCATE;").unwrap();
            writer
                .execute_batch(
                    "CREATE TABLE urls(id INTEGER PRIMARY KEY, url LONGVARCHAR, title LONGVARCHAR,
                     last_visit_time INTEGER NOT NULL)",
                )
                .unwrap();
            Self { dir, writer }
        }

        fn files(&self) -> Vec<PathBuf> {
            vec![self.dir.join("History")]
        }

        fn visit(&self, url: &str, title: &str, at_ms: i64) {
            self.writer
                .execute(
                    "INSERT INTO urls(url, title, last_visit_time) VALUES (?1, ?2, ?3)",
                    params![url, title, (at_ms + CHROMIUM_EPOCH_MS) * 1_000],
                )
                .unwrap();
            // Coarse file clocks can give two quick writes the same time.
            let file = File::options().write(true).open(self.dir.join("History")).unwrap();
            static TICK: AtomicU32 = AtomicU32::new(1);
            let tick = u64::from(TICK.fetch_add(1, Ordering::Relaxed));
            file.set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(tick)).unwrap();
        }
    }

    impl Drop for Profile {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn url(read: &HistoryRead) -> Option<&str> {
        read.page.as_ref().and_then(|page| page.url.as_deref())
    }

    /// Opens one page in the window so it is trusted.
    fn trust(reader: &mut HistoryReader, profile: &Profile, window: u32, at: i64) {
        profile.visit("https://first.example/", "First", at);
        assert!(!reader.read(window, 9, "First - Google Chrome", at, || profile.files()).withheld);
    }

    #[test]
    fn a_page_is_withheld_until_history_has_it_then_found_while_the_browser_holds_its_lock() {
        let profile = Profile::new();
        let mut reader = HistoryReader::default();
        let title = "Release plan - Google Chrome";
        let before = reader.read(1, 9, title, T0, || profile.files());
        assert_eq!(before, HistoryRead { page: None, withheld: true, since_ms: T0 });
        profile.visit("https://docs.example/plan?token=secret#top", "Release plan", T0 - 200);
        let after = reader.read(1, 9, title, T0 + 10_000, || panic!("files are already known"));
        assert!(!after.withheld);
        assert_eq!(after.since_ms, T0);
        assert_eq!(url(&after), Some("https://docs.example/plan"));
    }

    #[test]
    fn a_trusted_window_keeps_titles_while_a_new_page_is_on_its_way() {
        let profile = Profile::new();
        let mut reader = HistoryReader::default();
        trust(&mut reader, &profile, 1, T0);
        let next = reader.read(1, 9, "Second - Google Chrome", T0 + 5_000, || profile.files());
        assert_eq!(next, HistoryRead { page: None, withheld: false, since_ms: T0 + 5_000 });
        // Trust survives switching away and back.
        reader.leave();
        assert!(!reader.read(1, 9, "Second - Google Chrome", T0 + 9_000, || profile.files()).withheld);
        // It doesn't carry over to another window or a restarted browser.
        assert!(reader.read(2, 9, "Second - Google Chrome", T0 + 9_000, || profile.files()).withheld);
        assert!(reader.read(1, 10, "Second - Google Chrome", T0 + 9_000, || profile.files()).withheld);
    }

    #[test]
    fn a_private_window_showing_a_page_already_in_history_stays_withheld() {
        let profile = Profile::new();
        let mut reader = HistoryReader::default();
        trust(&mut reader, &profile, 1, T0);
        // Visited long ago.
        profile.visit("https://search.example/", "Search", T0 - 86_400_000);
        let title = "Search - Google Chrome";
        assert!(reader.read(2, 9, title, T0 + 5_000, || profile.files()).withheld);
        // Visited in the normal window seconds before the private one opened.
        reader.leave();
        profile.visit("https://search.example/", "Search", T0 + 10_000);
        reader.read(1, 9, title, T0 + 10_000, || profile.files());
        assert!(reader.read(3, 9, title, T0 + 12_000, || profile.files()).withheld);
        // Visited again elsewhere while the private window stays open.
        profile.visit("https://search.example/", "Search", T0 + 60_000);
        assert!(reader.read(3, 9, title, T0 + 70_000, || profile.files()).withheld);
    }

    #[test]
    fn a_page_left_before_history_had_it_is_recognised_on_return() {
        let profile = Profile::new();
        let mut reader = HistoryReader::default();
        let title = "Release plan - Google Chrome";
        assert!(reader.read(1, 9, title, T0, || profile.files()).withheld);
        reader.leave();
        profile.visit("https://docs.example/plan", "Release plan", T0 - 200);
        // A private window opened meanwhile on the same page is not.
        assert!(reader.read(2, 9, title, T0 + 5_000, || profile.files()).withheld);
        reader.leave();
        let back = reader.read(1, 9, title, T0 + 60_000, || profile.files());
        assert_eq!(url(&back), Some("https://docs.example/plan"));
        // Time spent away never counts towards it.
        assert_eq!(back.since_ms, T0 + 60_000);
        // Nor is it once the private window is left and returned to.
        reader.leave();
        assert!(reader.read(2, 9, title, T0 + 90_000, || profile.files()).withheld);
    }

    #[test]
    fn a_second_page_with_the_same_title_counts_from_its_own_visit() {
        let profile = Profile::new();
        let mut reader = HistoryReader::default();
        trust(&mut reader, &profile, 1, T0);
        profile.visit("https://a.example/", "Board", T0 + 1_000);
        let title = "Board - Vivaldi";
        let first = reader.read(1, 9, title, T0 + 1_000, || profile.files());
        assert_eq!((url(&first), first.since_ms), (Some("https://a.example/"), T0 + 1_000));
        profile.visit("https://b.example/", "Board", T0 + 20_000);
        let second = reader.read(1, 9, title, T0 + 30_000, || profile.files());
        assert_eq!((url(&second), second.since_ms), (Some("https://b.example/"), T0 + 20_000));
    }

    #[test]
    fn the_newest_visit_wins_across_profiles_and_a_later_visit_replaces_it() {
        let (work, home) = (Profile::new(), Profile::new());
        let files = || [work.files(), home.files()].concat();
        let mut reader = HistoryReader::default();
        trust(&mut reader, &work, 1, T0);
        work.visit("https://work.example/", "Board", T0 + 1_000);
        home.visit("https://home.example/", "Board", T0 + 2_000);
        let title = "Board - Vivaldi";
        assert_eq!(url(&reader.read(1, 9, title, T0 + 3_000, files)), Some("https://home.example/"));
        work.visit("https://work.example/two", "Board", T0 + 20_000);
        assert_eq!(url(&reader.read(1, 9, title, T0 + 30_000, files)), Some("https://work.example/two"));
    }

    #[test]
    fn counters_are_ignored_on_either_side_and_other_titles_never_match() {
        let profile = Profile::new();
        let mut reader = HistoryReader::default();
        trust(&mut reader, &profile, 1, T0);
        profile.visit("https://mail.example/", "(2) Inbox", T0);
        profile.visit("https://chat.example/", "Chat", T0);
        let mut find =
            |title: &str| url(&reader.read(1, 9, title, T0 + 1_000, || profile.files())).map(str::to_owned);
        assert_eq!(find("(3) Inbox - Google Chrome").as_deref(), Some("https://mail.example/"));
        assert_eq!(find("Inbox - Google Chrome").as_deref(), Some("https://mail.example/"));
        assert_eq!(find("(1) Chat - Google Chrome").as_deref(), Some("https://chat.example/"));
        assert_eq!(find("Chat room - Google Chrome"), None);
        assert_eq!(find("% - Google Chrome"), None);
        assert_eq!(find("Google Chrome"), None);
    }

    #[test]
    fn pages_that_are_not_on_the_web_keep_their_title_without_a_url() {
        let profile = Profile::new();
        let mut reader = HistoryReader::default();
        profile.visit("file:///srv/notes.html", "Notes", T0);
        let read = reader.read(1, 9, "Notes - Chromium", T0, || profile.files());
        assert_eq!(read, HistoryRead { page: None, withheld: false, since_ms: T0 });
    }

    #[test]
    fn an_open_transaction_or_a_broken_file_is_retried_not_trusted() {
        let profile = Profile::new();
        let mut reader = HistoryReader::default();
        profile.visit("https://a.example/", "Page", T0);
        let title = "Page - Google Chrome";
        let journal = journal_path(&profile.dir.join("History"));
        fs::write(&journal, [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]).unwrap();
        assert!(reader.read(1, 9, title, T0, || profile.files()).withheld);
        fs::write(&journal, [0; 28]).unwrap();
        assert_eq!(
            url(&reader.read(1, 9, title, T0 + 1_000, || profile.files())),
            Some("https://a.example/")
        );

        let broken = profile.dir.join("Broken");
        fs::write(&broken, b"not a database").unwrap();
        let mut reader = HistoryReader::default();
        assert!(reader.read(1, 9, title, T0, || vec![broken, "/nowhere/History".into()]).withheld);
    }

    #[test]
    fn strips_the_browser_name_and_edges_profile_name() {
        assert_eq!(page_titles("A - B - Google Chrome"), ["A - B"]);
        assert_eq!(page_titles("A - Personal - Microsoft\u{200b} Edge"), ["A - Personal", "A"]);
        assert!(page_titles("Vivaldi").is_empty());
        assert!(page_titles(" - Vivaldi").is_empty());
        assert_eq!(without_counter("(12) A"), "A");
        assert_eq!(without_counter("(draft) A"), "(draft) A");
    }

    #[test]
    fn remembered_windows_are_bounded() {
        let profile = Profile::new();
        let mut reader = HistoryReader::default();
        profile.visit("https://first.example/", "First", T0);
        for window in 0..(MAX_WINDOWS as u32 + 5) {
            reader.read(window, 9, "First - Google Chrome", T0, || profile.files());
        }
        assert_eq!(reader.windows.len(), MAX_WINDOWS);
    }
}
