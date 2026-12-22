//! Jump search over the cached issues and Spaces.
//!
//! The SQL side only gathers candidates with bound, wildcard-escaped LIKE
//! patterns. Matching and ordering live in the one pure [`rank_jump`] function
//! so ticket keys, titles and Spaces can be tested without a database.

use quay_core::{Millis, Status, StatusCategory};
use rusqlite::types::Value;
use rusqlite::{Row, params, params_from_iter};

use crate::{Result, Store};

/// The maximum number of rows kept in the seen-ticket index.
pub const JUMP_SEEN_LIMIT: usize = 5_000;

/// A cached ticket candidate for the jump search.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JumpTicket {
    pub key: String,
    pub summary: String,
    pub status: Status,
    pub space_key: String,
    pub updated: Millis,
}

/// A cached Space candidate for the jump search.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JumpSpace {
    pub key: String,
    pub name: String,
}

/// Ranked, bounded jump search results. Tickets always come before Spaces.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct JumpResults {
    pub tickets: Vec<JumpTicket>,
    pub spaces: Vec<JumpSpace>,
}

fn category_to_str(category: StatusCategory) -> &'static str {
    match category {
        StatusCategory::ToDo => "to_do",
        StatusCategory::InProgress => "in_progress",
        StatusCategory::Done => "done",
    }
}

fn category_from_str(value: &str) -> StatusCategory {
    match value {
        "in_progress" => StatusCategory::InProgress,
        "done" => StatusCategory::Done,
        _ => StatusCategory::ToDo,
    }
}

/// Replaces NUL (which SQLite truncates in some string functions) with a
/// space, trims and lower-cases. `None` when nothing is left to search.
fn normalise_query(raw: &str) -> Option<String> {
    let cleaned = raw.replace('\0', " ");
    let trimmed = cleaned.trim();
    if trimmed.is_empty() { None } else { Some(trimmed.to_lowercase()) }
}

/// Escapes SQL LIKE wildcards so `%` and `_` are matched literally. Backslash
/// is the ESCAPE character used by every LIKE in this module.
fn escape_like(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '%' => out.push_str("\\%"),
            '_' => out.push_str("\\_"),
            '\0' => out.push(' '),
            other => out.push(other),
        }
    }
    out
}

fn is_bare_number(query: &str) -> bool {
    !query.is_empty() && query.bytes().all(|b| b.is_ascii_digit())
}

fn key_number(key: &str) -> Option<&str> {
    key.rsplit_once('-').map(|(_, number)| number)
}

fn ticket_key_lower(ticket: &JumpTicket) -> String {
    ticket.key.to_lowercase()
}

/// One ticket row's match bucket: exact key (or allowed bare number), key
/// prefix, then title word match. `None` when it does not match.
fn ticket_bucket(query: &str, terms: &[String], ticket: &JumpTicket, bare_allowed: bool) -> Option<u8> {
    let key = ticket_key_lower(ticket);
    let bare_match = is_bare_number(query) && key_number(&key) == Some(query);
    if key == query || (bare_match && bare_allowed) {
        return Some(0);
    }
    if key.starts_with(query) {
        return Some(1);
    }
    let summary = ticket.summary.to_lowercase();
    if terms.iter().all(|term| summary.contains(term)) { Some(2) } else { None }
}

/// One Space row's match bucket: exact key, key prefix, name prefix, name
/// contains every query word. `None` when it does not match.
fn space_bucket(query: &str, terms: &[String], space: &JumpSpace) -> Option<u8> {
    let key = space.key.to_lowercase();
    if key == query {
        return Some(0);
    }
    if key.starts_with(query) {
        return Some(1);
    }
    let name = space.name.to_lowercase();
    if name.starts_with(query) {
        return Some(2);
    }
    if terms.iter().all(|term| name.contains(term)) { Some(3) } else { None }
}

