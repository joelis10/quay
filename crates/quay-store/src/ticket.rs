//! Ticket full-refresh bookkeeping.

use quay_core::Millis;
use rusqlite::{OptionalExtension, params};

use crate::{Result, Store};

impl Store {
    /// Records when the issue, all its comments and its changelog were last
    /// fetched in full.
    pub fn set_ticket_fetched_at(&self, issue_id: &str, at: Millis) -> Result<()> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "INSERT INTO ticket_fetches (issue_id, fetched_at) VALUES (?1, ?2)
             ON CONFLICT(issue_id) DO UPDATE SET fetched_at = excluded.fetched_at",
        )?;
        stmt.execute(params![issue_id, at])?;
        Ok(())
    }

    /// When the issue was last fetched in full, if ever.
    pub fn ticket_fetched_at(&self, issue_id: &str) -> Result<Option<Millis>> {
        let conn = self.lock();
        let at = conn
            .query_row(
                "SELECT fetched_at FROM ticket_fetches WHERE issue_id = ?1",
                params![issue_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(at)
    }
}
