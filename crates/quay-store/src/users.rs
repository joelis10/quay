//! Shared helpers for writing and reading users. Users are upserted
//! implicitly whenever an issue, comment or changelog entry that mentions
//! them is written.

use quay_core::{AccountKind, UserRef};
use rusqlite::{Connection, Row, params};

use crate::Result;

pub(crate) fn kind_to_str(kind: AccountKind) -> &'static str {
    match kind {
        AccountKind::Atlassian => "atlassian",
        AccountKind::Customer => "customer",
        AccountKind::App => "app",
        AccountKind::Unknown => "unknown",
    }
}

pub(crate) fn kind_from_str(s: &str) -> AccountKind {
    AccountKind::from_jira(s)
}

/// Inserts or updates a user by `account_id`.
pub(crate) fn upsert_user(conn: &Connection, user: &UserRef) -> Result<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO users (account_id, display_name, kind, email, avatar_url)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(account_id) DO UPDATE SET
             display_name = excluded.display_name,
             kind = CASE WHEN excluded.kind = 'unknown' THEN users.kind ELSE excluded.kind END,
             email = COALESCE(excluded.email, users.email),
             avatar_url = COALESCE(excluded.avatar_url, users.avatar_url)",
    )?;
    stmt.execute(params![
        user.account_id,
        user.display_name,
        kind_to_str(user.kind),
        user.email,
        user.avatar_url
    ])?;
    Ok(())
}

impl crate::Store {
    /// Every cached user, ordered by display name.
    pub fn list_users(&self) -> Result<Vec<UserRef>> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT account_id, display_name, kind, email, avatar_url FROM users ORDER BY display_name",
        )?;
        let rows = stmt.query_map([], |row| user_from_row(row, 0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}

/// Reads the five user columns starting at `start` from a joined row.
pub(crate) fn user_from_row(row: &Row<'_>, start: usize) -> rusqlite::Result<UserRef> {
    let account_id: String = row.get(start)?;
    let display_name: String = row.get(start + 1)?;
    let kind: String = row.get(start + 2)?;
    let email: Option<String> = row.get(start + 3)?;
    let avatar_url: Option<String> = row.get(start + 4)?;
    Ok(UserRef { account_id, display_name, kind: kind_from_str(&kind), email, avatar_url })
}

/// Like [`user_from_row`], but returns `None` when the left-joined user is
/// absent.
pub(crate) fn optional_user_from_row(row: &Row<'_>, start: usize) -> rusqlite::Result<Option<UserRef>> {
    let account_id: Option<String> = row.get(start)?;
    if account_id.is_none() {
        return Ok(None);
    }
    user_from_row(row, start).map(Some)
}
