//! Generic custom field values cached per ticket.

use quay_core::Millis;
use rusqlite::params;

use crate::{Result, Store};

/// One cached custom field value. `kind` is a [`quay_core::CustomFieldKind`]
/// string; `name` is the field's display label; `value_json` is Jira's JSON
/// value, or `"null"` when `too_large` is set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustomFieldRow {
    pub field_id: String,
    pub name: String,
    pub kind: String,
    pub value_json: String,
    pub too_large: bool,
    pub fetched_at: Millis,
}

impl Store {
    /// Every cached custom field value for one issue, ordered by field id.
    pub fn list_custom_fields(&self, issue_id: &str) -> Result<Vec<CustomFieldRow>> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT field_id, name, kind, value_json, too_large, fetched_at
             FROM issue_custom_fields WHERE issue_id = ?1 ORDER BY field_id",
        )?;
        let rows = stmt.query_map(params![issue_id], |row| {
            Ok(CustomFieldRow {
                field_id: row.get(0)?,
                name: row.get(1)?,
                kind: row.get(2)?,
                value_json: row.get(3)?,
                too_large: row.get::<_, i64>(4)? != 0,
                fetched_at: row.get(5)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Applies one refresh: upserts fields present with a value, deletes
    /// fields present as null, keeps absent fields still in `keep`, and
    /// deletes cached rows whose field left the target set (removed, hidden or
    /// unsupported).
    pub fn apply_custom_field_refresh(
        &self,
        issue_id: &str,
        upserts: &[CustomFieldRow],
        clears: &[String],
        keep: &[String],
    ) -> Result<()> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        {
            let stale: Vec<String> = {
                let mut stmt =
                    tx.prepare_cached("SELECT field_id FROM issue_custom_fields WHERE issue_id = ?1")?;
                let rows = stmt.query_map(params![issue_id], |row| row.get::<_, String>(0))?;
                let mut out = Vec::new();
                for row in rows {
                    let field_id = row?;
                    if !keep.iter().any(|kept| kept.eq_ignore_ascii_case(&field_id)) {
                        out.push(field_id);
                    }
                }
                out
            };
            let mut delete =
                tx.prepare_cached("DELETE FROM issue_custom_fields WHERE issue_id = ?1 AND field_id = ?2")?;
            for field_id in &stale {
                delete.execute(params![issue_id, field_id])?;
            }
            let mut upsert = tx.prepare_cached(
                "INSERT INTO issue_custom_fields
                     (issue_id, field_id, name, kind, value_json, too_large, fetched_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(issue_id, field_id) DO UPDATE SET
                     name = excluded.name,
                     kind = excluded.kind,
                     value_json = excluded.value_json,
                     too_large = excluded.too_large,
                     fetched_at = excluded.fetched_at",
            )?;
            for row in upserts {
                upsert.execute(params![
                    issue_id,
                    row.field_id,
                    row.name,
                    row.kind,
                    row.value_json,
                    i64::from(u8::from(row.too_large)),
                    row.fetched_at
                ])?;
            }
            for field_id in clears {
                delete.execute(params![issue_id, field_id])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Replaces (or clears, with `None`) one field's cached value right after
    /// a successful write, so a failed refresh still shows the written value.
    pub fn save_custom_field(
        &self,
        issue_id: &str,
        row: Option<&CustomFieldRow>,
        field_id: &str,
    ) -> Result<()> {
        let conn = self.lock();
        match row {
            Some(row) => {
                conn.execute(
                    "INSERT INTO issue_custom_fields
                         (issue_id, field_id, name, kind, value_json, too_large, fetched_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                     ON CONFLICT(issue_id, field_id) DO UPDATE SET
                         name = excluded.name,
                         kind = excluded.kind,
                         value_json = excluded.value_json,
                         too_large = excluded.too_large,
                         fetched_at = excluded.fetched_at",
                    params![
                        issue_id,
                        row.field_id,
                        row.name,
                        row.kind,
                        row.value_json,
                        i64::from(u8::from(row.too_large)),
                        row.fetched_at
                    ],
                )?;
            }
            None => {
                conn.execute(
                    "DELETE FROM issue_custom_fields WHERE issue_id = ?1 AND field_id = ?2",
                    params![issue_id, field_id],
                )?;
            }
        }
        Ok(())
    }

    /// Test hook: makes every local custom-field cache write fail so the
    /// after-write best-effort path can be exercised.
    #[cfg(debug_assertions)]
    #[doc(hidden)]
    pub fn fail_custom_field_cache_for_test(&self) -> Result<()> {
        self.lock().execute_batch(
            "CREATE TRIGGER fail_custom_field_insert
             BEFORE INSERT ON issue_custom_fields
             BEGIN SELECT RAISE(ABORT, 'cache write failed'); END;
             CREATE TRIGGER fail_custom_field_update
             BEFORE UPDATE ON issue_custom_fields
             BEGIN SELECT RAISE(ABORT, 'cache write failed'); END;",
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn store_with_issue() -> Store {
        let store = Store::open_in_memory().unwrap();
        store
            .lock()
            .execute(
                "INSERT INTO issues (id, key, space_key, summary, status_id, status_name, status_category, created, updated)
                 VALUES ('1', 'HAL-1', 'HAL', 'Test', '1', 'Open', 'new', 1, 1)",
                [],
            )
            .unwrap();
        store
    }

    fn row(field_id: &str, name: &str, kind: &str, value_json: &str, fetched_at: Millis) -> CustomFieldRow {
        CustomFieldRow {
            field_id: field_id.into(),
            name: name.into(),
            kind: kind.into(),
            value_json: value_json.into(),
            too_large: false,
            fetched_at,
        }
    }

    #[test]
    fn cache_round_trips_and_absent_fields_keep_their_value() {
        let store = store_with_issue();
        let text = row("customfield_10070", "Booking reference", "text", "\"BK-2041\"", 100);
        let number = row("customfield_10071", "Opportunity value", "number", "42.5", 100);
        let keep = vec![text.field_id.clone(), number.field_id.clone()];
        store.apply_custom_field_refresh("1", &[text.clone(), number.clone()], &[], &keep).unwrap();
        assert_eq!(store.list_custom_fields("1").unwrap(), vec![text.clone(), number.clone()]);

        // Only the number is present on the next refresh; the absent text
        // keeps its cached row and the changed number is replaced.
        let updated = row("customfield_10071", "Opportunity value", "number", "43", 200);
        store.apply_custom_field_refresh("1", std::slice::from_ref(&updated), &[], &keep).unwrap();
        assert_eq!(store.list_custom_fields("1").unwrap(), vec![text, updated]);

        // A present null clears the row; the other remains.
        store.apply_custom_field_refresh("1", &[], &["customfield_10071".into()], &keep).unwrap();
        assert_eq!(store.list_custom_fields("1").unwrap().len(), 1);
        assert_eq!(store.list_custom_fields("1").unwrap()[0].field_id, "customfield_10070");
    }

    #[test]
    fn refresh_deletes_rows_that_left_the_target_set() {
        let store = store_with_issue();
        let text = row("customfield_10070", "Booking reference", "text", "\"BK-2041\"", 100);
        let hidden = row("customfield_10077", "Time to resolution", "number", "4", 100);
        let keep = vec![text.field_id.clone(), hidden.field_id.clone()];
        store.apply_custom_field_refresh("1", &[text.clone(), hidden], &[], &keep).unwrap();
        assert_eq!(store.list_custom_fields("1").unwrap().len(), 2);
        // The hidden field is no longer in the target set on the next refresh.
        store.apply_custom_field_refresh("1", &[], &[], std::slice::from_ref(&text.field_id)).unwrap();
        assert_eq!(store.list_custom_fields("1").unwrap(), vec![text]);
        // An empty target set clears everything for the issue.
        store.apply_custom_field_refresh("1", &[], &[], &[]).unwrap();
        assert!(store.list_custom_fields("1").unwrap().is_empty());
    }

    #[test]
    fn saving_a_written_value_replaces_or_clears_one_row() {
        let store = store_with_issue();
        let row = row("customfield_10070", "Booking reference", "text", "\"One\"", 100);
        store.save_custom_field("1", Some(&row), "customfield_10070").unwrap();
        assert_eq!(store.list_custom_fields("1").unwrap(), vec![row]);
        store.save_custom_field("1", None, "customfield_10070").unwrap();
        assert!(store.list_custom_fields("1").unwrap().is_empty());
    }

    #[test]
    fn too_large_is_a_separate_marker_and_keeps_the_classified_kind() {
        let store = store_with_issue();
        let huge = CustomFieldRow {
            field_id: "customfield_10070".into(),
            name: "Booking reference".into(),
            kind: "text".into(),
            value_json: "null".into(),
            too_large: true,
            fetched_at: 100,
        };
        store.save_custom_field("1", Some(&huge), "customfield_10070").unwrap();
        let rows = store.list_custom_fields("1").unwrap();
        assert_eq!(rows[0].name, "Booking reference");
        assert_eq!(rows[0].kind, "text");
        assert!(rows[0].too_large);
    }

    #[test]
    fn clear_synced_data_clears_custom_fields() {
        let store = store_with_issue();
        let row = row("customfield_10070", "Booking reference", "text", "\"One\"", 100);
        store.save_custom_field("1", Some(&row), "customfield_10070").unwrap();
        store.clear_synced_data().unwrap();
        assert!(store.list_custom_fields("1").unwrap().is_empty());
    }

    #[test]
    fn migration_0017_creates_the_table_at_version_17() {
        let store = Store::open_in_memory().unwrap();
        let conn = store.lock();
        let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
        assert_eq!(version, 17);
        let mut stmt = conn.prepare("PRAGMA table_info(issue_custom_fields)").unwrap();
        let columns: Vec<String> =
            stmt.query_map([], |row| row.get::<_, String>(1)).unwrap().map(|row| row.unwrap()).collect();
        assert_eq!(
            columns,
            ["issue_id", "field_id", "name", "kind", "value_json", "too_large", "fetched_at"]
        );
    }

    #[test]
    fn version_16_database_gains_custom_fields_table() {
        let path = std::env::temp_dir().join(format!("quay-custom-fields-v16-{}.db", std::process::id()));
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
        {
            let mut conn = Connection::open(&path).unwrap();
            let migrations = crate::MIGRATIONS;
            migrations.to_version(&mut conn, 16).unwrap();
            conn.execute(
                "INSERT INTO issues (id, key, space_key, summary, status_id, status_name, status_category, created, updated)
                 VALUES ('1', 'HAL-1', 'HAL', 'Test', '1', 'Open', 'new', 1, 1)",
                [],
            )
            .unwrap();
        }
        let store = Store::open(&path).unwrap();
        let version: i64 = store.lock().query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
        assert_eq!(version, 17);
        let row = row("customfield_1", "Field", "text", "\"v\"", 1);
        store.save_custom_field("1", Some(&row), "customfield_1").unwrap();
        assert_eq!(store.list_custom_fields("1").unwrap().len(), 1);
        drop(store);
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }
}
