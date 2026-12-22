//! External integration caches: GitHub/calendar items per local day and
//! Google task lists and tasks.

use quay_core::{ExternalItem, GoogleTask, GoogleTaskList};
use rusqlite::params;

use crate::{Result, Store};

impl Store {
    /// Replaces all external items for `source` whose local day lies in
    /// `[from_day, to_day]`. Each item carries the local day it should be
    /// stored under so queries by local date are a simple index range.
    pub fn replace_external_items(
        &self,
        source: &str,
        from_day: &str,
        to_day: &str,
        items: &[(String, ExternalItem)],
    ) -> Result<()> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM integration_items WHERE source = ?1 AND day >= ?2 AND day <= ?3",
            params![source, from_day, to_day],
        )?;
        {
            let mut insert = tx.prepare(
                "INSERT OR REPLACE INTO integration_items (source, day, id, item) VALUES (?1, ?2, ?3, ?4)",
            )?;
            for (day, item) in items {
                let json = serde_json::to_string(item)?;
                insert.execute(params![source, day, item.id, json])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Items for `source` whose local start day is within `[from_day, to_day]`,
    /// sorted by start time then id.
    pub fn external_items(&self, source: &str, from_day: &str, to_day: &str) -> Result<Vec<ExternalItem>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT item FROM integration_items WHERE source = ?1 AND day >= ?2 AND day <= ?3 ORDER BY day, id",
        )?;
        let rows = stmt.query_map(params![source, from_day, to_day], |row| row.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            let text = row?;
            match serde_json::from_str::<ExternalItem>(&text) {
                Ok(item) => out.push(item),
                Err(e) => tracing::warn!("skipping unreadable cached integration item: {e}"),
            }
        }
        out.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
        Ok(out)
    }

    /// Removes every cached item for one source (disconnect).
    pub fn clear_external_items(&self, source: &str) -> Result<()> {
        self.lock().execute("DELETE FROM integration_items WHERE source = ?1", params![source])?;
        Ok(())
    }

    /// Replaces the Google task lists, keeping their order.
    pub fn replace_google_task_lists(&self, lists: &[GoogleTaskList]) -> Result<()> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM google_task_lists", [])?;
        {
            let mut insert = tx.prepare(
                "INSERT OR REPLACE INTO google_task_lists (id, title, position) VALUES (?1, ?2, ?3)",
            )?;
            for (index, list) in lists.iter().enumerate() {
                insert.execute(params![list.id, list.title, index as i64])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn google_task_lists(&self) -> Result<Vec<GoogleTaskList>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT id, title FROM google_task_lists ORDER BY position, title")?;
        let rows = stmt.query_map([], |row| Ok(GoogleTaskList { id: row.get(0)?, title: row.get(1)? }))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Replaces the tasks in one list, keeping their API order.
    pub fn replace_google_tasks(&self, list_id: &str, tasks: &[GoogleTask]) -> Result<()> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM google_tasks WHERE list_id = ?1", params![list_id])?;
        {
            let mut insert = tx.prepare(
                "INSERT OR REPLACE INTO google_tasks
                 (list_id, id, title, notes, due, completed, updated, web_view_link, position)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )?;
            for (index, task) in tasks.iter().enumerate() {
                insert.execute(params![
                    list_id,
                    task.id,
                    task.title,
                    task.notes,
                    task.due,
                    i64::from(task.completed),
                    task.updated,
                    task.web_view_link,
                    index as i64,
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn google_tasks(&self, list_id: &str) -> Result<Vec<GoogleTask>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT id, title, notes, due, completed, updated, web_view_link
             FROM google_tasks WHERE list_id = ?1 ORDER BY position, id",
        )?;
        let rows = stmt.query_map(params![list_id], |row| {
            Ok(GoogleTask {
                id: row.get(0)?,
                list_id: list_id.to_owned(),
                title: row.get(1)?,
                notes: row.get(2)?,
                due: row.get(3)?,
                completed: row.get::<_, i64>(4)? != 0,
                updated: row.get(5)?,
                web_view_link: row.get(6)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Updates one cached task's completed flag after a successful PATCH.
    pub fn set_google_task_completed(
        &self,
        list_id: &str,
        task_id: &str,
        completed: bool,
    ) -> Result<Option<GoogleTask>> {
        {
            let conn = self.lock();
            conn.execute(
                "UPDATE google_tasks SET completed = ?1 WHERE list_id = ?2 AND id = ?3",
                params![i64::from(completed), list_id, task_id],
            )?;
        }
        let tasks = self.google_tasks(list_id)?;
        Ok(tasks.into_iter().find(|task| task.id == task_id))
    }

    /// Clears the Google Tasks cache and lists on disconnect.
    pub fn clear_google_tasks(&self) -> Result<()> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM google_tasks", [])?;
        tx.execute("DELETE FROM google_task_lists", [])?;
        tx.commit()?;
        Ok(())
    }
}