/// The single ranking function for jump search. It matches and sorts tickets
/// and Spaces, and applies the per-group limits.
///
/// Tickets are ordered by exact key, then key prefix, then title match, with
/// newer updates first when the bucket is the same. A bare number matches
/// only when one ticket has that number or the ticket is in `current_space`.
/// Spaces follow the same buckets by key and name. The caller displays all
/// tickets before all Spaces.
#[must_use]
pub fn rank_jump(
    query: &str,
    tickets: &[JumpTicket],
    spaces: &[JumpSpace],
    current_space: Option<&str>,
    ticket_limit: usize,
    space_limit: usize,
) -> JumpResults {
    let Some(query) = normalise_query(query) else {
        return JumpResults::default();
    };
    let terms: Vec<String> = query.split_whitespace().map(ToOwned::to_owned).collect();
    let current = current_space.map(str::trim).filter(|key| !key.is_empty());
    let bare_total = tickets.iter().filter(|ticket| key_number(&ticket.key) == Some(query.as_str())).count();

    let mut ranked_tickets: Vec<(u8, &JumpTicket)> = tickets
        .iter()
        .filter_map(|ticket| {
            let bare_allowed =
                bare_total == 1 || current.is_some_and(|key| ticket.space_key.eq_ignore_ascii_case(key));
            ticket_bucket(&query, &terms, ticket, bare_allowed).map(|bucket| (bucket, ticket))
        })
        .collect();
    ranked_tickets.sort_by(|(bucket_a, ticket_a), (bucket_b, ticket_b)| {
        bucket_a
            .cmp(bucket_b)
            .then_with(|| ticket_b.updated.cmp(&ticket_a.updated))
            .then_with(|| ticket_a.key.cmp(&ticket_b.key))
    });

    let mut ranked_spaces: Vec<(u8, &JumpSpace)> = spaces
        .iter()
        .filter_map(|space| space_bucket(&query, &terms, space).map(|bucket| (bucket, space)))
        .collect();
    ranked_spaces.sort_by(|(bucket_a, space_a), (bucket_b, space_b)| {
        bucket_a
            .cmp(bucket_b)
            .then_with(|| space_a.name.to_lowercase().cmp(&space_b.name.to_lowercase()))
            .then_with(|| space_a.key.cmp(&space_b.key))
    });

    JumpResults {
        tickets: ranked_tickets.into_iter().take(ticket_limit).map(|(_, ticket)| ticket.clone()).collect(),
        spaces: ranked_spaces.into_iter().take(space_limit).map(|(_, space)| space.clone()).collect(),
    }
}

/// The WHERE clause for ticket candidates in `issues` or `jump_seen`. Every
/// user value is bound; LIKE wildcards are escaped with a backslash.
fn ticket_filter(alias: &str, normalised: &str, terms: &[String], args: &mut Vec<Value>) -> String {
    let mut clauses = vec![format!("LOWER({alias}.key) LIKE ? ESCAPE '\\'")];
    args.push(Value::Text(format!("{}%", escape_like(normalised))));
    if is_bare_number(normalised) {
        clauses.push(format!("LOWER({alias}.key) LIKE ? ESCAPE '\\'"));
        args.push(Value::Text(format!("%-{}", escape_like(normalised))));
    }
    if !terms.is_empty() {
        let mut summary_clauses = Vec::with_capacity(terms.len());
        for term in terms {
            summary_clauses.push(format!("LOWER({alias}.summary) LIKE ? ESCAPE '\\'"));
            args.push(Value::Text(format!("%{}%", escape_like(term))));
        }
        clauses.push(format!("({})", summary_clauses.join(" AND ")));
    }
    clauses.join(" OR ")
}

fn map_jump_ticket(row: &Row<'_>) -> rusqlite::Result<JumpTicket> {
    let category: String = row.get(4)?;
    Ok(JumpTicket {
        key: row.get(0)?,
        summary: row.get(1)?,
        status: Status { id: row.get(2)?, name: row.get(3)?, category: category_from_str(&category) },
        space_key: row.get(5)?,
        updated: row.get(6)?,
    })
}

