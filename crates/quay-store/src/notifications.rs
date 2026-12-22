//! Notification history, retention, read state and own-write suppression.

use quay_core::Millis;
use quay_core::notifications::{MuteReason, NewNotification, NotificationCounts, NotificationRecord};
use rusqlite::types::Type;
use rusqlite::{Row, params};
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::{Result, Store, StoreError};

fn enum_text<T: Serialize>(value: &T) -> Result<String> {
    match serde_json::to_value(value)? {
        serde_json::Value::String(text) => Ok(text),
        _ => Err(StoreError::Json(serde_json::Error::io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "enum did not serialize as a string",
        )))),
    }
}

fn parse_enum<T: DeserializeOwned>(text: &str, column: usize) -> rusqlite::Result<T> {
    serde_json::from_value(serde_json::Value::String(text.to_owned()))
        .map_err(|e| rusqlite::Error::FromSqlConversionFailure(column, Type::Text, Box::new(e)))
}

const RECORD_SELECT: &str = "SELECT id, event, ticket_key, ticket_summary, space_key,
        actor_account_id, actor_name, actor_avatar_url, text, body, created, read,
        delivered, sound, muted_reason
     FROM notifications";

fn map_record(row: &Row<'_>) -> rusqlite::Result<NotificationRecord> {
    let event_text: String = row.get(1)?;
    let read: i64 = row.get(11)?;
    let delivered: i64 = row.get(12)?;
    let sound: i64 = row.get(13)?;
    let muted_text: Option<String> = row.get(14)?;
    Ok(NotificationRecord {
        id: row.get(0)?,
        event: parse_enum(&event_text, 1)?,
        ticket_key: row.get(2)?,
        ticket_summary: row.get(3)?,
        space_key: row.get(4)?,
        actor_account_id: row.get(5)?,
        actor_name: row.get(6)?,
        actor_avatar_url: row.get(7)?,
        text: row.get(8)?,
        body: row.get(9)?,
        created: row.get(10)?,
        read: read != 0,
        delivered: delivered != 0,
        sound: sound != 0,
        muted_reason: muted_text.as_deref().map(|text| parse_enum::<MuteReason>(text, 14)).transpose()?,
    })
}

