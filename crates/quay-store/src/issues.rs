//! Spaces and issues.

use quay_core::{Issue, IssueType, Millis, NamedChoice, Priority, Space, Status, StatusCategory, UserRef};
use rusqlite::types::Value;
use rusqlite::{OptionalExtension, Row, params, params_from_iter};

use crate::users::{optional_user_from_row, upsert_user};
use crate::{Result, Store, StoreError};

/// A Space waiting for its logo colour to be extracted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingSpaceLogo {
    pub key: String,
    pub avatar_url: String,
}

/// A stored Space logo image, ready to turn into a data URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpaceLogoImage {
    pub key: String,
    pub bytes: Vec<u8>,
    pub content_type: String,
}

/// The stored colour inputs for one Space: the user override and the cached
/// logo colour together with the avatar URL it came from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpaceColourState {
    pub key: String,
    pub override_colour: Option<String>,
    pub logo_colour: Option<String>,
    pub avatar_url: Option<String>,
    pub logo_avatar_url: Option<String>,
}

impl SpaceColourState {
    /// The cached logo colour, but only when it came from the current avatar.
    #[must_use]
    pub fn current_logo_colour(&self) -> Option<&str> {
        match (&self.avatar_url, &self.logo_avatar_url) {
            (Some(avatar), Some(processed)) if avatar == processed => {
                self.logo_colour.as_deref().filter(|colour| !colour.is_empty())
            }
            _ => None,
        }
    }
}

/// Filters for [`Store::list_issues`]. Empty vectors and `None` mean no
/// filter on that field.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IssueQuery {
    pub space_keys: Vec<String>,
    pub keys: Vec<String>,
    /// Jira issue ids.
    pub ids: Vec<String>,
    /// Only issues currently matching this synced query.
    pub member_of: Option<String>,
    /// Account id of the assignee.
    pub assignee: Option<String>,
    pub updated_since: Option<Millis>,
    pub limit: Option<u32>,
}

fn category_to_str(category: StatusCategory) -> &'static str {
    match category {
        StatusCategory::ToDo => "to_do",
        StatusCategory::InProgress => "in_progress",
        StatusCategory::Done => "done",
    }
}

fn category_from_str(s: &str) -> StatusCategory {
    match s {
        "in_progress" => StatusCategory::InProgress,
        "done" => StatusCategory::Done,
        _ => StatusCategory::ToDo,
    }
}

const ISSUE_SELECT: &str = "SELECT i.id, i.key, i.space_key, i.summary,
        i.status_id, i.status_name, i.status_category,
        i.priority_id, i.priority_name,
        i.request_type, i.issue_type, i.issue_type_level,
        i.labels, i.resolution, i.description_adf, i.created, i.updated,
        a.account_id, a.display_name, a.kind, a.email, a.avatar_url,
        r.account_id, r.display_name, r.kind, r.email, r.avatar_url,
        i.components, i.fix_versions, i.due_date, i.organizations,
        i.request_participants, i.approvers,
        i.request_participants_known, i.approvers_known
     FROM issues i
     LEFT JOIN users a ON a.account_id = i.assignee_id
     LEFT JOIN users r ON r.account_id = i.reporter_id";

