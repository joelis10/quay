//! AI result cache, daily automatic request counts and per-ticket overrides
//! for sensitive-word matches.

use quay_core::Millis;
use rusqlite::{OptionalExtension, params};

use crate::{Result, Store};

type CacheRow = (String, Option<Millis>, Option<u32>, Millis, Millis);

/// A cached AI result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiCacheEntry {
    pub payload: String,
    pub created_at: Millis,
    pub expires_at: Millis,
}

/// Fields stored alongside a cached result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AiCacheMeta<'a> {
    pub cache_key: &'a str,
    pub feature: &'a str,
    pub provider: &'a str,
    pub model: &'a str,
    pub issue_key: Option<&'a str>,
    pub issue_updated: Option<Millis>,
    pub comment_count: Option<u32>,
    pub created_at: Millis,
    pub expires_at: Millis,
}

impl Store {
    /// Reads a cache entry if it is unexpired and, for ticket-scoped results,
    /// the ticket's `updated` time and comment count still match.
    pub fn get_ai_cache(
        &self,
        cache_key: &str,
        issue_updated: Option<Millis>,
        comment_count: Option<u32>,
        now: Millis,
    ) -> Result<Option<AiCacheEntry>> {
        let conn = self.lock();
        let row: Option<CacheRow> = conn
            .query_row(
                "SELECT payload, issue_updated, comment_count, created_at, expires_at
                 FROM ai_cache WHERE cache_key = ?1",
                params![cache_key],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
            )
            .optional()?;
        let Some((payload, stored_updated, stored_comments, created_at, expires_at)) = row else {
            return Ok(None);
        };
        if expires_at <= now {
            return Ok(None);
        }
        if let Some(expected) = issue_updated
            && stored_updated != Some(expected)
        {
            return Ok(None);
        }
        if let Some(expected) = comment_count
            && stored_comments != Some(expected)
        {
            return Ok(None);
        }
        Ok(Some(AiCacheEntry { payload, created_at, expires_at }))
    }

