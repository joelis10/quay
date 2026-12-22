//! Query membership: which cached issues match a synced JQL query.

use std::collections::HashMap;

use quay_core::Millis;
use rusqlite::types::Value;
use rusqlite::{OptionalExtension, params, params_from_iter};

use crate::{Result, Store};

impl Store {
    /// Replaces the members of `query` and records when it was synced.
    /// Ids not present in the issues table are skipped rather than failing.
    pub fn set_query_members(&self, query: &str, issue_ids: &[String], synced_at: Millis) -> Result<()> {
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        tx.execute("DELETE FROM query_members WHERE query = ?1", params![query])?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT OR IGNORE INTO query_members (query, issue_id)
                 SELECT ?1, id FROM issues WHERE id = ?2",
            )?;
            for id in issue_ids {
                stmt.execute(params![query, id])?;
            }
        }
        tx.execute(
            "INSERT INTO query_syncs (query, synced_at) VALUES (?1, ?2)
             ON CONFLICT(query) DO UPDATE SET synced_at = excluded.synced_at",
            params![query, synced_at],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// When `query` was last synced, or `None` if never.
    pub fn query_synced_at(&self, query: &str) -> Result<Option<Millis>> {
        let conn = self.lock();
        let at = conn
            .query_row("SELECT synced_at FROM query_syncs WHERE query = ?1", params![query], |r| r.get(0))
            .optional()?;
        Ok(at)
    }

    /// Ids of the issues currently matching `query`, sorted.
    pub fn query_member_ids(&self, query: &str) -> Result<Vec<String>> {
        let conn = self.lock();
        let mut stmt =
            conn.prepare_cached("SELECT issue_id FROM query_members WHERE query = ?1 ORDER BY issue_id")?;
        let rows = stmt.query_map(params![query], |r| r.get(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Number of issues currently matching `query`.
    pub fn query_member_count(&self, query: &str) -> Result<u32> {
        let conn = self.lock();
        let n: i64 =
            conn.query_row("SELECT COUNT(*) FROM query_members WHERE query = ?1", params![query], |r| {
                r.get(0)
            })?;
        Ok(u32::try_from(n).unwrap_or(u32::MAX))
    }

    /// Drops membership and sync records for queries no longer watched.
    pub fn retain_queries(&self, keep: &[String]) -> Result<usize> {
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        let removed = if keep.is_empty() {
            tx.execute("DELETE FROM query_syncs", [])?;
            tx.execute("DELETE FROM query_members", [])?
        } else {
            let ph = vec!["?"; keep.len()].join(", ");
            let args: Vec<Value> = keep.iter().cloned().map(Value::Text).collect();
            tx.execute(
                &format!("DELETE FROM query_syncs WHERE query NOT IN ({ph})"),
                params_from_iter(args.iter()),
            )?;
            tx.execute(
                &format!("DELETE FROM query_members WHERE query NOT IN ({ph})"),
                params_from_iter(args.iter()),
            )?
        };
        tx.commit()?;
        Ok(removed)
    }

    /// The cached `updated` time for each of `ids` that is cached.
    pub fn updated_times(&self, ids: &[String]) -> Result<HashMap<String, Millis>> {
        let mut out = HashMap::new();
        if ids.is_empty() {
            return Ok(out);
        }
        let conn = self.lock();
        // Chunked to stay well under SQLite's bound-parameter limit.
        for chunk in ids.chunks(500) {
            let ph = vec!["?"; chunk.len()].join(", ");
            let mut stmt = conn.prepare(&format!("SELECT id, updated FROM issues WHERE id IN ({ph})"))?;
            let args: Vec<Value> = chunk.iter().cloned().map(Value::Text).collect();
            let rows =
                stmt.query_map(params_from_iter(args.iter()), |r| Ok((r.get::<_, String>(0)?, r.get(1)?)))?;
            for row in rows {
                let (id, at) = row?;
                out.insert(id, at);
            }
        }
        Ok(out)
    }
}