fn map_issue(row: &Row<'_>) -> rusqlite::Result<Issue> {
    let string_list = |index: usize| -> rusqlite::Result<Vec<String>> {
        let json: String = row.get(index)?;
        serde_json::from_str(&json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, Box::new(e))
        })
    };
    let labels = string_list(12)?;
    let named_list = |index: usize| -> rusqlite::Result<Vec<NamedChoice>> {
        let json: String = row.get(index)?;
        serde_json::from_str(&json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, Box::new(e))
        })
    };
    let people_list = |index: usize| -> rusqlite::Result<Vec<UserRef>> {
        let json: String = row.get(index)?;
        serde_json::from_str(&json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, Box::new(e))
        })
    };
    let priority_id: Option<String> = row.get(7)?;
    let priority_name: Option<String> = row.get(8)?;
    let priority = match (priority_id, priority_name) {
        (Some(id), Some(name)) => Some(Priority { id, name }),
        _ => None,
    };
    let status_category: String = row.get(6)?;
    let issue_type_name: Option<String> = row.get(10)?;
    let issue_type_level: Option<i32> = row.get(11)?;
    let issue_type =
        issue_type_name.map(|name| IssueType { name, hierarchy_level: issue_type_level.unwrap_or(0) });
    Ok(Issue {
        id: row.get(0)?,
        key: row.get(1)?,
        space_key: row.get(2)?,
        summary: row.get(3)?,
        status: Status { id: row.get(4)?, name: row.get(5)?, category: category_from_str(&status_category) },
        priority,
        assignee: optional_user_from_row(row, 17)?,
        reporter: optional_user_from_row(row, 22)?,
        request_type: row.get(9)?,
        issue_type,
        labels,
        resolution: row.get(13)?,
        components: named_list(27)?,
        fix_versions: named_list(28)?,
        due_date: row.get(29)?,
        request_participants: people_list(31)?,
        request_participants_known: row.get::<_, i64>(33)? != 0,
        approvers: people_list(32)?,
        approvers_known: row.get::<_, i64>(34)? != 0,
        organizations: string_list(30)?,
        description_adf: row.get(14)?,
        created: row.get(15)?,
        updated: row.get(16)?,
    })
}