impl Store {
    /// Inserts a history row and returns its id.
    pub fn insert_notification(&self, item: &NewNotification) -> Result<i64> {
        let event = enum_text(&item.event)?;
        let muted = item.muted_reason.as_ref().map(enum_text).transpose()?;
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "INSERT INTO notifications (
                 event, ticket_key, ticket_summary, space_key, actor_account_id, actor_name,
                 actor_avatar_url, text, body, created, delivered, sound, muted_reason
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        )?;
        stmt.execute(params![
            event,
            item.ticket_key,
            item.ticket_summary,
            item.space_key,
            item.actor_account_id,
            item.actor_name,
            item.actor_avatar_url,
            item.text,
            item.body,
            item.created,
            i64::from(item.delivered),
            i64::from(item.sound),
            muted,
        ])?;
        Ok(conn.last_insert_rowid())
    }

    /// Delivered notifications, newest first. Muted events only count toward
    /// the muted total and aren't listed in the bell.
    pub fn list_notifications(&self, limit: u32) -> Result<Vec<NotificationRecord>> {
        let sql = format!("{RECORD_SELECT} WHERE delivered = 1 ORDER BY created DESC, id DESC LIMIT ?1");
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(params![i64::from(limit)], map_record)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// One notification by id, delivered or muted.
    pub fn notification_by_id(&self, id: i64) -> Result<Option<NotificationRecord>> {
        let sql = format!("{RECORD_SELECT} WHERE id = ?1");
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(&sql)?;
        let record = stmt.query_row(params![id], map_record).ok();
        Ok(record)
    }

    /// Marks one delivered notification as read. Returns whether it changed.
    pub fn mark_notification_read(&self, id: i64) -> Result<bool> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "UPDATE notifications SET read = 1 WHERE id = ?1 AND delivered = 1 AND read = 0",
        )?;
        Ok(stmt.execute(params![id])? > 0)
    }

    /// Marks every delivered notification as read. Returns how many changed.
    pub fn mark_all_notifications_read(&self) -> Result<u32> {
        let conn = self.lock();
        let mut stmt =
            conn.prepare_cached("UPDATE notifications SET read = 1 WHERE delivered = 1 AND read = 0")?;
        let changed = stmt.execute([])?;
        Ok(u32::try_from(changed).unwrap_or(u32::MAX))
    }

    /// Unread delivered notifications for the bell badge.
    pub fn unread_notification_count(&self) -> Result<u32> {
        let conn = self.lock();
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM notifications WHERE delivered = 1 AND read = 0",
            [],
            |row| row.get(0),
        )?;
        Ok(u32::try_from(count).unwrap_or(u32::MAX))
    }

    /// Events muted since `since` (start of the local day).
    pub fn muted_notifications_since(&self, since: Millis) -> Result<u32> {
        let conn = self.lock();
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM notifications
             WHERE delivered = 0 AND muted_reason IS NOT NULL AND created >= ?1",
            params![since],
            |row| row.get(0),
        )?;
        Ok(u32::try_from(count).unwrap_or(u32::MAX))
    }

    /// The counters the bell and settings show.
    pub fn notification_counts(&self, day_start: Millis) -> Result<NotificationCounts> {
        Ok(NotificationCounts {
            unread: self.unread_notification_count()?,
            muted_today: self.muted_notifications_since(day_start)?,
        })
    }

    /// Deletes notifications older than `before` and any beyond the newest
    /// `keep` rows. Returns how many rows were removed.
    pub fn prune_notifications(&self, before: Millis, keep: usize) -> Result<usize> {
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        let total_before: i64 = tx.query_row("SELECT COUNT(*) FROM notifications", [], |row| row.get(0))?;
        tx.execute("DELETE FROM notifications WHERE created < ?1", params![before])?;
        tx.execute(
            "DELETE FROM notifications
             WHERE id NOT IN (
                 SELECT id FROM notifications ORDER BY created DESC, id DESC LIMIT ?1
             )",
            params![i64::try_from(keep).unwrap_or(i64::MAX)],
        )?;
        let total_after: i64 = tx.query_row("SELECT COUNT(*) FROM notifications", [], |row| row.get(0))?;
        tx.commit()?;
        Ok(usize::try_from(total_before - total_after).unwrap_or(0))
    }

    /// Remembers that the user just wrote to this ticket in the app, so the
    /// next sync doesn't notify them about their own field change.
    pub fn note_own_write(&self, ticket_key: &str, at: Millis) -> Result<()> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "INSERT INTO own_writes (ticket_key, at) VALUES (?1, ?2)
             ON CONFLICT(ticket_key) DO UPDATE SET at = MAX(own_writes.at, excluded.at)",
        )?;
        stmt.execute(params![ticket_key.trim().to_ascii_uppercase(), at])?;
        Ok(())
    }

    /// When the user last wrote to this ticket in the app.
    pub fn own_written_at(&self, ticket_key: &str) -> Result<Option<Millis>> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached("SELECT at FROM own_writes WHERE ticket_key = ?1")?;
        let at = stmt.query_row(params![ticket_key.trim().to_ascii_uppercase()], |row| row.get(0)).ok();
        Ok(at)
    }

    /// Removes own-write markers older than `before`.
    pub fn prune_own_writes(&self, before: Millis) -> Result<usize> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached("DELETE FROM own_writes WHERE at < ?1")?;
        Ok(stmt.execute(params![before])?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use quay_core::notifications::NotificationEvent;

    fn item(
        event: NotificationEvent,
        created: Millis,
        delivered: bool,
        reason: Option<MuteReason>,
    ) -> NewNotification {
        NewNotification {
            event,
            ticket_key: "HAL-1".into(),
            ticket_summary: "Scanner sync".into(),
            space_key: "HAL".into(),
            actor_account_id: Some("cust-1".into()),
            actor_name: "Mark Ellis".into(),
            actor_avatar_url: None,
            text: "replied".into(),
            body: Some("Still broken".into()),
            created,
            delivered,
            sound: false,
            muted_reason: reason,
        }
    }

    #[test]
    fn inserts_lists_reads_and_counts_notifications() {
        let store = Store::open_in_memory().unwrap();
        let first =
            store.insert_notification(&item(NotificationEvent::ClientReplied, 1000, true, None)).unwrap();
        let muted = store
            .insert_notification(&item(
                NotificationEvent::InternalNote,
                1100,
                false,
                Some(MuteReason::Matrix),
            ))
            .unwrap();
        let second =
            store.insert_notification(&item(NotificationEvent::Mentioned, 1200, true, None)).unwrap();

        let list = store.list_notifications(10).unwrap();
        assert_eq!(list.len(), 2, "muted rows are counted but not listed");
        assert_eq!(list[0].id, second);
        assert_eq!(list[0].event, NotificationEvent::Mentioned);
        assert!(!list[0].read);
        assert_eq!(list[1].id, first);

        assert_eq!(store.unread_notification_count().unwrap(), 2);
        assert_eq!(store.muted_notifications_since(0).unwrap(), 1);
        assert_eq!(store.muted_notifications_since(1101).unwrap(), 0);
        let muted_row = store.notification_by_id(muted).unwrap().unwrap();
        assert!(!muted_row.delivered);
        assert_eq!(muted_row.muted_reason, Some(MuteReason::Matrix));

        assert!(store.mark_notification_read(first).unwrap());
        assert!(!store.mark_notification_read(first).unwrap());
        assert!(!store.mark_notification_read(muted).unwrap());
        assert_eq!(store.unread_notification_count().unwrap(), 1);
        assert_eq!(store.mark_all_notifications_read().unwrap(), 1);
        assert_eq!(store.unread_notification_count().unwrap(), 0);
    }

    #[test]
    fn retention_prunes_old_rows_and_caps_total() {
        let store = Store::open_in_memory().unwrap();
        for i in 0..520 {
            store
                .insert_notification(&item(NotificationEvent::ClientReplied, 1_000_000 + i, true, None))
                .unwrap();
        }
        // 520 rows: cap at 500 removes the oldest 20.
        let deleted = store.prune_notifications(0, 500).unwrap();
        assert_eq!(deleted, 20);
        let list = store.list_notifications(600).unwrap();
        assert_eq!(list.len(), 500);
        assert_eq!(list[0].created, 1_000_000 + 519);

        // Rows older than the cutoff go too.
        let deleted = store.prune_notifications(1_000_000 + 400, 500).unwrap();
        assert_eq!(deleted, 380);
        let remaining = store.list_notifications(500).unwrap();
        assert_eq!(remaining.len(), 120);
        assert_eq!(store.unread_notification_count().unwrap(), 120);
        assert_eq!(store.prune_notifications(i64::MAX, 500).unwrap(), 120);
        assert_eq!(store.unread_notification_count().unwrap(), 0);
    }

    #[test]
    fn own_writes_are_tracked_pruned_and_cleared() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.own_written_at("HAL-1").unwrap(), None);
        store.note_own_write("hal-1", 100).unwrap();
        store.note_own_write("HAL-1", 90).unwrap();
        assert_eq!(store.own_written_at("HAL-1").unwrap(), Some(100));
        assert_eq!(store.prune_own_writes(101).unwrap(), 1);
        assert_eq!(store.own_written_at("HAL-1").unwrap(), None);
        store.insert_notification(&item(NotificationEvent::ClientReplied, 1, true, None)).unwrap();
        store.clear_synced_data().unwrap();
        assert_eq!(store.list_notifications(10).unwrap().len(), 0);
        assert_eq!(store.cursor("notifications-baseline").unwrap(), None);
    }
}
