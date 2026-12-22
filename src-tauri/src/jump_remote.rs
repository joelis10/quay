//! Remote jump search: read-only Jira JQL for tickets not seen locally yet.
//!
//! JQL syntax references:
//! - `summary ~` and text-search terms: Atlassian JQL fields, Summary
//!   <https://support.atlassian.com/jira-software-cloud/docs/jql-fields/> and
//!   text search syntax
//!   <https://support.atlassian.com/jira-software-cloud/docs/search-for-work-items-using-the-text-field/>.
//! - Reserved text-search characters need two backslashes in a JQL string
//!   (for example `field ~ "\\(text"`); see "Restricted words and characters"
//!   <https://support.atlassian.com/jira-software-cloud/docs/what-is-advanced-search-in-jira-cloud/#Restricted-words-and-characters>.
//! - `lastViewed` is documented as a DATE field in the JQL fields reference
//!   and is used as an ORDER BY field in Atlassian's JQL examples/community
//!   answers (for example `lastViewed >= startOfDay() order by lastViewed`):
//!   <https://support.atlassian.com/jira-software-cloud/docs/jql-keywords>.
//!   If a site rejects that sort with 400, the title search is retried once
//!   ordered by `updated` alone, so remote search never silently dies.

use quay_core::Issue;
use quay_jira::{JiraClient, JiraError};
use quay_store::JumpTicket;
use tauri::State;

use crate::commands::JumpSearchTicket;
use crate::error::CommandResult;
use crate::state::AppState;
use crate::sync::now_ms;

const REMOTE_LIMIT: u32 = 8;

/// Text-search reserved characters that must be escaped in a Lucene term.
/// Atlassian's "Restricted words and characters" lists `+ - & | ! ( ) { } [ ]
/// ^ ~ * ? : \ /`; in a JQL string each needs a double backslash.
const JQL_TEXT_RESERVED: &[char] =
    &['+', '-', '&', '|', '!', '(', ')', '{', '}', '[', ']', '^', '~', '*', '?', ':', '\\', '/'];

fn key_lookup(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let (project, number) = trimmed.rsplit_once('-')?;
    if project.is_empty() || project.len() > 64 {
        return None;
    }
    let mut chars = project.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphabetic() {
        return None;
    }
    if !project.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_') {
        return None;
    }
    if number.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(format!("{}-{}", project.to_ascii_uppercase(), number))
}

/// Escapes one free-text search term. First Lucene reserved characters get a
/// backslash (so the text parser treats them literally), then the JQL string
/// literal escapes backslashes and double quotes. For example `foo-bar`
/// becomes `foo\\-bar` in the JQL source.
fn escape_text_term(term: &str) -> Option<String> {
    let mut lucene = String::new();
    for ch in term.chars() {
        if ch == '\0' || ch.is_control() {
            continue;
        }
        if JQL_TEXT_RESERVED.contains(&ch) {
            lucene.push('\\');
        }
        lucene.push(ch);
    }
    // A term with no letters or digits (`=`, `"`, `)`) matches nothing useful
    // and can make Jira reject the whole query, so drop it.
    if !lucene.chars().any(char::is_alphanumeric) {
        return None;
    }
    let mut jql = String::with_capacity(lucene.len() + 2);
    for ch in lucene.chars() {
        match ch {
            '\\' => jql.push_str("\\\\"),
            '"' => jql.push_str("\\\""),
            other => jql.push(other),
        }
    }
    Some(jql)
}

const ORDER_RECENT: &str = " ORDER BY lastViewed DESC, updated DESC";
const ORDER_UPDATED: &str = " ORDER BY updated DESC";

/// Builds the read-only JQL for remote jump search. A key-like query is an
/// exact `key = "KEY"` lookup (no sort, so a 400 can only mean the key doesn't
/// exist); anything else ANDs prefix terms on the summary, most recently viewed
/// first.
#[must_use]
pub fn jump_remote_jql(query: &str) -> Option<String> {
    jump_remote_jql_ordered(query, ORDER_RECENT)
}

fn jump_remote_jql_ordered(query: &str, order: &str) -> Option<String> {
    let cleaned = query.replace('\0', " ");
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(key) = key_lookup(trimmed) {
        return Some(format!("key = {}", crate::space::jql_quote(&key)));
    }
    let terms: Vec<String> = trimmed.split_whitespace().filter_map(escape_text_term).collect();
    if terms.is_empty() {
        return None;
    }
    let clauses: Vec<String> = terms.iter().map(|term| format!("summary ~ \"{term}*\"")).collect();
    Some(format!("{}{order}", clauses.join(" AND ")))
}

/// Converts a Jira issue into the lightweight row stored in `jump_seen`.
#[must_use]
pub(crate) fn jump_ticket(issue: &Issue) -> JumpTicket {
    JumpTicket {
        key: issue.key.clone(),
        summary: issue.summary.clone(),
        status: issue.status.clone(),
        space_key: issue.space_key.clone(),
        updated: issue.updated,
    }
}

