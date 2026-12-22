//! Comments and last-public-reply lookups.

use std::collections::HashMap;

use quay_core::{Comment, Millis, UserRef};
use rusqlite::types::Value;
use rusqlite::{OptionalExtension, Row, Transaction, params, params_from_iter};

use crate::users::{upsert_user, user_from_row};
use crate::{Result, Store};

fn insert_comments(tx: &Transaction<'_>, comments: &[Comment]) -> Result<()> {
    let mut stmt = tx.prepare_cached(
        "INSERT INTO comments (
             id, issue_id, author_id, body_adf, body_text, public, created, updated
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
             issue_id = excluded.issue_id,
             author_id = excluded.author_id,
             body_adf = excluded.body_adf,
             body_text = excluded.body_text,
             public = excluded.public,
             created = excluded.created,
             updated = excluded.updated",
    )?;
    for comment in comments {
        upsert_user(tx, &comment.author)?;
        stmt.execute(params![
            comment.id,
            comment.issue_id,
            comment.author.account_id,
            comment.body_adf,
            comment.body_text,
            i64::from(comment.public),
            comment.created,
            comment.updated,
        ])?;
    }
    Ok(())
}

/// Ordering for comments and changelog entries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Order {
    NewestFirst,
    OldestFirst,
}

impl Order {
    pub(crate) fn direction(self) -> &'static str {
        match self {
            Self::NewestFirst => "DESC",
            Self::OldestFirst => "ASC",
        }
    }
}

/// The newest public reply on an issue.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LastReply {
    pub author: UserRef,
    pub at: Millis,
}

const COMMENT_SELECT: &str =
    "SELECT c.id, c.issue_id, c.body_adf, c.body_text, c.public, c.created, c.updated,
        u.account_id, u.display_name, u.kind, u.email, u.avatar_url
     FROM comments c
     JOIN users u ON u.account_id = c.author_id";

fn map_comment(row: &Row<'_>) -> rusqlite::Result<Comment> {
    let public: i64 = row.get(4)?;
    Ok(Comment {
        id: row.get(0)?,
        issue_id: row.get(1)?,
        author: user_from_row(row, 7)?,
        body_adf: row.get(2)?,
        body_text: row.get(3)?,
        public: public != 0,
        created: row.get(5)?,
        updated: row.get(6)?,
    })
}

impl Store {
    /// Inserts or updates comments in a single transaction. Authors are
    /// upserted first.
    pub fn upsert_comments(&self, comments: &[Comment]) -> Result<()> {
        if comments.is_empty() {
            return Ok(());
        }
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        insert_comments(&tx, comments)?;
        tx.commit()?;
        Ok(())
    }

    /// Replaces all cached comments on an issue with `comments`, so comments
    /// deleted in Jira disappear too.
    pub fn replace_comments(&self, issue_id: &str, comments: &[Comment]) -> Result<()> {
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        tx.execute("DELETE FROM comments WHERE issue_id = ?1", params![issue_id])?;
        insert_comments(&tx, comments)?;
        tx.commit()?;
        Ok(())
    }

    /// Lists comments for an issue in the requested order.
    pub fn list_comments(&self, issue_id: &str, order: Order) -> Result<Vec<Comment>> {
        let dir = order.direction();
        let sql = format!("{COMMENT_SELECT} WHERE c.issue_id = ?1 ORDER BY c.created {dir}, c.id {dir}");
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(params![issue_id], map_comment)?;
        let mut comments = Vec::new();
        for row in rows {
            comments.push(row?);
        }
        Ok(comments)
    }

    /// Public comment bodies by one author, newest first, for "Like me"
    /// style examples.
    pub fn public_comments_by_author(&self, author_id: &str, limit: u32) -> Result<Vec<String>> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT body_text FROM comments
             WHERE author_id = ?1 AND public = 1
             ORDER BY created DESC, id DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![author_id, i64::from(limit)], |row| row.get(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// One comment by id, with its author.
    pub fn comment_by_id(&self, comment_id: &str) -> Result<Option<Comment>> {
        let sql = format!("{COMMENT_SELECT} WHERE c.id = ?1");
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(&sql)?;
        let comment = stmt.query_row(params![comment_id], map_comment).optional()?;
        Ok(comment)
    }

    /// Number of comments (public and internal) on an issue.
    pub fn comment_count(&self, issue_id: &str) -> Result<u32> {
        let conn = self.lock();
        let count: i64 =
            conn.query_row("SELECT COUNT(*) FROM comments WHERE issue_id = ?1", params![issue_id], |row| {
                row.get(0)
            })?;
        Ok(u32::try_from(count).unwrap_or(u32::MAX))
    }

    /// Newest public reply on an issue, ignoring internal notes.
    pub fn last_public_reply(&self, issue_id: &str) -> Result<Option<LastReply>> {
        let conn = self.lock();
        let sql = "SELECT c.created, u.account_id, u.display_name, u.kind, u.email, u.avatar_url
                   FROM comments c
                   JOIN users u ON u.account_id = c.author_id
                   WHERE c.issue_id = ?1 AND c.public = 1
                   ORDER BY c.created DESC, c.id DESC
                   LIMIT 1";
        let mut stmt = conn.prepare_cached(sql)?;
        let reply = stmt
            .query_row(params![issue_id], |row| {
                Ok(LastReply { at: row.get(0)?, author: user_from_row(row, 1)? })
            })
            .optional()?;
        Ok(reply)
    }

    /// Newest public replies for many issues in a single query. Issues with
    /// no public comment are absent from the map.
    pub fn last_public_replies(&self, issue_ids: &[String]) -> Result<HashMap<String, LastReply>> {
        if issue_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let placeholders = vec!["?"; issue_ids.len()].join(", ");
        let sql = format!(
            "SELECT issue_id, created, account_id, display_name, kind, email, avatar_url
             FROM (
                 SELECT c.issue_id AS issue_id,
                        c.created AS created,
                        u.account_id AS account_id,
                        u.display_name AS display_name,
                        u.kind AS kind,
                        u.email AS email,
                        u.avatar_url AS avatar_url,
                        ROW_NUMBER() OVER (
                            PARTITION BY c.issue_id
                            ORDER BY c.created DESC, c.id DESC
                        ) AS rn
                 FROM comments c
                 JOIN users u ON u.account_id = c.author_id
                 WHERE c.public = 1 AND c.issue_id IN ({placeholders})
             )
             WHERE rn = 1"
        );
        let args: Vec<Value> = issue_ids.iter().cloned().map(Value::Text).collect();
        let conn = self.lock();
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(args.iter()), |row| {
            let issue_id: String = row.get(0)?;
            let at: Millis = row.get(1)?;
            let author = user_from_row(row, 2)?;
            Ok((issue_id, LastReply { author, at }))
        })?;
        let mut map = HashMap::new();
        for row in rows {
            let (issue_id, reply) = row?;
            map.insert(issue_id, reply);
        }
        Ok(map)
    }
}
