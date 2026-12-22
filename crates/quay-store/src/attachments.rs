//! Issue attachments cached with the ticket.

use quay_core::Attachment;
use rusqlite::{OptionalExtension, Row, params};

use crate::{Result, Store};

const ATTACHMENT_SELECT: &str = "SELECT id, issue_id, filename, mime_type, size, created FROM attachments";

fn map_attachment(row: &Row<'_>) -> rusqlite::Result<Attachment> {
    Ok(Attachment {
        id: row.get(0)?,
        filename: row.get(2)?,
        mime_type: row.get(3)?,
        size: row.get(4)?,
        created: row.get(5)?,
    })
}

impl Store {
    /// Replaces all cached attachments on an issue with `attachments`, so
    /// files deleted in Jira disappear too.
    pub fn replace_attachments(&self, issue_id: &str, attachments: &[Attachment]) -> Result<()> {
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        tx.execute("DELETE FROM attachments WHERE issue_id = ?1", params![issue_id])?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO attachments (id, issue_id, filename, mime_type, size, created)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(id) DO UPDATE SET
                     issue_id = excluded.issue_id,
                     filename = excluded.filename,
                     mime_type = excluded.mime_type,
                     size = excluded.size,
                     created = excluded.created",
            )?;
            for attachment in attachments {
                stmt.execute(params![
                    attachment.id,
                    issue_id,
                    attachment.filename,
                    attachment.mime_type,
                    attachment.size,
                    attachment.created,
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Lists an issue's attachments, oldest first.
    pub fn list_attachments(&self, issue_id: &str) -> Result<Vec<Attachment>> {
        let sql = format!("{ATTACHMENT_SELECT} WHERE issue_id = ?1 ORDER BY created ASC, id ASC");
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(params![issue_id], map_attachment)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// One attachment by id, if it is in the cache. Used by the media
    /// protocol so the webview can only ask for known attachments.
    pub fn attachment(&self, id: &str) -> Result<Option<Attachment>> {
        let sql = format!("{ATTACHMENT_SELECT} WHERE id = ?1");
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(&sql)?;
        let attachment = stmt.query_row(params![id], map_attachment).optional()?;
        Ok(attachment)
    }
}