impl Store {
    /// Inserts or updates spaces by id.
    pub fn upsert_spaces(&self, spaces: &[Space]) -> Result<()> {
        if spaces.is_empty() {
            return Ok(());
        }
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO spaces (id, key, name, avatar_url, colour, service_desk_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(id) DO UPDATE SET
                     key = excluded.key,
                     name = excluded.name,
                     logo_colour = CASE WHEN spaces.avatar_url IS excluded.avatar_url
                         THEN spaces.logo_colour ELSE NULL END,
                     logo_avatar_url = CASE WHEN spaces.avatar_url IS excluded.avatar_url
                         THEN spaces.logo_avatar_url ELSE NULL END,
                     logo_image = CASE WHEN spaces.avatar_url IS excluded.avatar_url
                         THEN spaces.logo_image ELSE NULL END,
                     logo_image_type = CASE WHEN spaces.avatar_url IS excluded.avatar_url
                         THEN spaces.logo_image_type ELSE NULL END,
                     avatar_url = excluded.avatar_url,
                     colour = COALESCE(excluded.colour, spaces.colour),
                     service_desk_id = excluded.service_desk_id",
            )?;
            for space in spaces {
                stmt.execute(params![
                    space.id,
                    space.key,
                    space.name,
                    space.avatar_url,
                    space.colour,
                    space.service_desk_id
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Lists spaces ordered by name.
    pub fn list_spaces(&self) -> Result<Vec<Space>> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT id, key, name, avatar_url,
                    COALESCE(colour,
                        CASE WHEN avatar_url IS NOT NULL AND logo_avatar_url = avatar_url
                             THEN logo_colour ELSE NULL END) AS colour,
                    service_desk_id
             FROM spaces ORDER BY name ASC, key ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(Space {
                id: row.get(0)?,
                key: row.get(1)?,
                name: row.get(2)?,
                avatar_url: row.get(3)?,
                colour: row.get(4)?,
                service_desk_id: row.get(5)?,
            })
        })?;
        let mut spaces = Vec::new();
        for row in rows {
            spaces.push(row?);
        }
        Ok(spaces)
    }

    /// Sets (or clears) the user override for the Space with `key`. Clearing
    /// restores the cached logo colour, or the automatic fallback.
    pub fn set_space_colour(&self, key: &str, colour: Option<&str>) -> Result<()> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached("UPDATE spaces SET colour = ?1 WHERE key = ?2")?;
        let changed = stmt.execute(params![colour, key])?;
        if changed == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// Caches the colour extracted from `avatar_url`. Ignored when the Space
    /// now has a different avatar URL, so a slow download can't overwrite a
    /// newer logo's result. Returns whether a row was updated.
    pub fn set_space_logo_colour(&self, key: &str, avatar_url: &str, colour: Option<&str>) -> Result<bool> {
        self.set_space_logo(key, avatar_url, colour, None)
    }

    /// Caches the colour and image from one avatar download. The image is
    /// cleared along with the colour when the Space has no kept image.
    /// Ignored when the Space now has a different avatar URL, so a slow
    /// download can't overwrite a newer logo's result. Returns whether a row
    /// was updated.
    pub fn set_space_logo(
        &self,
        key: &str,
        avatar_url: &str,
        colour: Option<&str>,
        image: Option<(&[u8], &str)>,
    ) -> Result<bool> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "UPDATE spaces SET logo_colour = ?1, logo_image = ?2, logo_image_type = ?3,
                    logo_avatar_url = ?4, logo_image_avatar_url = ?4
             WHERE key = ?5 AND avatar_url = ?4",
        )?;
        let (bytes, image_type) = match image {
            Some((bytes, content_type)) => (Some(bytes), Some(content_type)),
            None => (None, None),
        };
        let changed = stmt.execute(params![colour, bytes, image_type, avatar_url, key])?;
        Ok(changed > 0)
    }

    /// Logo images cached for the current avatar URL of each Space.
    pub fn list_space_logos(&self) -> Result<Vec<SpaceLogoImage>> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT key, logo_image, logo_image_type FROM spaces
             WHERE avatar_url IS NOT NULL AND avatar_url != ''
               AND logo_avatar_url = avatar_url
               AND logo_image IS NOT NULL AND logo_image_type IS NOT NULL
               AND logo_image_type != ''
             ORDER BY key ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(SpaceLogoImage { key: row.get(0)?, bytes: row.get(1)?, content_type: row.get(2)? })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Spaces whose avatar URL has not been processed yet.
    pub fn pending_space_logos(&self) -> Result<Vec<PendingSpaceLogo>> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT key, avatar_url FROM spaces
             WHERE avatar_url IS NOT NULL AND TRIM(avatar_url) != ''
               AND (logo_avatar_url IS NULL OR logo_avatar_url != avatar_url
                    OR logo_image_avatar_url IS NULL OR logo_image_avatar_url != avatar_url)
             ORDER BY key ASC",
        )?;
        let rows =
            stmt.query_map([], |row| Ok(PendingSpaceLogo { key: row.get(0)?, avatar_url: row.get(1)? }))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Override and cached logo details for every Space.
    pub fn list_space_colour_states(&self) -> Result<Vec<SpaceColourState>> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT key, colour, logo_colour, avatar_url, logo_avatar_url
             FROM spaces ORDER BY key ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(SpaceColourState {
                key: row.get(0)?,
                override_colour: row.get(1)?,
                logo_colour: row.get(2)?,
                avatar_url: row.get(3)?,
                logo_avatar_url: row.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Inserts or updates issues in a single transaction. Referenced users
    /// are upserted first.
    pub fn upsert_issues(&self, issues: &[Issue]) -> Result<()> {
        if issues.is_empty() {
            return Ok(());
        }
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO issues (
                     id, key, space_key, summary,
                     status_id, status_name, status_category,
                     priority_id, priority_name,
                     assignee_id, reporter_id,
                     request_type, issue_type, issue_type_level, labels, resolution, description_adf,
                     created, updated, components, fix_versions, due_date, organizations,
                     request_participants, approvers,
                     request_participants_known, approvers_known
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27)
                 -- Presence flags keep cached people when a fetched issue
                 -- omitted the field or the site didn't discover it.
                 ON CONFLICT(id) DO UPDATE SET
                     key = excluded.key,
                     space_key = excluded.space_key,
                     summary = excluded.summary,
                     status_id = excluded.status_id,
                     status_name = excluded.status_name,
                     status_category = excluded.status_category,
                     priority_id = excluded.priority_id,
                     priority_name = excluded.priority_name,
                     assignee_id = excluded.assignee_id,
                     reporter_id = excluded.reporter_id,
                     request_type = excluded.request_type,
                     issue_type = excluded.issue_type,
                     issue_type_level = excluded.issue_type_level,
                     labels = excluded.labels,
                     resolution = excluded.resolution,
                     description_adf = excluded.description_adf,
                     created = excluded.created,
                     updated = excluded.updated,
                     components = excluded.components,
                     fix_versions = excluded.fix_versions,
                     due_date = excluded.due_date,
                     organizations = excluded.organizations,
                     request_participants = CASE WHEN excluded.request_participants_known
                                                 THEN excluded.request_participants
                                                 ELSE issues.request_participants END,
                     approvers = CASE WHEN excluded.approvers_known
                                      THEN excluded.approvers
                                      ELSE issues.approvers END,
                     request_participants_known = excluded.request_participants_known,
                     approvers_known = excluded.approvers_known",
            )?;
            for issue in issues {
                if let Some(assignee) = &issue.assignee {
                    upsert_user(&tx, assignee)?;
                }
                if let Some(reporter) = &issue.reporter {
                    upsert_user(&tx, reporter)?;
                }
                let labels = serde_json::to_string(&issue.labels)?;
                let components = serde_json::to_string(&issue.components)?;
                let fix_versions = serde_json::to_string(&issue.fix_versions)?;
                let organizations = serde_json::to_string(&issue.organizations)?;
                let request_participants = serde_json::to_string(&issue.request_participants)?;
                let approvers = serde_json::to_string(&issue.approvers)?;
                stmt.execute(params![
                    issue.id,
                    issue.key,
                    issue.space_key,
                    issue.summary,
                    issue.status.id,
                    issue.status.name,
                    category_to_str(issue.status.category),
                    issue.priority.as_ref().map(|p| p.id.as_str()),
                    issue.priority.as_ref().map(|p| p.name.as_str()),
                    issue.assignee.as_ref().map(|u| u.account_id.as_str()),
                    issue.reporter.as_ref().map(|u| u.account_id.as_str()),
                    issue.request_type,
                    issue.issue_type.as_ref().map(|t| t.name.as_str()),
                    issue.issue_type.as_ref().map(|t| t.hierarchy_level),
                    labels,
                    issue.resolution,
                    issue.description_adf,
                    issue.created,
                    issue.updated,
                    components,
                    fix_versions,
                    issue.due_date,
                    organizations,
                    request_participants,
                    approvers,
                    issue.request_participants_known,
                    issue.approvers_known,
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Fetches an issue by key.
    pub fn get_issue(&self, key: &str) -> Result<Option<Issue>> {
        let conn = self.lock();
        let sql = format!("{ISSUE_SELECT} WHERE i.key = ?1");
        let mut stmt = conn.prepare_cached(&sql)?;
        let issue = stmt.query_row(params![key], map_issue).optional()?;
        Ok(issue)
    }

    /// Lists issues matching `query`, ordered by `updated` descending.
    pub fn list_issues(&self, query: &IssueQuery) -> Result<Vec<Issue>> {
        let mut sql = String::from(ISSUE_SELECT);
        let mut clauses: Vec<String> = Vec::new();
        let mut args: Vec<Value> = Vec::new();

        if !query.space_keys.is_empty() {
            clauses.push(format!("i.space_key IN ({})", placeholders(query.space_keys.len())));
            for key in &query.space_keys {
                args.push(Value::Text(key.clone()));
            }
        }
        if !query.keys.is_empty() {
            clauses.push(format!("i.key IN ({})", placeholders(query.keys.len())));
            for key in &query.keys {
                args.push(Value::Text(key.clone()));
            }
        }
        if !query.ids.is_empty() {
            clauses.push(format!("i.id IN ({})", placeholders(query.ids.len())));
            for id in &query.ids {
                args.push(Value::Text(id.clone()));
            }
        }
        if let Some(q) = &query.member_of {
            clauses.push("i.id IN (SELECT issue_id FROM query_members WHERE query = ?)".to_owned());
            args.push(Value::Text(q.clone()));
        }
        if let Some(assignee) = &query.assignee {
            clauses.push("i.assignee_id = ?".to_owned());
            args.push(Value::Text(assignee.clone()));
        }
        if let Some(since) = query.updated_since {
            clauses.push("i.updated >= ?".to_owned());
            args.push(Value::Integer(since));
        }
        if !clauses.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&clauses.join(" AND "));
        }
        sql.push_str(" ORDER BY i.updated DESC, i.key ASC");
        if let Some(limit) = query.limit {
            sql.push_str(" LIMIT ?");
            args.push(Value::Integer(i64::from(limit)));
        }

        let conn = self.lock();
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(args.iter()), map_issue)?;
        let mut issues = Vec::new();
        for row in rows {
            issues.push(row?);
        }
        Ok(issues)
    }
}

fn placeholders(count: usize) -> String {
    vec!["?"; count].join(", ")
}