    /// Inserts or replaces one cache entry.
    pub fn put_ai_cache(&self, meta: AiCacheMeta<'_>, payload: &str) -> Result<()> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "INSERT INTO ai_cache (
                 cache_key, feature, provider, model, issue_key, issue_updated,
                 comment_count, payload, created_at, expires_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(cache_key) DO UPDATE SET
                 feature = excluded.feature,
                 provider = excluded.provider,
                 model = excluded.model,
                 issue_key = excluded.issue_key,
                 issue_updated = excluded.issue_updated,
                 comment_count = excluded.comment_count,
                 payload = excluded.payload,
                 created_at = excluded.created_at,
                 expires_at = excluded.expires_at",
        )?;
        stmt.execute(params![
            meta.cache_key,
            meta.feature,
            meta.provider,
            meta.model,
            meta.issue_key,
            meta.issue_updated,
            meta.comment_count.map(i64::from),
            payload,
            meta.created_at,
            meta.expires_at,
        ])?;
        Ok(())
    }

    /// Deletes expired cache entries. Returns how many were removed.
    pub fn prune_ai_cache(&self, now: Millis) -> Result<usize> {
        let conn = self.lock();
        Ok(conn.execute("DELETE FROM ai_cache WHERE expires_at <= ?1", params![now])?)
    }

    /// Automatic requests counted for `day` (`YYYY-MM-DD` in local time).
    pub fn ai_usage_count(&self, day: &str) -> Result<u32> {
        let conn = self.lock();
        let count: Option<i64> = conn
            .query_row("SELECT requests FROM ai_usage WHERE day = ?1", params![day], |row| row.get(0))
            .optional()?;
        Ok(count.map_or(0, |count| u32::try_from(count).unwrap_or(u32::MAX)))
    }

    /// Adds one to the day's count and returns the new total.
    pub fn ai_usage_increment(&self, day: &str) -> Result<u32> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO ai_usage (day, requests) VALUES (?1, 1)
             ON CONFLICT(day) DO UPDATE SET requests = requests + 1",
            params![day],
        )?;
        let count: i64 =
            conn.query_row("SELECT requests FROM ai_usage WHERE day = ?1", params![day], |row| row.get(0))?;
        Ok(u32::try_from(count).unwrap_or(u32::MAX))
    }

    /// Stores the "turn AI on for this ticket" override.
    pub fn set_ai_override(&self, issue_key: &str, word: &str, created_at: Millis) -> Result<()> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "INSERT INTO ai_overrides (issue_key, word, created_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(issue_key) DO UPDATE SET word = excluded.word, created_at = excluded.created_at",
        )?;
        stmt.execute(params![issue_key, word, created_at])?;
        Ok(())
    }

    /// Removes a ticket's override, if any.
    pub fn clear_ai_override(&self, issue_key: &str) -> Result<()> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached("DELETE FROM ai_overrides WHERE issue_key = ?1")?;
        stmt.execute(params![issue_key])?;
        Ok(())
    }

    /// The sensitive word overridden for a ticket, if any.
    pub fn get_ai_override(&self, issue_key: &str) -> Result<Option<String>> {
        let conn = self.lock();
        let word: Option<String> = conn
            .query_row("SELECT word FROM ai_overrides WHERE issue_key = ?1", params![issue_key], |row| {
                row.get(0)
            })
            .optional()?;
        Ok(word)
    }

    /// Every override, ordered by ticket key.
    pub fn list_ai_overrides(&self) -> Result<Vec<(String, String)>> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached("SELECT issue_key, word FROM ai_overrides ORDER BY issue_key")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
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

    #[test]
    fn cache_round_trip_and_ttl() {
        let store = Store::open_in_memory().unwrap();
        let meta = AiCacheMeta {
            cache_key: "abc",
            feature: "summary",
            provider: "opencode-go",
            model: "glm-5.3",
            issue_key: Some("HAL-1"),
            issue_updated: Some(100),
            comment_count: Some(3),
            created_at: 1_000,
            expires_at: 2_000,
        };
        store.put_ai_cache(meta, r#"{"ok":true}"#).unwrap();
        let hit = store.get_ai_cache("abc", Some(100), Some(3), 1_500).unwrap().unwrap();
        assert_eq!(hit.payload, r#"{"ok":true}"#);
        assert_eq!(hit.created_at, 1_000);
        assert!(store.get_ai_cache("abc", Some(101), Some(3), 1_500).unwrap().is_none());
        assert!(store.get_ai_cache("abc", Some(100), Some(4), 1_500).unwrap().is_none());
        assert!(store.get_ai_cache("abc", Some(100), Some(3), 2_000).unwrap().is_none());
        assert_eq!(store.prune_ai_cache(2_000).unwrap(), 1);
        assert!(store.get_ai_cache("abc", Some(100), Some(3), 1_500).unwrap().is_none());
    }

    #[test]
    fn usage_counts_accumulate_per_day() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.ai_usage_count("2026-12-18").unwrap(), 0);
        assert_eq!(store.ai_usage_increment("2026-12-18").unwrap(), 1);
        assert_eq!(store.ai_usage_increment("2026-12-18").unwrap(), 2);
        assert_eq!(store.ai_usage_increment("2026-12-19").unwrap(), 1);
        assert_eq!(store.ai_usage_count("2026-12-18").unwrap(), 2);
        assert_eq!(store.ai_usage_count("2026-12-19").unwrap(), 1);
    }

    #[test]
    fn overrides_are_reversible() {
        let store = Store::open_in_memory().unwrap();
        assert!(store.get_ai_override("HAL-1").unwrap().is_none());
        store.set_ai_override("HAL-1", "password", 10).unwrap();
        store.set_ai_override("HAL-2", "MFA", 11).unwrap();
        assert_eq!(store.get_ai_override("HAL-1").unwrap().as_deref(), Some("password"));
        assert_eq!(
            store.list_ai_overrides().unwrap(),
            vec![("HAL-1".to_owned(), "password".to_owned()), ("HAL-2".to_owned(), "MFA".to_owned())]
        );
        store.clear_ai_override("HAL-1").unwrap();
        store.clear_ai_override("HAL-1").unwrap();
        assert!(store.get_ai_override("HAL-1").unwrap().is_none());
        assert_eq!(store.list_ai_overrides().unwrap().len(), 1);
    }

    #[test]
    fn clearing_synced_data_clears_ai_cache_and_overrides_but_keeps_usage() {
        let store = Store::open_in_memory().unwrap();
        store
            .put_ai_cache(
                AiCacheMeta {
                    cache_key: "k",
                    feature: "tidy",
                    provider: "other",
                    model: "m",
                    issue_key: None,
                    issue_updated: None,
                    comment_count: None,
                    created_at: 1,
                    expires_at: i64::MAX,
                },
                "payload",
            )
            .unwrap();
        store.set_ai_override("HAL-1", "password", 1).unwrap();
        store.ai_usage_increment("2026-12-18").unwrap();
        store.clear_synced_data().unwrap();
        assert!(store.get_ai_cache("k", None, None, 2).unwrap().is_none());
        assert!(store.list_ai_overrides().unwrap().is_empty());
        assert_eq!(store.ai_usage_count("2026-12-18").unwrap(), 1);
    }
}