impl Store {
    /// Records tickets seen in Space lists, child lists and remote jump
    /// search. One transaction per call; the index is bounded to
    /// [`JUMP_SEEN_LIMIT`] rows by pruning the oldest `seen_at` rows.
    pub fn record_jump_seen(&self, tickets: &[JumpTicket], seen_at: Millis) -> Result<()> {
        if tickets.is_empty() {
            return Ok(());
        }
        let mut guard = self.lock();
        let tx = guard.transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO jump_seen (
                     key, summary, status_id, status_name, status_category,
                     space_key, updated, seen_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(key) DO UPDATE SET
                     summary = excluded.summary,
                     status_id = excluded.status_id,
                     status_name = excluded.status_name,
                     status_category = excluded.status_category,
                     space_key = excluded.space_key,
                     updated = excluded.updated,
                     seen_at = excluded.seen_at",
            )?;
            for ticket in tickets {
                stmt.execute(params![
                    ticket.key,
                    ticket.summary,
                    ticket.status.id,
                    ticket.status.name,
                    category_to_str(ticket.status.category),
                    ticket.space_key,
                    ticket.updated,
                    seen_at,
                ])?;
            }
        }
        let limit = i64::try_from(JUMP_SEEN_LIMIT).unwrap_or(i64::MAX);
        tx.execute(
            "DELETE FROM jump_seen WHERE key NOT IN (
                 SELECT key FROM jump_seen ORDER BY seen_at DESC, key ASC LIMIT ?1
             )",
            params![limit],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Searches cached tickets, seen tickets and Spaces for the sidebar jump
    /// field, deduped by key with `issues` winning.
    ///
    /// Every user value is bound as a parameter; LIKE wildcards are escaped
    /// with a backslash so `%`, `_` and quotes are literal text. The returned
    /// order comes from [`rank_jump`].
    pub fn search_jump(
        &self,
        query: &str,
        current_space: Option<&str>,
        ticket_limit: u32,
        space_limit: u32,
    ) -> Result<JumpResults> {
        let Some(normalised) = normalise_query(query) else {
            return Ok(JumpResults::default());
        };
        let ticket_limit = usize::try_from(ticket_limit).unwrap_or(usize::MAX);
        let space_limit = usize::try_from(space_limit).unwrap_or(usize::MAX);
        if ticket_limit == 0 && space_limit == 0 {
            return Ok(JumpResults::default());
        }
        let terms: Vec<String> = normalised.split_whitespace().map(ToOwned::to_owned).collect();
        let conn = self.lock();

        let mut ticket_args = Vec::new();
        let issue_filter = ticket_filter("i", &normalised, &terms, &mut ticket_args);
        let ticket_sql = format!(
            "SELECT i.key, i.summary, i.status_id, i.status_name, i.status_category,
                    i.space_key, i.updated
             FROM issues i
             WHERE {issue_filter}
             ORDER BY i.updated DESC, i.key ASC"
        );
        let mut tickets = {
            let mut stmt = conn.prepare(&ticket_sql)?;
            let rows = stmt.query_map(params_from_iter(ticket_args.iter()), map_jump_ticket)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            out
        };

        // Seen rows for tickets that are not in the issues table; a cached
        // issues row always wins for the same key.
        let mut seen_args = Vec::new();
        let seen_filter = ticket_filter("s", &normalised, &terms, &mut seen_args);
        let seen_sql = format!(
            "SELECT s.key, s.summary, s.status_id, s.status_name, s.status_category,
                    s.space_key, s.updated
             FROM jump_seen s
             WHERE ({seen_filter})
               AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.key = s.key)
             ORDER BY s.updated DESC, s.key ASC"
        );
        {
            let mut stmt = conn.prepare(&seen_sql)?;
            let rows = stmt.query_map(params_from_iter(seen_args.iter()), map_jump_ticket)?;
            for row in rows {
                tickets.push(row?);
            }
        }

