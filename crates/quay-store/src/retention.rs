//! Retention jobs: pruning old issues, worklogs and unreferenced users.

use quay_core::Millis;
use rusqlite::params;

use crate::{Result, Store};

impl Store {
    /// Deletes issues whose `updated` time is before `cutoff`. Comments and
    /// changelog entries cascade, and the FTS index stays in sync via the
    /// delete triggers. Returns the number of issues deleted.
    pub fn prune_issues_older_than(&self, cutoff: Millis) -> Result<usize> {
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        let deleted = tx.execute("DELETE FROM issues WHERE updated < ?1", params![cutoff])?;
        tx.execute("DELETE FROM jump_seen WHERE updated < ?1", params![cutoff])?;
        tx.commit()?;
        tracing::debug!(deleted, cutoff, "pruned old issues");
        Ok(deleted)
    }

    /// Deletes worklogs that started before `cutoff`. Returns the number of
    /// worklogs deleted.
    pub fn prune_worklogs_older_than(&self, cutoff: Millis) -> Result<usize> {
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        let deleted = tx.execute("DELETE FROM worklogs WHERE started < ?1", params![cutoff])?;
        tx.commit()?;
        Ok(deleted)
    }

    /// Deletes users no longer referenced by any issue, comment or changelog
    /// entry. Returns the number of users deleted.
    pub fn prune_orphan_users(&self) -> Result<usize> {
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        let deleted = tx.execute(
            "DELETE FROM users
             WHERE NOT EXISTS (
                 SELECT 1 FROM issues i
                 WHERE i.assignee_id = users.account_id OR i.reporter_id = users.account_id
             )
             AND NOT EXISTS (
                 SELECT 1 FROM comments c WHERE c.author_id = users.account_id
             )
             AND NOT EXISTS (
                 SELECT 1 FROM changelog e WHERE e.author_id = users.account_id
             )",
            [],
        )?;
        tx.commit()?;
        Ok(deleted)
    }
}

impl Store {
    /// Forgets everything synced from Jira and Tempo: issues, comments,
    /// changelogs, users, Spaces, worklogs, query membership and cursors.
    /// Settings and interface state (dashboards, sidebar order) stay. Used
    /// when disconnecting, so a different site never shows the old one's data.
    pub fn clear_synced_data(&self) -> Result<()> {
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        tx.execute_batch(
            "DELETE FROM query_members;
             DELETE FROM query_syncs;
             DELETE FROM ticket_fetches;
             DELETE FROM issue_custom_fields;
             DELETE FROM comments;
             DELETE FROM changelog;
             DELETE FROM issues;
             DELETE FROM jump_seen;
             DELETE FROM users;
             DELETE FROM spaces;
             DELETE FROM worklogs;
             DELETE FROM sync_cursors;
             DELETE FROM ai_cache;
             DELETE FROM ai_overrides;
             DELETE FROM notifications;
             DELETE FROM own_writes;",
        )?;
        tx.commit()?;
        Ok(())
    }
}