/// Records seen tickets on the supervisor in a background blocking task so
/// callers are not slowed by SQLite writes.
pub(crate) fn record_seen(state: &AppState, tickets: Vec<JumpTicket>) {
    if tickets.is_empty() {
        return;
    }
    let store = state.store.clone();
    let seen_at = now_ms();
    state.supervisor.spawn("jump-seen", async move {
        match tokio::task::spawn_blocking(move || store.record_jump_seen(&tickets, seen_at)).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => tracing::debug!("could not record seen tickets: {e}"),
            Err(e) => tracing::debug!("seen ticket task failed: {e}"),
        }
    });
}

pub(crate) async fn fetch_remote_jump(
    client: &JiraClient,
    query: &str,
) -> quay_jira::Result<Vec<JumpTicket>> {
    let Some(jql) = jump_remote_jql(query) else {
        return Ok(Vec::new());
    };
    let rows = |page: quay_jira::RowPage| page.rows.iter().map(|row| jump_ticket(&row.issue)).collect();
    match client.search_row_page(&jql, None, REMOTE_LIMIT).await {
        Ok(page) => Ok(rows(page)),
        // Jira rejects an unknown exact key with 400: simply no result. For a
        // title search the likely cause is the lastViewed sort, so retry once
        // ordered by updated.
        Err(JiraError::Http { status: 400, .. }) => {
            let Some(fallback) = jump_remote_jql_ordered(query, ORDER_UPDATED).filter(|f| *f != jql) else {
                return Ok(Vec::new());
            };
            match client.search_row_page(&fallback, None, REMOTE_LIMIT).await {
                Ok(page) => Ok(rows(page)),
                Err(JiraError::Http { status: 400, .. }) => Ok(Vec::new()),
                Err(e) => Err(e),
            }
        }
        Err(e) => Err(e),
    }
}

