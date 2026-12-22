//! SQLite cache: schema, migrations and retention jobs.
//!
//! The interface always renders from this cache, so every method is
//! synchronous and cheap. Callers run them on a blocking thread. The
//! connection is shared behind an `Arc<Mutex<_>>`; a method never holds the
//! lock beyond its own call.
#![forbid(unsafe_code)]

mod activity;
mod ai;
mod attachments;
mod changelog;
mod comments;
mod custom_fields;
mod integrations;
mod issues;
mod jump;
mod kv;
mod members;
mod notifications;
mod retention;
mod search;
mod ticket;
mod users;
mod worklogs;

use std::fmt;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use rusqlite::Connection;
use rusqlite_migration::{M, Migrations};

pub use activity::NewActivitySpan;
pub use ai::{AiCacheEntry, AiCacheMeta};
pub use comments::{LastReply, Order};
pub use custom_fields::CustomFieldRow;
pub use issues::{IssueQuery, PendingSpaceLogo, SpaceColourState, SpaceLogoImage};
pub use jump::{JumpResults, JumpSpace, JumpTicket};
pub use search::CommentHit;

/// Migrations in application order. `include_str!` embeds each SQL file.
const MIGRATION_SLICE: &[M<'static>] = &[
    M::up(include_str!("../migrations/0001_init.sql")),
    M::up(include_str!("../migrations/0002_query_members.sql")),
    M::up(include_str!("../migrations/0003_ticket_fetch.sql")),
    M::up(include_str!("../migrations/0004_ai.sql")),
    M::up(include_str!("../migrations/0005_integrations.sql")),
    M::up(include_str!("../migrations/0006_space_colours.sql")),
    M::up(include_str!("../migrations/0007_notifications.sql")),
    M::up(include_str!("../migrations/0008_attachments.sql")),
    M::up(include_str!("../migrations/0009_issue_type.sql")),
    M::up(include_str!("../migrations/0010_space_logo_image.sql")),
    M::up(include_str!("../migrations/0011_activity.sql")),
    M::up(include_str!("../migrations/0012_ticket_fields.sql")),
    M::up(include_str!("../migrations/0013_jump_seen.sql")),
    M::up(include_str!("../migrations/0014_activity_sites.sql")),
    M::up(include_str!("../migrations/0015_ticket_people.sql")),
    M::up(include_str!("../migrations/0016_people_presence.sql")),
    M::up(include_str!("../migrations/0017_custom_fields.sql")),
];
const MIGRATIONS: Migrations<'static> = Migrations::from_slice(MIGRATION_SLICE);

/// Errors returned by [`Store`].
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("migration error: {0}")]
    Migration(String),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("not found")]
    NotFound,
}

/// Convenience alias used throughout the store.
pub type Result<T> = std::result::Result<T, StoreError>;

/// A handle to the local SQLite cache. Cloning is cheap and shares the
/// same connection.
#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
}

impl fmt::Debug for Store {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Store").finish_non_exhaustive()
    }
}

impl Store {
    /// Opens (or creates) the database at `path`, enables WAL and runs any
    /// pending migrations.
    pub fn open(path: &Path) -> Result<Self> {
        let mut conn = Connection::open(path)?;
        configure(&mut conn, true)?;
        Ok(Self::from_connection(conn))
    }

    /// Opens a private in-memory database and runs the migrations. Used by
    /// tests and short-lived callers.
    pub fn open_in_memory() -> Result<Self> {
        let mut conn = Connection::open_in_memory()?;
        configure(&mut conn, false)?;
        Ok(Self::from_connection(conn))
    }

    fn from_connection(conn: Connection) -> Self {
        Self { conn: Arc::new(Mutex::new(conn)) }
    }

    /// Locks the shared connection, recovering the guard if another thread
    /// panicked while holding it.
    pub(crate) fn lock(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn configure(conn: &mut Connection, wal: bool) -> Result<()> {
    if wal {
        conn.execute_batch("PRAGMA journal_mode = WAL;")?;
    }
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;
         PRAGMA synchronous = NORMAL;
         PRAGMA secure_delete = ON;",
    )?;
    MIGRATIONS.to_latest(conn).map_err(|e| StoreError::Migration(e.to_string()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_send_sync<T: Send + Sync>() {}

    #[test]
    fn v13_activity_rows_survive_migration_0014_with_null_new_columns() {
        // Version 13 (0013_jump_seen) is where existing databases are when
        // 0014_activity_sites arrives.
        let path = std::env::temp_dir().join(format!("quay-store-migrate-v13-{}.db", std::process::id()));
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
        {
            let mut conn = Connection::open(&path).unwrap_or_else(|e| panic!("conn: {e}"));
            MIGRATIONS.to_version(&mut conn, 13).unwrap_or_else(|e| panic!("migrate to 13: {e}"));
            conn.execute(
                "INSERT INTO activity_spans (started, ended, app_id, app_name, title)
                 VALUES (1000, 5000, 'com.google.Chrome', 'Chrome', 'Old page')",
                [],
            )
            .unwrap_or_else(|e| panic!("insert old span: {e}"));
        }
        let store = Store::open(&path).unwrap_or_else(|e| panic!("open migrated store: {e}"));
        let rows = store.activity_spans(0, 10_000).unwrap_or_else(|e| panic!("rows: {e}"));
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].app_id, "com.google.Chrome");
        assert_eq!(rows[0].title.as_deref(), Some("Old page"));
        assert_eq!(rows[0].url, None);
        assert_eq!(rows[0].site, None);
        assert_eq!(rows[0].ticket_key, None);
        assert_eq!(rows[0].ticket_summary, None);
        let version: i64 = store
            .lock()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap_or_else(|e| panic!("version: {e}"));
        assert_eq!(version, 17);
        drop(store);
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    #[test]
    fn migrations_validate() {
        MIGRATIONS.validate().expect("migrations must validate");
    }

    #[test]
    fn store_is_send_and_sync() {
        assert_send_sync::<Store>();
        assert_send_sync::<StoreError>();
    }

    #[test]
    fn secure_delete_is_enabled() {
        let store = Store::open_in_memory().unwrap();
        let conn = store.lock();
        let value: i64 = conn.query_row("PRAGMA secure_delete", [], |row| row.get(0)).unwrap();
        assert_eq!(value, 1);
    }
}
