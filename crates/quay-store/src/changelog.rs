//! Issue changelog entries.

use quay_core::{ChangeItem, ChangelogEntry};
use rusqlite::{Row, Transaction, params};

use crate::comments::Order;
use crate::users::{optional_user_from_row, upsert_user};
use crate::{Result, Store};

fn insert_changelog(tx: &Transaction<'_>, entries: &[ChangelogEntry]) -> Result<()> {
    let mut stmt = tx.prepare_cached(
        "INSERT INTO changelog (id, issue_id, author_id, created, items)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
             issue_id = excluded.issue_id,
             author_id = excluded.author_id,
             created = excluded.created,
             items = excluded.items",
    )?;
    for entry in entries {
        if let Some(author) = &entry.author {
            upsert_user(tx, author)?;
        }
        let items = serde_json::to_string(&entry.items)?;
        stmt.execute(params![
            entry.id,
            entry.issue_id,
            entry.author.as_ref().map(|u| u.account_id.as_str()),
            entry.created,
            items,
        ])?;
    }
    Ok(())
}

impl Store {
    /// Inserts or updates changelog entries in a single transaction.
    pub fn upsert_changelog(&self, entries: &[ChangelogEntry]) -> Result<()> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        insert_changelog(&tx, entries)?;
        tx.commit()?;
        Ok(())
    }

    /// Replaces all cached changelog entries on an issue with `entries`, so
    /// deleted history drops out too.
    pub fn replace_changelog(&self, issue_id: &str, entries: &[ChangelogEntry]) -> Result<()> {
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        tx.execute("DELETE FROM changelog WHERE issue_id = ?1", params![issue_id])?;
        insert_changelog(&tx, entries)?;
        tx.commit()?;
        Ok(())
    }

    /// Lists changelog entries for an issue in the requested order.
    pub fn list_changelog(&self, issue_id: &str, order: Order) -> Result<Vec<ChangelogEntry>> {
        let dir = order.direction();
        let sql = format!(
            "SELECT e.id, e.issue_id, e.created, e.items,
                    u.account_id, u.display_name, u.kind, u.email, u.avatar_url
             FROM changelog e
             LEFT JOIN users u ON u.account_id = e.author_id
             WHERE e.issue_id = ?1
             ORDER BY e.created {dir}, e.id {dir}"
        );
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(params![issue_id], map_entry)?;
        let mut entries = Vec::new();
        for row in rows {
            entries.push(row?);
        }
        Ok(entries)
    }
}

fn map_entry(row: &Row<'_>) -> rusqlite::Result<ChangelogEntry> {
    let items_json: String = row.get(3)?;
    let items: Vec<ChangeItem> = serde_json::from_str(&items_json).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(ChangelogEntry {
        id: row.get(0)?,
        issue_id: row.get(1)?,
        author: optional_user_from_row(row, 4)?,
        created: row.get(2)?,
        items,
    })
}