/// Read-only remote title/key search for the sidebar jump field. Offline,
/// signed out, rate limited or erroring requests return an empty list so the
/// interface keeps local results without an error.
#[tauri::command]
pub async fn search_jump_remote(
    state: State<'_, AppState>,
    query: String,
) -> CommandResult<Vec<JumpSearchTicket>> {
    if jump_remote_jql(&query).is_none() {
        return Ok(Vec::new());
    }
    let (_, client) = match state.live_session().await {
        Ok(session) => session,
        Err(_) => return Ok(Vec::new()),
    };
    let tickets = match fetch_remote_jump(&client, &query).await {
        Ok(tickets) => tickets,
        Err(e) => {
            tracing::debug!("remote jump search skipped: {e}");
            return Ok(Vec::new());
        }
    };
    if tickets.is_empty() {
        return Ok(Vec::new());
    }
    let seen = tickets.clone();
    let seen_at = now_ms();
    if let Err(e) = state.db(move |store| store.record_jump_seen(&seen, seen_at)).await {
        tracing::debug!("could not record remote jump results: {e}");
    }
    let spaces = state.db(|store| store.list_spaces()).await.unwrap_or_default();
    let colours = crate::panels::colour_map(&spaces);
    Ok(tickets
        .into_iter()
        .map(|ticket| JumpSearchTicket {
            key: ticket.key,
            summary: ticket.summary,
            status: ticket.status,
            space_colour: colours.get(&ticket.space_key).cloned(),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use quay_mock::{Fixtures, JIRA_EMAIL, JIRA_TOKEN, MockServer};
    use secrecy::SecretString;

    use super::*;

    fn now() -> i64 {
        i64::try_from(SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis()).unwrap()
    }

    #[tokio::test]
    async fn remote_fetch_reads_the_mock_and_treats_unknown_key_as_no_result() {
        let server = MockServer::start(Fixtures::standard(now())).await.unwrap();
        let client =
            JiraClient::new(&server.base_url(), JIRA_EMAIL, &SecretString::from(JIRA_TOKEN)).unwrap();

        let key = fetch_remote_jump(&client, "hal-1").await.unwrap();
        assert_eq!(key.len(), 1);
        assert_eq!(key[0].key, "HAL-1");

        let unknown = fetch_remote_jump(&client, "XHF-1569").await.unwrap();
        assert!(unknown.is_empty(), "unknown key 400 becomes no result");

        let title = fetch_remote_jump(&client, "pallet scanner").await.unwrap();
        assert!(title.len() <= 8);
        assert!(title.iter().any(|ticket| ticket.key == "HAL-1"), "{:?}", title);

        let injection = fetch_remote_jump(&client, r#"") OR project = X"#).await;
        assert!(injection.is_ok(), "injection-like input never breaks JQL parsing: {injection:?}");

        let requests = server.state().requests();
        assert!(requests.iter().all(|request| request.method != "PUT" && request.method != "DELETE"));
        let key_search = requests
            .iter()
            .filter(|request| request.method == "POST" && request.path == "/rest/api/3/search/jql")
            .find(|request| request.body.contains("XHF-1569"))
            .expect("unknown key search request");
        let body: serde_json::Value = serde_json::from_str(&key_search.body).unwrap();
        assert_eq!(body["maxResults"], 8);
        assert_eq!(body["jql"], r#"key = "XHF-1569""#);
        let key_found = requests
            .iter()
            .filter(|request| request.method == "POST" && request.path == "/rest/api/3/search/jql")
            .find(|request| request.body.contains(r#"key = \"HAL-1\""#))
            .expect("known key search request");
        let body: serde_json::Value = serde_json::from_str(&key_found.body).unwrap();
        assert_eq!(body["maxResults"], 8);
        let title_search = requests
            .iter()
            .filter(|request| request.method == "POST" && request.path == "/rest/api/3/search/jql")
            .find(|request| request.body.contains("summary ~"))
            .expect("title search request");
        let body: serde_json::Value = serde_json::from_str(&title_search.body).unwrap();
        assert_eq!(
            body["jql"],
            r#"summary ~ "pallet*" AND summary ~ "scanner*" ORDER BY lastViewed DESC, updated DESC"#
        );
        server.stop().await;
    }

    #[test]
    fn key_like_queries_use_exact_key_lookup() {
        assert_eq!(jump_remote_jql("xhf-1569").as_deref(), Some(r#"key = "XHF-1569""#));
        assert_eq!(jump_remote_jql("  HAL_2-7 ").as_deref(), Some(r#"key = "HAL_2-7""#));
    }

    #[test]
    fn text_queries_and_prefix_terms_are_escaped() {
        assert_eq!(
            jump_remote_jql("halden scanner").as_deref(),
            Some(r#"summary ~ "halden*" AND summary ~ "scanner*" ORDER BY lastViewed DESC, updated DESC"#)
        );
        // Quotes and backslashes are escaped inside the JQL string.
        assert_eq!(
            jump_remote_jql(r#"a"b"#).as_deref(),
            Some(r#"summary ~ "a\"b*" ORDER BY lastViewed DESC, updated DESC"#)
        );
        // Reserved text-search characters get a double backslash in JQL.
        assert_eq!(
            jump_remote_jql("foo-bar").as_deref(),
            Some(r#"summary ~ "foo\\-bar*" ORDER BY lastViewed DESC, updated DESC"#)
        );
        assert_eq!(
            jump_remote_jql("(test)").as_deref(),
            Some(r#"summary ~ "\\(test\\)*" ORDER BY lastViewed DESC, updated DESC"#)
        );
        assert_eq!(
            jump_remote_jql(r#"a\b"#).as_deref(),
            Some(r#"summary ~ "a\\\\b*" ORDER BY lastViewed DESC, updated DESC"#)
        );
    }

    #[test]
    fn injection_like_input_stays_in_summary_strings() {
        let built = jump_remote_jql(r#"" ) OR project = X"#).unwrap_or_default();
        assert_eq!(
            built,
            r#"summary ~ "OR*" AND summary ~ "project*" AND summary ~ "X*" ORDER BY lastViewed DESC, updated DESC"#
        );
        assert!(!built.contains(" OR project = "));
        let built = jump_remote_jql(r#"") OR project = X"#).unwrap_or_default();
        assert_eq!(
            built,
            r#"summary ~ "OR*" AND summary ~ "project*" AND summary ~ "X*" ORDER BY lastViewed DESC, updated DESC"#
        );
        let mixed = jump_remote_jql(r#"a")b"#).unwrap_or_default();
        assert_eq!(
            mixed, r#"summary ~ "a\"\\)b*" ORDER BY lastViewed DESC, updated DESC"#,
            "quote and bracket stay escaped inside a real term"
        );
        assert!(built.starts_with("summary ~ "));
        assert_eq!(jump_remote_jql(r#"" = )"#), None, "symbol-only input sends nothing");
        assert!(!built.contains(" OR project = "));
    }

    #[test]
    fn title_fallback_sorts_by_updated_and_key_lookups_have_no_sort() {
        assert_eq!(
            jump_remote_jql_ordered("pallet", ORDER_UPDATED).as_deref(),
            Some(r#"summary ~ "pallet*" ORDER BY updated DESC"#)
        );
        assert_eq!(jump_remote_jql_ordered("hal-1", ORDER_UPDATED), jump_remote_jql("hal-1"));
    }

    #[test]
    fn blank_and_nul_queries_have_no_jql() {
        assert_eq!(jump_remote_jql(""), None);
        assert_eq!(jump_remote_jql("  \t\n"), None);
        assert_eq!(jump_remote_jql("\0"), None);
        let with_nul = jump_remote_jql("hal\0den").unwrap_or_default();
        assert_eq!(
            with_nul,
            r#"summary ~ "hal*" AND summary ~ "den*" ORDER BY lastViewed DESC, updated DESC"#
        );
    }
}
