//! Sync cursors and key-value storage for settings and UI state.

use quay_core::Millis;
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::{Result, Store};

impl Store {
    /// Reads a sync cursor, if set.
    pub fn cursor(&self, name: &str) -> Result<Option<Millis>> {
        let conn = self.lock();
        let value = conn
            .query_row("SELECT value FROM sync_cursors WHERE name = ?1", params![name], |row| row.get(0))
            .optional()?;
        Ok(value)
    }

    /// Writes a sync cursor.
    pub fn set_cursor(&self, name: &str, value: Millis) -> Result<()> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "INSERT INTO sync_cursors (name, value) VALUES (?1, ?2)
             ON CONFLICT(name) DO UPDATE SET value = excluded.value",
        )?;
        stmt.execute(params![name, value])?;
        Ok(())
    }

    /// Reads a JSON value from the key-value table.
    pub fn get_kv<T: DeserializeOwned>(&self, scope: &str, key: &str) -> Result<Option<T>> {
        let conn = self.lock();
        let raw: Option<String> = conn
            .query_row("SELECT value FROM kv WHERE scope = ?1 AND key = ?2", params![scope, key], |row| {
                row.get(0)
            })
            .optional()?;
        match raw {
            None => Ok(None),
            Some(json) => Ok(Some(serde_json::from_str(&json)?)),
        }
    }

    /// Writes a JSON value to the key-value table.
    pub fn set_kv<T: Serialize>(&self, scope: &str, key: &str, value: &T) -> Result<()> {
        let json = serde_json::to_string(value)?;
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "INSERT INTO kv (scope, key, value) VALUES (?1, ?2, ?3)
             ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value",
        )?;
        stmt.execute(params![scope, key, json])?;
        Ok(())
    }

    /// Deletes a key-value entry. Deleting a missing entry is not an error.
    pub fn delete_kv(&self, scope: &str, key: &str) -> Result<()> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached("DELETE FROM kv WHERE scope = ?1 AND key = ?2")?;
        stmt.execute(params![scope, key])?;
        Ok(())
    }
}
