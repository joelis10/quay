//! Locally recorded activity spans and Apps and sites rules.

use quay_core::activity::{
    ActivityRule, ActivityRuleDraft, ActivityRuleKind, ActivityRuleList, ActivitySpan, RecentActivityApp,
    RecentActivitySite, normalise_site,
};
use rusqlite::{OptionalExtension, params};
use url::Url;

use crate::{Result, Store};

/// A completed span ready to store. Spans matching an ignored rule are
/// filtered by the recorder before they ever reach this struct.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewActivitySpan {
    pub started: i64,
    pub ended: i64,
    pub app_id: String,
    pub app_name: String,
    /// Window title, or `None` when accessibility access wasn't allowed.
    pub title: Option<String>,
    /// Page URL for a browser span, when available locally.
    pub url: Option<String>,
    /// Page domain for a browser span, e.g. `docs.google.com`.
    pub site: Option<String>,
    /// Ticket key when Quay was frontmost on a ticket.
    pub ticket_key: Option<String>,
    /// Ticket summary paired with `ticket_key`.
    pub ticket_summary: Option<String>,
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|text| !text.is_empty())
}

const MAX_STORED_URL_PATH_LEN: usize = 512;

/// Defence in depth for stored URLs: re-parses, keeps only http(s) origin and
/// path, drops userinfo/query/fragment, and bounds the path length.
fn sanitise_stored_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return None;
    }
    let mut parsed = Url::parse(trimmed).ok()?;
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
    let max_len = origin_len + MAX_STORED_URL_PATH_LEN;
    let mut end = full.len().min(max_len);
    while end > origin_len && !full.is_char_boundary(end) {
        end -= 1;
    }
    Some(full[..end].to_owned())
}

struct CleanSpan<'a> {
    title: Option<&'a str>,
    url: Option<String>,
    site: Option<String>,
    ticket_key: Option<&'a str>,
    ticket_summary: Option<&'a str>,
}

/// Applies the shared site normaliser and URL sanitiser before storage.
fn clean_span(span: &NewActivitySpan) -> CleanSpan<'_> {
    let url = non_empty(span.url.as_deref()).and_then(sanitise_stored_url);
    let site = non_empty(span.site.as_deref()).and_then(|site| normalise_site(site).ok()).or_else(|| {
        let stored = url.as_deref()?;
        let parsed = Url::parse(stored).ok()?;
        let host = parsed.host_str()?;
        normalise_site(host).ok()
    });
    CleanSpan {
        title: non_empty(span.title.as_deref()),
        url,
        site,
        ticket_key: non_empty(span.ticket_key.as_deref()),
        ticket_summary: non_empty(span.ticket_summary.as_deref()),
    }
}

fn list_str(list: ActivityRuleList) -> &'static str {
    match list {
        ActivityRuleList::Ignore => "ignore",
        ActivityRuleList::Only => "only",
    }
}

fn kind_str(kind: ActivityRuleKind) -> &'static str {
    match kind {
        ActivityRuleKind::App => "app",
        ActivityRuleKind::Title => "title",
        ActivityRuleKind::Site => "site",
    }
}

fn parse_list(raw: &str) -> Option<ActivityRuleList> {
    match raw {
        "ignore" => Some(ActivityRuleList::Ignore),
        "only" => Some(ActivityRuleList::Only),
        _ => None,
    }
}

fn parse_kind(raw: &str) -> Option<ActivityRuleKind> {
    match raw {
        "app" => Some(ActivityRuleKind::App),
        "title" => Some(ActivityRuleKind::Title),
        "site" => Some(ActivityRuleKind::Site),
        _ => None,
    }
}

