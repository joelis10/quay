//! Full-text search over cached comment bodies (SQLite FTS5).

use rusqlite::params;

use crate::{Result, Store};

/// One full-text search match.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommentHit {
    pub comment_id: String,
    pub issue_id: String,
    pub issue_key: String,
    pub snippet: String,
}

/// Turns arbitrary user or AI input into a safe FTS5 query: every
/// whitespace-separated term is quoted as an FTS5 string with inner quotes
/// doubled, then terms are ANDed together. Returns `None` when there are no
/// terms.
fn escape_fts_query(raw: &str) -> Option<String> {
    // NUL terminates the query inside SQLite's FTS5 tokenizer, so drop it
    // before quoting (a quoted string truncated at NUL would be unterminated).
    let cleaned = raw.replace('\0', " ");
    let terms: Vec<String> =
        cleaned.split_whitespace().map(|term| format!("\"{}\"", term.replace('"', "\"\""))).collect();
    if terms.is_empty() { None } else { Some(terms.join(" ")) }
}

impl Store {
    /// Searches cached comments, returning up to `limit` hits ranked by
    /// relevance.
    pub fn search_comments(&self, query: &str, limit: u32) -> Result<Vec<CommentHit>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let Some(match_query) = escape_fts_query(query) else {
            return Ok(Vec::new());
        };
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT c.id, c.issue_id, i.key, snippet(comments_fts, 0, '[', ']', '…', 12)
             FROM comments_fts
             JOIN comments c ON c.seq = comments_fts.rowid
             JOIN issues i ON i.id = c.issue_id
             WHERE comments_fts MATCH ?1
             ORDER BY bm25(comments_fts)
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![match_query, limit], |row| {
            Ok(CommentHit {
                comment_id: row.get(0)?,
                issue_id: row.get(1)?,
                issue_key: row.get(2)?,
                snippet: row.get(3)?,
            })
        })?;
        let mut hits = Vec::new();
        for row in rows {
            hits.push(row?);
        }
        Ok(hits)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_terms_and_quotes() {
        assert_eq!(escape_fts_query(""), None);
        assert_eq!(escape_fts_query("   \t\n"), None);
        assert_eq!(escape_fts_query("cafe"), Some("\"cafe\"".to_owned()));
        assert_eq!(escape_fts_query("foo\" OR bar*"), Some("\"foo\"\"\" \"OR\" \"bar*\"".to_owned()));
        assert_eq!(escape_fts_query("NEAR("), Some("\"NEAR(\"".to_owned()));
        assert_eq!(escape_fts_query("\0"), None);
        assert_eq!(escape_fts_query("foo\0bar"), Some("\"foo\" \"bar\"".to_owned()));
    }
}