        let mut space_clauses = vec!["LOWER(key) LIKE ? ESCAPE '\\'".to_owned()];
        let mut space_args = vec![Value::Text(format!("%{}%", escape_like(&normalised)))];
        if !terms.is_empty() {
            let mut name_clauses = Vec::with_capacity(terms.len());
            for term in &terms {
                name_clauses.push("LOWER(name) LIKE ? ESCAPE '\\'");
                space_args.push(Value::Text(format!("%{}%", escape_like(term))));
            }
            space_clauses.push(format!("({})", name_clauses.join(" AND ")));
        }
        let space_sql = format!(
            "SELECT key, name FROM spaces
             WHERE {}
             ORDER BY name ASC, key ASC",
            space_clauses.join(" OR ")
        );
        let spaces = {
            let mut stmt = conn.prepare(&space_sql)?;
            let rows = stmt.query_map(params_from_iter(space_args.iter()), |row| {
                Ok(JumpSpace { key: row.get(0)?, name: row.get(1)? })
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            out
        };

        Ok(rank_jump(&normalised, &tickets, &spaces, current_space, ticket_limit, space_limit))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ticket(key: &str, summary: &str, updated: Millis) -> JumpTicket {
        JumpTicket {
            key: key.to_owned(),
            summary: summary.to_owned(),
            status: Status { id: "1".to_owned(), name: "Open".to_owned(), category: StatusCategory::ToDo },
            space_key: key.split_once('-').map_or("", |(space, _)| space).to_owned(),
            updated,
        }
    }

    fn jump_space(key: &str, name: &str) -> JumpSpace {
        JumpSpace { key: key.to_owned(), name: name.to_owned() }
    }

    #[test]
    fn ranking_puts_tickets_first_then_exact_prefix_and_title() {
        let tickets = vec![
            ticket("BRT-1044", "Halden account weekly sync", 400),
            ticket("HAL-109", "Depot scanner", 200),
            ticket("HAL-100", "Depot scanner logs", 100),
        ];
        let spaces = vec![jump_space("HAL", "Halden Logistics"), jump_space("BRT", "Brightwell Foods")];

        let exact = rank_jump("hal-100", &tickets, &spaces, None, 8, 4);
        assert_eq!(exact.tickets.len(), 1);
        assert_eq!(exact.tickets[0].key, "HAL-100");
        assert!(exact.spaces.is_empty());

        let prefix = rank_jump("hal-10", &tickets, &spaces, None, 8, 4);
        let keys: Vec<&str> = prefix.tickets.iter().map(|t| t.key.as_str()).collect();
        assert_eq!(keys, vec!["HAL-109", "HAL-100"]);

        let hal = rank_jump("hal", &tickets, &spaces, None, 8, 4);
        let keys: Vec<&str> = hal.tickets.iter().map(|t| t.key.as_str()).collect();
        assert_eq!(keys, vec!["HAL-109", "HAL-100", "BRT-1044"]);
        assert_eq!(hal.spaces.len(), 1);
        assert_eq!(hal.spaces[0].key, "HAL");
    }

    #[test]
    fn ties_break_by_updated_then_key() {
        let tickets =
            vec![ticket("HAL-1", "One", 100), ticket("HAL-2", "Two", 300), ticket("HAL-3", "Three", 300)];
        let ranked = rank_jump("hal", &tickets, &[], None, 8, 4);
        let keys: Vec<&str> = ranked.tickets.iter().map(|t| t.key.as_str()).collect();
        assert_eq!(keys, vec!["HAL-2", "HAL-3", "HAL-1"]);
    }

    #[test]
    fn bare_numbers_need_to_be_unambiguous_or_in_the_current_space() {
        let tickets = vec![
            ticket("HAL-100", "Halden scanner", 300),
            ticket("BRT-100", "Brightwell invoice", 200),
            ticket("HAL-200", "Halden manifest", 100),
        ];
        let ambiguous = rank_jump("100", &tickets, &[], None, 8, 4);
        assert!(ambiguous.tickets.is_empty(), "two Spaces have ticket 100");

        let in_space = rank_jump("100", &tickets, &[], Some("brt"), 8, 4);
        assert_eq!(in_space.tickets.len(), 1);
        assert_eq!(in_space.tickets[0].key, "BRT-100");

        let unique = rank_jump("200", &tickets, &[], None, 8, 4);
        assert_eq!(unique.tickets.len(), 1);
        assert_eq!(unique.tickets[0].key, "HAL-200");
    }

    #[test]
    fn title_matching_is_case_insensitive_and_needs_every_word() {
        let tickets = vec![
            ticket("BRT-1", "Halden Logistics pallet SCANNER rollout", 100),
            ticket("BRT-2", "Halden Logistics invoice", 200),
        ];
        let both = rank_jump("  LOGISTICS scanner ", &tickets, &[], None, 8, 4);
        assert_eq!(both.tickets.len(), 1);
        assert_eq!(both.tickets[0].key, "BRT-1");
        assert!(rank_jump("halden missing", &tickets, &[], None, 8, 4).tickets.is_empty());
    }

    #[test]
    fn spaces_match_by_key_or_name_and_are_limited() {
        let spaces = vec![
            jump_space("HAL", "Halden Logistics"),
            jump_space("BRT", "Brightwell Foods"),
            jump_space("MFC", "Marlow & Finch"),
            jump_space("OKA", "Okapi Studio"),
            jump_space("INT", "Internal"),
        ];
        let by_key = rank_jump("ha", &[], &spaces, None, 8, 4);
        assert_eq!(by_key.spaces[0].key, "HAL");
        let by_name = rank_jump("logistics", &[], &spaces, None, 8, 4);
        assert_eq!(by_name.spaces.len(), 1);
        assert_eq!(by_name.spaces[0].key, "HAL");
        let limited = rank_jump("a", &[], &spaces, None, 8, 2);
        assert_eq!(limited.spaces.len(), 2);
        assert!(rank_jump("", &[], &spaces, None, 8, 4).spaces.is_empty());
    }

    #[test]
    fn limits_and_ordering_hold() {
        let tickets: Vec<JumpTicket> =
            (0..12).map(|n| ticket(&format!("HAL-{n}"), "Scanner", 100 - n)).collect();
        let spaces: Vec<JumpSpace> =
            (0..6).map(|n| jump_space(&format!("HAL{n}"), &format!("Halden {n}"))).collect();
        let ranked = rank_jump("hal", &tickets, &spaces, None, 8, 4);
        assert_eq!(ranked.tickets.len(), 8);
        assert_eq!(ranked.tickets[0].key, "HAL-0");
        assert_eq!(ranked.spaces.len(), 4);
    }
}