impl Store {
    /// Inserts completed spans in one transaction. Degenerate spans
    /// (`ended <= started`) are skipped. Empty text fields are stored as NULL.
    pub fn insert_activity_spans(&self, spans: &[NewActivitySpan]) -> Result<()> {
        if spans.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        {
            let mut insert = tx.prepare_cached(
                "INSERT INTO activity_spans
                 (started, ended, app_id, app_name, title, url, site, ticket_key, ticket_summary)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )?;
            for span in spans {
                if span.ended <= span.started {
                    continue;
                }
                let clean = clean_span(span);
                insert.execute(params![
                    span.started,
                    span.ended,
                    span.app_id,
                    span.app_name,
                    clean.title,
                    clean.url,
                    clean.site,
                    clean.ticket_key,
                    clean.ticket_summary
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Inserts one span and returns its row id. Degenerate spans return 0.
    pub fn insert_activity_span(&self, span: &NewActivitySpan) -> Result<i64> {
        if span.ended <= span.started {
            return Ok(0);
        }
        let clean = clean_span(span);
        let conn = self.lock();
        conn.execute(
            "INSERT INTO activity_spans
             (started, ended, app_id, app_name, title, url, site, ticket_key, ticket_summary)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                span.started,
                span.ended,
                span.app_id,
                span.app_name,
                clean.title,
                clean.url,
                clean.site,
                clean.ticket_key,
                clean.ticket_summary
            ],
        )?;
        Ok(conn.last_insert_rowid())
    }

    /// Extends or trims the stored end of a span that is still open.
    pub fn update_activity_span_end(&self, id: i64, ended: i64) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "UPDATE activity_spans SET ended = ?1 WHERE id = ?2 AND ended > started",
            params![ended, id],
        )?;
        Ok(())
    }

    /// Removes one span by row id (used when a flushed open snapshot closes
    /// and is replaced by its final span, or is dropped by a rule change).
    pub fn delete_activity_span(&self, id: i64) -> Result<()> {
        let conn = self.lock();
        conn.execute("DELETE FROM activity_spans WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// Spans overlapping `[from_ms, to_ms)`, ordered by start time then id.
    pub fn activity_spans(&self, from_ms: i64, to_ms: i64) -> Result<Vec<ActivitySpan>> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT id, started, ended, app_id, app_name, title, url, site, ticket_key, ticket_summary
             FROM activity_spans
             WHERE ended > ?1 AND started < ?2
             ORDER BY started, id",
        )?;
        let rows = stmt.query_map(params![from_ms, to_ms], |row| {
            Ok(ActivitySpan {
                id: row.get(0)?,
                started: row.get(1)?,
                ended: row.get(2)?,
                app_id: row.get(3)?,
                app_name: row.get(4)?,
                title: row.get(5)?,
                url: row.get(6)?,
                site: row.get(7)?,
                ticket_key: row.get(8)?,
                ticket_summary: row.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Deletes spans overlapping `[from_ms, to_ms)`. Returns rows removed.
    pub fn delete_activity_day(&self, from_ms: i64, to_ms: i64) -> Result<usize> {
        let conn = self.lock();
        let deleted = conn.execute(
            "DELETE FROM activity_spans WHERE ended > ?1 AND started < ?2",
            params![from_ms, to_ms],
        )?;
        Ok(deleted)
    }

    /// Retention: removes spans that ended at or before `cutoff`.
    pub fn prune_activity_before(&self, cutoff: i64) -> Result<usize> {
        let conn = self.lock();
        let deleted = conn.execute("DELETE FROM activity_spans WHERE ended <= ?1", params![cutoff])?;
        Ok(deleted)
    }

    /// Rules in creation order.
    pub fn activity_rules(&self) -> Result<Vec<ActivityRule>> {
        let conn = self.lock();
        let mut stmt =
            conn.prepare_cached("SELECT id, list, kind, name, value FROM activity_rules ORDER BY id")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (id, list, kind, name, value) = row?;
            match (parse_list(&list), parse_kind(&kind)) {
                (Some(list), Some(kind)) => out.push(ActivityRule { id, list, kind, name, value }),
                _ => tracing::warn!("skipping activity rule with an unknown list or kind"),
            }
        }
        Ok(out)
    }

    /// Adds a rule, or updates the name of an existing identical rule
    /// (case-insensitive value). Site values are stored normalised. Returns
    /// the stored rule.
    pub fn save_activity_rule(&self, draft: &ActivityRuleDraft, created: i64) -> Result<ActivityRule> {
        let name = draft.name.trim().to_owned();
        let raw_value = draft.value.trim().to_owned();
        let value = match draft.kind {
            ActivityRuleKind::Site => normalise_site(&raw_value).unwrap_or(raw_value),
            ActivityRuleKind::App | ActivityRuleKind::Title => raw_value,
        };
        let list = list_str(draft.list);
        let kind = kind_str(draft.kind);
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let existing: Option<i64> = tx
            .query_row(
                "SELECT id FROM activity_rules
                 WHERE list = ?1 AND kind = ?2 AND value = ?3 COLLATE NOCASE",
                params![list, kind, value],
                |row| row.get(0),
            )
            .optional()?;
        let id = if let Some(id) = existing {
            tx.execute("UPDATE activity_rules SET name = ?1 WHERE id = ?2", params![name, id])?;
            id
        } else {
            tx.execute(
                "INSERT INTO activity_rules (list, kind, name, value, created)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![list, kind, name, value, created],
            )?;
            tx.last_insert_rowid()
        };
        tx.commit()?;
        Ok(ActivityRule { id, list: draft.list, kind: draft.kind, name, value })
    }

    /// Removes one rule. Returns whether a row was removed.
    pub fn delete_activity_rule(&self, id: i64) -> Result<bool> {
        let conn = self.lock();
        let removed = conn.execute("DELETE FROM activity_rules WHERE id = ?1", params![id])?;
        Ok(removed > 0)
    }

    /// Applications seen most recently, for rule suggestions.
    pub fn recent_activity_apps(&self, limit: usize) -> Result<Vec<RecentActivityApp>> {
        let limit = i64::try_from(limit.clamp(1, 50)).unwrap_or(20);
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT s.app_id, s.app_name, s.ended
             FROM activity_spans s
             JOIN (
                 SELECT app_id, MAX(ended) AS latest
                 FROM activity_spans
                 WHERE ticket_key IS NULL
                 GROUP BY app_id
             ) m ON m.app_id = s.app_id AND m.latest = s.ended
             WHERE s.ticket_key IS NULL
             GROUP BY s.app_id
             ORDER BY s.ended DESC, s.app_name COLLATE NOCASE
             LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit], |row| {
            Ok(RecentActivityApp { app_id: row.get(0)?, app_name: row.get(1)?, last_used: row.get(2)? })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Websites seen most recently, for site rule suggestions.
    pub fn recent_activity_sites(&self, limit: usize) -> Result<Vec<RecentActivitySite>> {
        let limit = i64::try_from(limit.clamp(1, 50)).unwrap_or(20);
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT site, MAX(ended) AS latest
             FROM activity_spans
             WHERE site IS NOT NULL AND site <> ''
             GROUP BY site
             ORDER BY latest DESC, site COLLATE NOCASE
             LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit], |row| {
            Ok(RecentActivitySite { site: row.get(0)?, last_used: row.get(1)? })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(list: ActivityRuleList, kind: ActivityRuleKind, name: &str, value: &str) -> ActivityRuleDraft {
        ActivityRuleDraft { list, kind, name: name.into(), value: value.into() }
    }

    fn span(started: i64, ended: i64, app: &str, title: Option<&str>) -> NewActivitySpan {
        NewActivitySpan {
            started,
            ended,
            app_id: format!("id.{app}"),
            app_name: app.into(),
            title: title.map(str::to_owned),
            url: None,
            site: None,
            ticket_key: None,
            ticket_summary: None,
        }
    }

    #[test]
    fn spans_round_trip_overlap_and_delete() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        store
            .insert_activity_spans(&[
                span(1_000, 6_000, "Code", Some("main.rs")),
                span(6_000, 10_000, "Code", None),
                span(20_000, 25_000, "Chrome", Some("Quay")),
                // degenerate spans are dropped
                span(30_000, 30_000, "Bad", None),
            ])
            .unwrap();

        let day = store.activity_spans(0, 100_000).unwrap();
        assert_eq!(day.len(), 3);
        assert_eq!(day[0].title.as_deref(), Some("main.rs"));
        assert_eq!(day[1].title, None);

        // Overlap query: a span straddling the boundary is included.
        let overlap = store.activity_spans(5_000, 7_000).unwrap();
        assert_eq!(overlap.len(), 2);
        let later = store.activity_spans(10_000, 20_000).unwrap();
        assert!(later.is_empty());

        assert_eq!(store.delete_activity_day(0, 15_000).unwrap(), 2);
        assert_eq!(store.activity_spans(0, 100_000).unwrap().len(), 1);
    }

    #[test]
    fn website_and_ticket_fields_round_trip_and_feed_recent_sites() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        let mut browser = span(1_000, 10_000, "Chrome", Some("Jira board"));
        browser.url = Some("https://jira.example.atlassian.net/browse/ABC-12".into());
        browser.site = Some("jira.example.atlassian.net".into());
        let mut ticket = span(10_000, 20_000, "Quay", None);
        ticket.ticket_key = Some("ABC-12".into());
        ticket.ticket_summary = Some("Fix the footer".into());
        let mut older = span(20_000, 30_000, "Firefox", Some("Docs"));
        older.site = Some("docs.example.com".into());
        store.insert_activity_spans(&[browser, ticket, older]).unwrap();

        let day = store.activity_spans(0, 100_000).unwrap();
        assert_eq!(day.len(), 3);
        assert_eq!(day[0].url.as_deref(), Some("https://jira.example.atlassian.net/browse/ABC-12"));
        assert_eq!(day[0].site.as_deref(), Some("jira.example.atlassian.net"));
        assert_eq!(day[1].ticket_key.as_deref(), Some("ABC-12"));
        assert_eq!(day[1].ticket_summary.as_deref(), Some("Fix the footer"));
        assert_eq!(day[1].title, None);

        let sites = store.recent_activity_sites(10).unwrap();
        assert_eq!(sites.len(), 2);
        assert_eq!(sites[0].site, "docs.example.com");
        assert_eq!(sites[0].last_used, 30_000);
        assert_eq!(sites[1].site, "jira.example.atlassian.net");
        assert_eq!(store.recent_activity_sites(1).unwrap().len(), 1);

        // Empty fields are stored as NULL rather than empty strings.
        let mut blank = span(40_000, 50_000, "Chrome", Some(""));
        blank.url = Some("  ".into());
        blank.site = Some("".into());
        blank.ticket_key = Some(" ".into());
        blank.ticket_summary = Some(String::new());
        let id = store.insert_activity_span(&blank).unwrap();
        assert!(id > 0);
        let row = store.activity_spans(40_000, 50_000).unwrap();
        assert_eq!(row.len(), 1);
        assert_eq!(row[0].title, None);
        assert_eq!(row[0].url, None);
        assert_eq!(row[0].site, None);
        assert_eq!(row[0].ticket_key, None);
        assert_eq!(row[0].ticket_summary, None);
    }

    #[test]
    fn stored_urls_and_sites_are_sanitised_again_and_idn_sites_become_punycode() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        let mut page_span = span(1_000, 5_000, "Chrome", Some("Page"));
        page_span.url = Some("https://user:pw@Example.com:8443/a/b?code=secret#token".into());
        page_span.site = Some("https://www.Bücher.example/path".into());
        let mut invalid = span(6_000, 7_000, "Chrome", Some("Bad"));
        invalid.url = Some("javascript:alert(1)".into());
        invalid.site = Some("not a domain".into());
        store.insert_activity_spans(&[page_span, invalid]).unwrap();
        let rows = store.activity_spans(0, 20_000).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].url.as_deref(), Some("https://example.com:8443/a/b"));
        assert_eq!(rows[0].site.as_deref(), Some("xn--bcher-kva.example"));
        assert_eq!(rows[1].url, None);
        assert_eq!(rows[1].site, None);
        // URL derived site also normalises IDN when site is omitted.
        let mut derived = span(8_000, 9_000, "Chrome", None);
        derived.url = Some("https://www.bücher.example/books?x=1#y".into());
        store.insert_activity_span(&derived).unwrap();
        let rows = store.activity_spans(8_000, 9_000).unwrap();
        assert_eq!(rows[0].url.as_deref(), Some("https://www.xn--bcher-kva.example/books"));
        assert_eq!(rows[0].site.as_deref(), Some("xn--bcher-kva.example"));
    }

    #[test]
    fn rules_add_update_remove_and_recent_apps() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        let a = store
            .save_activity_rule(
                &draft(ActivityRuleList::Ignore, ActivityRuleKind::App, "Spotify", "com.spotify.client"),
                1,
            )
            .unwrap();
        // Same list, kind and value (case-insensitive) updates the name instead of duplicating.
        let b = store
            .save_activity_rule(
                &draft(ActivityRuleList::Ignore, ActivityRuleKind::App, "Music", "COM.SPOTIFY.CLIENT"),
                2,
            )
            .unwrap();
        assert_eq!(a.id, b.id);
        assert_eq!(b.name, "Music");
        let c = store
            .save_activity_rule(
                &draft(ActivityRuleList::Ignore, ActivityRuleKind::Title, "Private windows", "Private"),
                3,
            )
            .unwrap();
        // Same value under Only is a separate rule.
        let d = store
            .save_activity_rule(&draft(ActivityRuleList::Only, ActivityRuleKind::App, "Code", "id.Code"), 4)
            .unwrap();
        assert_ne!(c.id, d.id);
        // Site rules are stored and normalised.
        let site = store
            .save_activity_rule(
                &draft(
                    ActivityRuleList::Ignore,
                    ActivityRuleKind::Site,
                    "YouTube",
                    "https://www.YouTube.com/feed",
                ),
                5,
            )
            .unwrap();
        assert_eq!(site.kind, ActivityRuleKind::Site);
        assert_eq!(site.value, "youtube.com");
        let renamed = store
            .save_activity_rule(
                &draft(ActivityRuleList::Ignore, ActivityRuleKind::Site, "Video", "youtube.com"),
                6,
            )
            .unwrap();
        assert_eq!(renamed.id, site.id);

        let rules = store.activity_rules().unwrap();
        assert_eq!(rules.len(), 4);
        assert_eq!(rules[0].name, "Music");
        assert_eq!(rules[0].value, "com.spotify.client");
        assert!(store.delete_activity_rule(c.id).unwrap());
        assert!(!store.delete_activity_rule(c.id).unwrap());
        assert_eq!(store.activity_rules().unwrap().len(), 3);

        store
            .insert_activity_spans(&[
                span(1_000, 2_000, "Code", None),
                span(2_000, 3_000, "Chrome", Some("Quay")),
                span(4_000, 5_000, "Code", None),
            ])
            .unwrap();
        let recent = store.recent_activity_apps(10).unwrap();
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0].app_id, "id.Code");
        assert_eq!(recent[0].last_used, 5_000);
        assert_eq!(recent[1].app_id, "id.Chrome");
    }

    #[test]
    fn retention_prunes_spans_older_than_cutoff() {
        let store = Store::open_in_memory().unwrap_or_else(|e| panic!("store: {e}"));
        store
            .insert_activity_spans(&[
                span(100, 200, "Old", None),
                span(200, 500, "Kept", None),
                span(500, 600, "New", None),
            ])
            .unwrap();
        assert_eq!(store.prune_activity_before(500).unwrap(), 2);
        let left = store.activity_spans(0, 1_000).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].app_name, "New");
    }
}
