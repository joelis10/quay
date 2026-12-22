//! Tempo worklogs.

use quay_core::{Millis, Worklog};
use rusqlite::{Connection, Row, params};

use crate::{Result, Store};

fn map_worklog(row: &Row<'_>) -> rusqlite::Result<Worklog> {
    let duration: i64 = row.get(4)?;
    let duration_seconds = u32::try_from(duration).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Integer, Box::new(e))
    })?;
    Ok(Worklog {
        tempo_id: row.get(0)?,
        issue_id: row.get(1)?,
        author_account_id: row.get(2)?,
        started: row.get(3)?,
        duration_seconds,
        description: row.get(5)?,
        updated: row.get(6)?,
    })
}

fn upsert_into(conn: &Connection, worklogs: &[Worklog]) -> rusqlite::Result<()> {
    if worklogs.is_empty() {
        return Ok(());
    }
    let mut stmt = conn.prepare_cached(
        "INSERT INTO worklogs (
             tempo_id, issue_id, author_account_id, started, duration_seconds, description, updated
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(tempo_id) DO UPDATE SET
             issue_id = excluded.issue_id,
             author_account_id = excluded.author_account_id,
             started = excluded.started,
             duration_seconds = excluded.duration_seconds,
             description = excluded.description,
             updated = excluded.updated",
    )?;
    for worklog in worklogs {
        stmt.execute(params![
            worklog.tempo_id,
            worklog.issue_id,
            worklog.author_account_id,
            worklog.started,
            i64::from(worklog.duration_seconds),
            worklog.description,
            worklog.updated,
        ])?;
    }
    Ok(())
}

impl Store {
    /// Inserts or updates worklogs in a single transaction.
    pub fn upsert_worklogs(&self, worklogs: &[Worklog]) -> Result<()> {
        if worklogs.is_empty() {
            return Ok(());
        }
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        upsert_into(&tx, worklogs)?;
        tx.commit()?;
        Ok(())
    }

    /// Replaces one author's worklogs started in `[from, to)` in a single
    /// transaction: the author's rows in that window are deleted and
    /// `worklogs` is upserted, so worklogs no longer present disappear.
    pub fn replace_worklogs(
        &self,
        author_account_id: &str,
        from: Millis,
        to: Millis,
        worklogs: &[Worklog],
    ) -> Result<()> {
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        tx.execute(
            "DELETE FROM worklogs
             WHERE author_account_id = ?1 AND started >= ?2 AND started < ?3",
            params![author_account_id, from, to],
        )?;
        upsert_into(&tx, worklogs)?;
        tx.commit()?;
        Ok(())
    }

    /// Deletes every worklog. Returns the number deleted.
    pub fn clear_worklogs(&self) -> Result<usize> {
        let conn = self.lock();
        let deleted = conn.execute("DELETE FROM worklogs", [])?;
        Ok(deleted)
    }

    /// Deletes a worklog by Tempo id.
    pub fn delete_worklog(&self, tempo_id: &str) -> Result<()> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached("DELETE FROM worklogs WHERE tempo_id = ?1")?;
        stmt.execute(params![tempo_id])?;
        Ok(())
    }

    /// Lists worklogs started in `[from, to)`, ordered by start time.
    pub fn list_worklogs(&self, from: Millis, to: Millis) -> Result<Vec<Worklog>> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT tempo_id, issue_id, author_account_id, started, duration_seconds, description, updated
             FROM worklogs
             WHERE started >= ?1 AND started < ?2
             ORDER BY started ASC, tempo_id ASC",
        )?;
        let rows = stmt.query_map(params![from, to], map_worklog)?;
        let mut worklogs = Vec::new();
        for row in rows {
            worklogs.push(row?);
        }
        Ok(worklogs)
    }
}
