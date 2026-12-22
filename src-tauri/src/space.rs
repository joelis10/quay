//! The Space ticket list: a read-only search of one Space's issues in Jira,
//! with server-side filtering, sorting and paging.

use futures::{StreamExt, TryStreamExt};
use quay_core::{Millis, Priority, Status, StatusCategory, UserRef};
use quay_jira::JiraClient;
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::State;

use crate::error::{CommandError, CommandResult};
use crate::jump_remote::{jump_ticket, record_seen};
use crate::state::{AppState, jira_error};

const DEFAULT_PAGE_SIZE: u32 = 50;
const MAX_PAGE_SIZE: u32 = 100;
const MAX_SPACE_KEY_LEN: usize = 32;
/// Children fetched for the ticket page's "Child tickets" section.
const MAX_CHILD_TICKETS: u32 = 100;
const MAX_ISSUE_KEY_LEN: usize = 64;

/// Who the ticket is assigned to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AssigneeFilter {
    #[default]
    Anyone,
    Me,
    Unassigned,
}

/// What the Space ticket list is narrowed to. Empty lists mean no narrowing.
/// Statuses are matched by name, so one name covers every workflow's status
/// of that name.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpaceFilters {
    #[serde(default)]
    pub status_categories: Vec<StatusCategory>,
    #[serde(default)]
    pub statuses: Vec<String>,
    #[serde(default)]
    pub assignee: AssigneeFilter,
    #[serde(default)]
    pub issue_types: Vec<String>,
    #[serde(default)]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SpaceSortField {
    Key,
    Summary,
    Status,
    Assignee,
    Priority,
    Type,
    Created,
    Updated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SortDirection {
    Asc,
    Desc,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpaceSort {
    pub field: SpaceSortField,
    pub direction: SortDirection,
}

impl Default for SpaceSort {
    fn default() -> Self {
        Self { field: SpaceSortField::Updated, direction: SortDirection::Desc }
    }
}

/// One ticket row in a Space list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpaceTicketRow {
    pub key: String,
    pub summary: String,
    pub status: Status,
    pub assignee: Option<UserRef>,
    pub priority: Option<Priority>,
    pub issue_type: Option<String>,
    pub reporter: Option<UserRef>,
    pub created: Millis,
    pub updated: Millis,
}

/// One page of a Space's tickets. Jira's enhanced search has no exact total,
/// so only loaded rows and the next page token are returned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpaceTickets {
    pub rows: Vec<SpaceTicketRow>,
    pub next_page_token: Option<String>,
}

/// An issue type in a Space and how many tickets of that type match the
/// list's other filters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpaceIssueType {
    pub name: String,
    pub count: u32,
}

/// A status in a Space and how many tickets in it match the list's other
/// filters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpaceStatus {
    pub status: Status,
    pub count: u32,
}

/// A parent ticket's children for the ticket page. `rows` is capped at 100;
/// `total` and `done` come from approximate-count only when there are more.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TicketChildren {
    pub rows: Vec<SpaceTicketRow>,
    pub total: u64,
    /// How many of all the children (not just the rows) are done.
    pub done: u64,
}

/// Validates a Jira project key and normalises it to upper case.
fn normalise_space_key(raw: &str) -> CommandResult<String> {
    let key = raw.trim().to_ascii_uppercase();
    let valid = !key.is_empty()
        && key.len() <= MAX_SPACE_KEY_LEN
        && key.as_bytes().first().is_some_and(u8::is_ascii_uppercase)
        && key.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_');
    if valid { Ok(key) } else { Err(CommandError::Invalid("That isn't a valid Space key".into())) }
}

/// Validates a Jira issue key (for example `HAL-482`) and normalises it to
/// upper case. Only letters, digits, dashes and underscores are accepted, so
/// the key can't alter the JQL it is quoted into.
fn normalise_issue_key(raw: &str) -> CommandResult<String> {
    let key = raw.trim().to_ascii_uppercase();
    let valid = key.len() <= MAX_ISSUE_KEY_LEN
        && key.rsplit_once('-').is_some_and(|(project, number)| {
            !project.is_empty()
                && project.len() <= MAX_SPACE_KEY_LEN
                && project.as_bytes().first().is_some_and(u8::is_ascii_uppercase)
                && project.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
                && !number.is_empty()
                && number.bytes().all(|b| b.is_ascii_digit())
        });
    if valid { Ok(key) } else { Err(CommandError::Invalid("That isn't a valid ticket key".into())) }
}

/// JQL for a parent ticket's children, in the parent's rank order. `parent`
/// and `ORDER BY Rank` follow Atlassian's JQL field docs.
pub fn children_jql(parent_key: &str) -> CommandResult<String> {
    Ok(format!("{} ORDER BY Rank ASC", children_where(parent_key)?))
}

/// The children clause without ordering, for counts.
fn children_where(parent_key: &str) -> CommandResult<String> {
    let key = normalise_issue_key(parent_key)?;
    Ok(format!("parent = {}", jql_quote(&key)))
}

/// Quotes a value as a JQL string literal. Backslashes and double quotes are
/// escaped so no input can close the literal or add clauses.
pub(crate) fn jql_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            c if c.is_control() => out.push(' '),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Collapses whitespace in free text so newlines and tabs become single spaces.
fn clean_text(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Jira's text search parses Lucene syntax, so operators such as `(`, `:`,
/// `*` or a leading `-` in the user's words make Jira reject the query.
/// They become spaces: search text is words, never syntax.
pub(crate) fn search_words(value: &str) -> String {
    const RESERVED: &[char] =
        &['+', '&', '|', '!', '(', ')', '{', '}', '[', ']', '^', '~', '*', '?', ':', '\\', '/', '"'];
    let spaced: String = value.chars().map(|c| if RESERVED.contains(&c) { ' ' } else { c }).collect();
    spaced
        .split_whitespace()
        .map(|word| word.trim_start_matches('-'))
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn category_jql(category: StatusCategory) -> &'static str {
    match category {
        StatusCategory::ToDo => "To Do",
        StatusCategory::InProgress => "In Progress",
        StatusCategory::Done => "Done",
    }
}

fn sort_field_jql(field: SpaceSortField) -> &'static str {
    match field {
        SpaceSortField::Key => "key",
        SpaceSortField::Summary => "summary",
        SpaceSortField::Status => "status",
        SpaceSortField::Assignee => "assignee",
        SpaceSortField::Priority => "priority",
        SpaceSortField::Type => "issuetype",
        SpaceSortField::Created => "created",
        SpaceSortField::Updated => "updated",
    }
}

/// Builds the JQL for a Space ticket list. Every user-supplied value is
/// validated or quoted; filters are ANDed and the sort is always explicit.
pub fn space_jql(space_key: &str, filters: &SpaceFilters, sort: SpaceSort) -> CommandResult<String> {
    let direction = match sort.direction {
        SortDirection::Asc => "ASC",
        SortDirection::Desc => "DESC",
    };
    Ok(format!("{} ORDER BY {} {direction}", space_where(space_key, filters)?, sort_field_jql(sort.field)))
}

/// `field = "A"` or `field in ("A", "B")` for the given names, cleaned and
/// deduped ignoring case; none for no names.
fn names_clause(field: &str, names: &[String]) -> Option<String> {
    let mut cleaned: Vec<String> = Vec::new();
    for name in names {
        let name = clean_text(name);
        if !name.is_empty() && !cleaned.iter().any(|existing| existing.eq_ignore_ascii_case(&name)) {
            cleaned.push(name);
        }
    }
    match cleaned.as_slice() {
        [] => None,
        [only] => Some(format!("{field} = {}", jql_quote(only))),
        many => {
            let list: Vec<String> = many.iter().map(|name| jql_quote(name)).collect();
            Some(format!("{field} in ({})", list.join(", ")))
        }
    }
}

/// The filter part of a Space list's JQL, without the sort.
fn space_where(space_key: &str, filters: &SpaceFilters) -> CommandResult<String> {
    let key = normalise_space_key(space_key)?;
    let mut clauses = vec![format!("project = {}", jql_quote(&key))];

    let mut categories: Vec<StatusCategory> = Vec::new();
    for category in &filters.status_categories {
        if !categories.contains(category) {
            categories.push(*category);
        }
    }
    if !categories.is_empty() && categories.len() < 3 {
        let parts: Vec<String> = categories
            .iter()
            .map(|category| format!("statusCategory = {}", jql_quote(category_jql(*category))))
            .collect();
        if parts.len() == 1 {
            clauses.extend(parts);
        } else {
            clauses.push(format!("({})", parts.join(" OR ")));
        }
    }

    match filters.assignee {
        AssigneeFilter::Anyone => {}
        AssigneeFilter::Me => clauses.push("assignee = currentUser()".into()),
        AssigneeFilter::Unassigned => clauses.push("assignee is EMPTY".into()),
    }

    clauses.extend(names_clause("status", &filters.statuses));
    clauses.extend(names_clause("issuetype", &filters.issue_types));

    if let Some(text) = &filters.text {
        let cleaned = search_words(text);
        if !cleaned.is_empty() {
            clauses.push(format!("text ~ {}", jql_quote(&cleaned)));
        }
    }

    Ok(clauses.join(" AND "))
}

fn effective_page_size(requested: Option<u32>) -> u32 {
    requested.unwrap_or(DEFAULT_PAGE_SIZE).clamp(1, MAX_PAGE_SIZE)
}

fn ticket_row(row: quay_jira::IssueRow) -> SpaceTicketRow {
    SpaceTicketRow {
        key: row.issue.key,
        summary: row.issue.summary,
        status: row.issue.status,
        assignee: row.issue.assignee,
        priority: row.issue.priority,
        issue_type: row.issue_type,
        reporter: row.issue.reporter,
        created: row.issue.created,
        updated: row.issue.updated,
    }
}

async fn fetch_tickets_with_seen(
    client: &JiraClient,
    jql: &str,
    page_token: Option<&str>,
    page_size: u32,
) -> CommandResult<(SpaceTickets, Vec<quay_store::JumpTicket>)> {
    let page = client.search_row_page(jql, page_token, page_size).await.map_err(jira_error)?;
    let seen: Vec<quay_store::JumpTicket> = page.rows.iter().map(|row| jump_ticket(&row.issue)).collect();
    let rows = page.rows.into_iter().map(ticket_row).collect();
    Ok((SpaceTickets { rows, next_page_token: page.next }, seen))
}

#[cfg(test)]
async fn fetch_tickets(
    client: &JiraClient,
    jql: &str,
    page_token: Option<&str>,
    page_size: u32,
) -> CommandResult<SpaceTickets> {
    Ok(fetch_tickets_with_seen(client, jql, page_token, page_size).await?.0)
}

async fn fetch_children_with_seen(
    client: &JiraClient,
    parent_key: &str,
) -> CommandResult<(TicketChildren, Vec<quay_store::JumpTicket>)> {
    let jql = children_jql(parent_key)?;
    let page = client.search_row_page(&jql, None, MAX_CHILD_TICKETS).await.map_err(jira_error)?;
    let seen: Vec<quay_store::JumpTicket> = page.rows.iter().map(|row| jump_ticket(&row.issue)).collect();
    let rows: Vec<SpaceTicketRow> = page.rows.into_iter().map(ticket_row).collect();
    let loaded = rows.len() as u64;
    let loaded_done = rows.iter().filter(|row| row.status.category == StatusCategory::Done).count() as u64;
    let (total, done) = if page.next.is_some() {
        // More children than shown: count them all, and the done ones, in Jira.
        let all = children_where(parent_key)?;
        let finished = format!("{all} AND statusCategory = Done");
        let (total, done) =
            futures::try_join!(client.approximate_count(&all), client.approximate_count(&finished))
                .map_err(jira_error)?;
        (total.max(loaded), done.max(loaded_done))
    } else {
        (loaded, loaded_done)
    };
    Ok((TicketChildren { rows, total, done: done.min(total) }, seen))
}

#[cfg(test)]
async fn fetch_children(client: &JiraClient, parent_key: &str) -> CommandResult<TicketChildren> {
    Ok(fetch_children_with_seen(client, parent_key).await?.0)
}

/// One page of a Space's tickets, read from Jira.
#[tauri::command]
pub async fn space_tickets(
    state: State<'_, AppState>,
    space_key: String,
    filters: SpaceFilters,
    sort: Option<SpaceSort>,
    page_token: Option<String>,
    page_size: Option<u32>,
) -> CommandResult<SpaceTickets> {
    let jql = space_jql(&space_key, &filters, sort.unwrap_or_default())?;
    let token = page_token.as_deref().filter(|token| !token.is_empty());
    let (_, client) = state.live_session().await?;
    let (page, seen) = fetch_tickets_with_seen(&client, &jql, token, effective_page_size(page_size)).await?;
    record_seen(state.inner(), seen);
    Ok(page)
}

/// At most this many count requests run at once.
const TYPE_COUNT_CONCURRENCY: usize = 4;

/// How many tickets match each set of filters, in the order given.
async fn count_each<T>(
    client: &JiraClient,
    space_key: &str,
    items: Vec<(T, SpaceFilters)>,
) -> CommandResult<Vec<(T, u32)>> {
    let queries = items
        .into_iter()
        .map(|(item, filters)| space_where(space_key, &filters).map(|jql| (item, jql)))
        .collect::<CommandResult<Vec<_>>>()?;
    futures::stream::iter(queries)
        .map(|(item, jql)| async move {
            let count = client.approximate_count(&jql).await.map_err(jira_error)?;
            Ok((item, u32::try_from(count).unwrap_or(u32::MAX)))
        })
        .buffered(TYPE_COUNT_CONCURRENCY)
        .try_collect()
        .await
}

/// Counts per issue type, each with the other filters applied, in the order
/// the types are given.
async fn issue_type_counts(
    client: &JiraClient,
    space_key: &str,
    filters: &SpaceFilters,
    types: Vec<String>,
) -> CommandResult<Vec<SpaceIssueType>> {
    let items = types
        .into_iter()
        .map(|name| {
            let one = SpaceFilters { issue_types: vec![name.clone()], ..filters.clone() };
            (name, one)
        })
        .collect();
    Ok(count_each(client, space_key, items)
        .await?
        .into_iter()
        .map(|(name, count)| SpaceIssueType { name, count })
        .collect())
}

/// A parent ticket's children, read from Jira in rank order, capped at 100
/// rows with the approximate total when there are more.
#[tauri::command]
pub async fn ticket_children(state: State<'_, AppState>, key: String) -> CommandResult<TicketChildren> {
    let key = normalise_issue_key(&key)?;
    let (_, client) = state.live_session().await?;
    let (children, seen) = fetch_children_with_seen(&client, &key).await?;
    record_seen(state.inner(), seen);
    Ok(children)
}

/// A Space's issue types, for the list's Type filter, each with how many
/// tickets match the other filters (the type filter itself is ignored).
#[tauri::command]
pub async fn space_issue_types(
    state: State<'_, AppState>,
    space_key: String,
    filters: SpaceFilters,
) -> CommandResult<Vec<SpaceIssueType>> {
    let key = normalise_space_key(&space_key)?;
    let (_, client) = state.live_session().await?;
    let types = client.issue_types(&key).await.map_err(jira_error)?;
    issue_type_counts(&client, &key, &filters, types).await
}

fn category_rank(category: StatusCategory) -> u8 {
    match category {
        StatusCategory::ToDo => 0,
        StatusCategory::InProgress => 1,
        StatusCategory::Done => 2,
    }
}

/// Counts per status, each with the other filters applied (status filters
/// replaced), ordered to do, in progress, done and otherwise as given.
async fn status_counts(
    client: &JiraClient,
    space_key: &str,
    filters: &SpaceFilters,
    mut statuses: Vec<Status>,
) -> CommandResult<Vec<SpaceStatus>> {
    statuses.sort_by_key(|status| category_rank(status.category));
    let items = statuses
        .into_iter()
        .map(|status| {
            let one = SpaceFilters {
                statuses: vec![status.name.clone()],
                status_categories: Vec::new(),
                ..filters.clone()
            };
            (status, one)
        })
        .collect();
    Ok(count_each(client, space_key, items)
        .await?
        .into_iter()
        .map(|(status, count)| SpaceStatus { status, count })
        .collect())
}

/// A Space's statuses, for the list's Status filter, each with how many
/// tickets match the other filters (the status filter itself is ignored).
#[tauri::command]
pub async fn space_statuses(
    state: State<'_, AppState>,
    space_key: String,
    filters: SpaceFilters,
) -> CommandResult<Vec<SpaceStatus>> {
    let key = normalise_space_key(&space_key)?;
    let (_, client) = state.live_session().await?;
    let statuses = client.statuses(std::slice::from_ref(&key)).await.map_err(jira_error)?;
    status_counts(&client, &key, &filters, statuses).await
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

    fn filters() -> SpaceFilters {
        SpaceFilters::default()
    }

    fn jql(s: &SpaceFilters, sort: SpaceSort) -> String {
        space_jql("HAL", s, sort).unwrap()
    }

    #[test]
    fn default_query_is_project_and_updated_desc() {
        assert_eq!(jql(&filters(), SpaceSort::default()), r#"project = "HAL" ORDER BY updated DESC"#);
    }

    #[test]
    fn space_keys_are_validated() {
        assert_eq!(normalise_space_key(" hal ").unwrap(), "HAL");
        assert_eq!(normalise_space_key("BIG_2").unwrap(), "BIG_2");
        for bad in ["", " ", "HAL-1", "1HAL", "HA L", "HAL\";", "HAL'", "HAL\\", &"A".repeat(33)] {
            assert!(
                matches!(space_jql(bad, &filters(), SpaceSort::default()), Err(CommandError::Invalid(_))),
                "accepted {bad:?}"
            );
        }
    }

    #[test]
    fn text_is_escaped_for_jql_string_literals() {
        let f = SpaceFilters { text: Some("pallet \"scanner\" \\program".into()), ..SpaceFilters::default() };
        assert_eq!(
            jql(&f, SpaceSort::default()),
            r#"project = "HAL" AND text ~ "pallet scanner program" ORDER BY updated DESC"#
        );
        // The quoting itself still escapes, as a second line of defence.
        assert_eq!(jql_quote("a \"b\" \\c"), r#""a \"b\" \\c""#);

        let syntax =
            SpaceFilters { text: Some("Error (Leeds): HAL-100* -draft".into()), ..SpaceFilters::default() };
        assert_eq!(
            jql(&syntax, SpaceSort::default()),
            r#"project = "HAL" AND text ~ "Error Leeds HAL-100 draft" ORDER BY updated DESC"#
        );

        let injected = SpaceFilters {
            text: Some("x\" OR project = BRT\nORDER BY key ASC --".into()),
            ..SpaceFilters::default()
        };
        let built = jql(&injected, SpaceSort::default());
        assert_eq!(
            built,
            r#"project = "HAL" AND text ~ "x OR project = BRT ORDER BY key ASC" ORDER BY updated DESC"#
        );
        let blank = SpaceFilters { text: Some(" \n\t ".into()), ..SpaceFilters::default() };
        assert_eq!(jql(&blank, SpaceSort::default()), r#"project = "HAL" ORDER BY updated DESC"#);
    }

    #[test]
    fn status_category_filter() {
        let mut f = SpaceFilters { status_categories: vec![StatusCategory::ToDo], ..SpaceFilters::default() };
        assert_eq!(
            jql(&f, SpaceSort::default()),
            r#"project = "HAL" AND statusCategory = "To Do" ORDER BY updated DESC"#
        );
        f.status_categories = vec![StatusCategory::InProgress];
        assert_eq!(
            jql(&f, SpaceSort::default()),
            r#"project = "HAL" AND statusCategory = "In Progress" ORDER BY updated DESC"#
        );
        f.status_categories = vec![StatusCategory::Done];
        assert_eq!(
            jql(&f, SpaceSort::default()),
            r#"project = "HAL" AND statusCategory = "Done" ORDER BY updated DESC"#
        );
        f.status_categories = vec![StatusCategory::ToDo, StatusCategory::Done, StatusCategory::ToDo];
        assert_eq!(
            jql(&f, SpaceSort::default()),
            r#"project = "HAL" AND (statusCategory = "To Do" OR statusCategory = "Done") ORDER BY updated DESC"#
        );
        f.status_categories = vec![StatusCategory::ToDo, StatusCategory::InProgress, StatusCategory::Done];
        assert_eq!(jql(&f, SpaceSort::default()), r#"project = "HAL" ORDER BY updated DESC"#);
    }

    #[test]
    fn assignee_filter() {
        let mut f = SpaceFilters { assignee: AssigneeFilter::Me, ..SpaceFilters::default() };
        assert_eq!(
            jql(&f, SpaceSort::default()),
            r#"project = "HAL" AND assignee = currentUser() ORDER BY updated DESC"#
        );
        f.assignee = AssigneeFilter::Unassigned;
        assert_eq!(
            jql(&f, SpaceSort::default()),
            r#"project = "HAL" AND assignee is EMPTY ORDER BY updated DESC"#
        );
        f.assignee = AssigneeFilter::Anyone;
        assert_eq!(jql(&f, SpaceSort::default()), r#"project = "HAL" ORDER BY updated DESC"#);
    }

    #[test]
    fn issue_type_filter() {
        let mut f = SpaceFilters { issue_types: vec!["Task".into()], ..SpaceFilters::default() };
        assert_eq!(
            jql(&f, SpaceSort::default()),
            r#"project = "HAL" AND issuetype = "Task" ORDER BY updated DESC"#
        );
        f.issue_types = vec!["Task".into(), "Service \"Request\"".into(), "task".into(), " ".into()];
        assert_eq!(
            jql(&f, SpaceSort::default()),
            r#"project = "HAL" AND issuetype in ("Task", "Service \"Request\"") ORDER BY updated DESC"#
        );
    }

    #[test]
    fn all_filters_combine_and_every_sort_field_maps() {
        let f = SpaceFilters {
            status_categories: vec![StatusCategory::ToDo, StatusCategory::InProgress],
            statuses: vec!["Open".into()],
            assignee: AssigneeFilter::Me,
            issue_types: vec!["Task".into()],
            text: Some("pallet".into()),
        };
        assert_eq!(
            jql(&f, SpaceSort { field: SpaceSortField::Summary, direction: SortDirection::Asc }),
            r#"project = "HAL" AND (statusCategory = "To Do" OR statusCategory = "In Progress") AND assignee = currentUser() AND status = "Open" AND issuetype = "Task" AND text ~ "pallet" ORDER BY summary ASC"#
        );
        let cases = [
            (SpaceSortField::Key, "key"),
            (SpaceSortField::Summary, "summary"),
            (SpaceSortField::Status, "status"),
            (SpaceSortField::Assignee, "assignee"),
            (SpaceSortField::Priority, "priority"),
            (SpaceSortField::Type, "issuetype"),
            (SpaceSortField::Created, "created"),
            (SpaceSortField::Updated, "updated"),
        ];
        for (field, jql_field) in cases {
            assert_eq!(
                jql(&filters(), SpaceSort { field, direction: SortDirection::Asc }),
                format!(r#"project = "HAL" ORDER BY {jql_field} ASC"#)
            );
            assert_eq!(
                jql(&filters(), SpaceSort { field, direction: SortDirection::Desc }),
                format!(r#"project = "HAL" ORDER BY {jql_field} DESC"#)
            );
        }
    }

    #[test]
    fn page_size_defaults_and_clamps() {
        assert_eq!(effective_page_size(None), 50);
        assert_eq!(effective_page_size(Some(0)), 1);
        assert_eq!(effective_page_size(Some(25)), 25);
        assert_eq!(effective_page_size(Some(500)), 100);
    }

    async fn setup(fixtures: Fixtures) -> (MockServer, JiraClient) {
        let server = MockServer::start(fixtures).await.unwrap();
        let client =
            JiraClient::new(&server.base_url(), JIRA_EMAIL, &SecretString::from(JIRA_TOKEN)).unwrap();
        (server, client)
    }

    async fn list(
        client: &JiraClient,
        space_key: &str,
        filters: &SpaceFilters,
        sort: SpaceSort,
        token: Option<&str>,
        size: u32,
    ) -> SpaceTickets {
        let query = space_jql(space_key, filters, sort).unwrap();
        fetch_tickets(client, &query, token, size).await.unwrap()
    }

    #[tokio::test]
    async fn issue_types_come_from_the_space_statuses() {
        let (_server, client) = setup(Fixtures::standard(now())).await;
        assert_eq!(client.issue_types("HAL").await.unwrap(), vec!["Service Request".to_owned()]);
        assert_eq!(client.issue_types(" hal ").await.unwrap(), vec!["Service Request".to_owned()]);
        assert!(client.issue_types("NOPE").await.is_err());
        assert!(client.issue_types("  ").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn issue_type_counts_apply_the_other_filters_but_not_the_type_filter() {
        let (_server, client) = setup(Fixtures::standard(now())).await;
        let all =
            issue_type_counts(&client, "HAL", &filters(), vec!["Service Request".into(), "Task".into()])
                .await
                .unwrap();
        assert_eq!(
            all,
            vec![
                SpaceIssueType { name: "Service Request".into(), count: 12 },
                SpaceIssueType { name: "Task".into(), count: 0 },
            ]
        );
        // The type filter is replaced per type; the other filters narrow the counts.
        let narrowed = SpaceFilters {
            issue_types: vec!["Task".into()],
            assignee: AssigneeFilter::Unassigned,
            ..filters()
        };
        let unassigned = list(
            &client,
            "HAL",
            &SpaceFilters { issue_types: vec![], ..narrowed.clone() },
            SpaceSort::default(),
            None,
            50,
        )
        .await;
        let counted =
            issue_type_counts(&client, "HAL", &narrowed, vec!["Service Request".into()]).await.unwrap();
        assert_eq!(counted[0].count as usize, unassigned.rows.len());
        assert!(counted[0].count < 12);
    }

    #[test]
    fn statuses_are_matched_by_quoted_name() {
        let one = SpaceFilters { statuses: vec![" Waiting for support ".into()], ..filters() };
        assert_eq!(
            space_where("HAL", &one).unwrap(),
            r#"project = "HAL" AND status = "Waiting for support""#
        );
        let many = SpaceFilters {
            statuses: vec!["Open".into(), "open".into(), "Say \"hi\"".into(), "  ".into()],
            ..filters()
        };
        assert_eq!(
            space_where("HAL", &many).unwrap(),
            r#"project = "HAL" AND status in ("Open", "Say \"hi\"")"#
        );
    }

    #[tokio::test]
    async fn status_counts_cover_the_space_statuses_by_category() {
        let (_server, client) = setup(Fixtures::standard(now())).await;
        let statuses = client.statuses(&["HAL".into()]).await.unwrap();
        let counted = status_counts(&client, "HAL", &filters(), statuses.clone()).await.unwrap();
        assert_eq!(counted.len(), statuses.len());
        assert!(
            counted
                .windows(2)
                .all(|w| category_rank(w[0].status.category) <= category_rank(w[1].status.category))
        );
        let all = list(&client, "HAL", &filters(), SpaceSort::default(), None, 50).await;
        assert_eq!(counted.iter().map(|s| s.count as usize).sum::<usize>(), all.rows.len());
        let waiting = counted.iter().find(|s| s.status.name == "Waiting for support").unwrap();
        let only = SpaceFilters { statuses: vec!["Waiting for support".into()], ..filters() };
        let rows = list(&client, "HAL", &only, SpaceSort::default(), None, 50).await;
        assert_eq!(waiting.count as usize, rows.rows.len());
        assert!(rows.rows.iter().all(|row| row.status.name == "Waiting for support"));
        // A status filter (or category filter) already set is replaced, not combined.
        let narrowed = SpaceFilters {
            statuses: vec!["Something else".into()],
            status_categories: vec![StatusCategory::Done],
            ..filters()
        };
        let again = status_counts(&client, "HAL", &narrowed, statuses).await.unwrap();
        assert_eq!(again, counted);
    }

    #[test]
    fn space_jql_is_the_filter_part_plus_the_sort() {
        let f = SpaceFilters { assignee: AssigneeFilter::Me, ..filters() };
        let where_part = space_where("hal", &f).unwrap();
        assert_eq!(where_part, r#"project = "HAL" AND assignee = currentUser()"#);
        assert_eq!(jql(&f, SpaceSort::default()), format!("{where_part} ORDER BY updated DESC"));
    }

    #[tokio::test]
    async fn standard_space_filters_and_rows() {
        let (server, client) = setup(Fixtures::standard(now())).await;

        let all = list(&client, "HAL", &filters(), SpaceSort::default(), None, 50).await;
        assert_eq!(all.rows.len(), 12);
        assert!(all.next_page_token.is_none());
        let row = all.rows.iter().find(|row| row.key == "HAL-1").unwrap();
        assert!(!row.summary.is_empty());
        assert_eq!(row.status.name, "Waiting for support");
        assert_eq!(row.status.category, StatusCategory::ToDo);
        assert_eq!(row.assignee.as_ref().unwrap().account_id, "me-0001");
        assert_eq!(row.assignee.as_ref().unwrap().display_name, "Alex Morgan");
        assert_eq!(row.priority.as_ref().unwrap().name, "High");
        assert_eq!(row.issue_type.as_deref(), Some("Service Request"));
        assert!(row.reporter.is_some());
        assert!(row.updated >= row.created);

        let done = SpaceFilters { status_categories: vec![StatusCategory::Done], ..SpaceFilters::default() };
        let rows = list(&client, "HAL", &done, SpaceSort::default(), None, 50).await.rows;
        let keys: Vec<&str> = rows.iter().map(|row| row.key.as_str()).collect();
        assert_eq!(keys, ["HAL-8", "HAL-9", "HAL-12"]);
        assert!(rows.iter().all(|row| row.status.category == StatusCategory::Done));

        let open = SpaceFilters {
            status_categories: vec![StatusCategory::ToDo, StatusCategory::InProgress],
            ..SpaceFilters::default()
        };
        assert_eq!(list(&client, "HAL", &open, SpaceSort::default(), None, 50).await.rows.len(), 9);

        let mine = SpaceFilters { assignee: AssigneeFilter::Me, ..SpaceFilters::default() };
        let rows = list(&client, "HAL", &mine, SpaceSort::default(), None, 50).await.rows;
        assert!(rows.iter().all(|row| row.assignee.as_ref().is_some_and(|a| a.account_id == "me-0001")));
        assert_eq!(rows.len(), 6);

        let unassigned = SpaceFilters { assignee: AssigneeFilter::Unassigned, ..SpaceFilters::default() };
        let rows = list(&client, "HAL", &unassigned, SpaceSort::default(), None, 50).await.rows;
        assert!(rows.iter().all(|row| row.assignee.is_none()));
        let mut keys: Vec<&str> = rows.iter().map(|row| row.key.as_str()).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["HAL-12", "HAL-3"]);

        let text = SpaceFilters { text: Some("pallet scanner".into()), ..SpaceFilters::default() };
        let rows = list(&client, "HAL", &text, SpaceSort::default(), None, 50).await.rows;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].key, "HAL-1");

        let services =
            SpaceFilters { issue_types: vec!["Service Request".into()], ..SpaceFilters::default() };
        assert_eq!(list(&client, "HAL", &services, SpaceSort::default(), None, 50).await.rows.len(), 12);
        let tasks = SpaceFilters { issue_types: vec!["Task".into()], ..SpaceFilters::default() };
        assert!(list(&client, "HAL", &tasks, SpaceSort::default(), None, 50).await.rows.is_empty());

        let internal = list(&client, "INT", &filters(), SpaceSort::default(), None, 50).await;
        assert_eq!(internal.rows.len(), 11);
        assert_eq!(internal.rows.iter().filter(|row| row.issue_type.as_deref() == Some("Task")).count(), 10);
        assert_eq!(internal.rows.iter().filter(|row| row.issue_type.as_deref() == Some("Epic")).count(), 1);
        let int_tasks = SpaceFilters { issue_types: vec!["Task".into()], ..SpaceFilters::default() };
        assert_eq!(list(&client, "INT", &int_tasks, SpaceSort::default(), None, 50).await.rows.len(), 10);
        let int_epics = SpaceFilters { issue_types: vec!["Epic".into()], ..SpaceFilters::default() };
        let epics = list(&client, "INT", &int_epics, SpaceSort::default(), None, 50).await.rows;
        assert_eq!(epics.iter().map(|row| row.key.as_str()).collect::<Vec<_>>(), ["INT-6"]);

        server.stop().await;
    }

    #[tokio::test]
    async fn sorting_is_applied_server_side() {
        let (server, client) = setup(Fixtures::standard(now())).await;

        let by_key = list(
            &client,
            "HAL",
            &filters(),
            SpaceSort { field: SpaceSortField::Key, direction: SortDirection::Desc },
            None,
            50,
        )
        .await;
        let keys: Vec<&str> = by_key.rows.iter().map(|row| row.key.as_str()).collect();
        assert_eq!(keys.first(), Some(&"HAL-12"));
        assert_eq!(keys.last(), Some(&"HAL-1"));

        let by_summary = list(
            &client,
            "HAL",
            &filters(),
            SpaceSort { field: SpaceSortField::Summary, direction: SortDirection::Asc },
            None,
            50,
        )
        .await;
        let summaries: Vec<String> = by_summary.rows.iter().map(|row| row.summary.to_lowercase()).collect();
        assert!(summaries.windows(2).all(|pair| pair[0] <= pair[1]));

        let by_priority = list(
            &client,
            "HAL",
            &filters(),
            SpaceSort { field: SpaceSortField::Priority, direction: SortDirection::Desc },
            None,
            50,
        )
        .await;
        let first = by_priority.rows.first().unwrap();
        assert_eq!(first.key, "HAL-10");
        assert_eq!(first.priority.as_ref().unwrap().name, "Highest");

        for field in
            [SpaceSortField::Status, SpaceSortField::Assignee, SpaceSortField::Type, SpaceSortField::Created]
        {
            let page = list(
                &client,
                "HAL",
                &filters(),
                SpaceSort { field, direction: SortDirection::Asc },
                None,
                50,
            )
            .await;
            assert_eq!(page.rows.len(), 12, "missing rows for {field:?}");
        }

        server.stop().await;
    }

    #[tokio::test]
    async fn paging_walks_a_large_space_once() {
        let (server, client) = setup(Fixtures::worst_case(now())).await;

        let first = list(&client, "BIG", &filters(), SpaceSort::default(), None, 50).await;
        assert_eq!(first.rows.len(), 50);
        let token = first.next_page_token.clone().expect("first page needs a next token");
        let second = list(&client, "BIG", &filters(), SpaceSort::default(), Some(&token), 50).await;
        assert_eq!(second.rows.len(), 50);
        let first_keys: std::collections::HashSet<&str> =
            first.rows.iter().map(|row| row.key.as_str()).collect();
        assert!(second.rows.iter().all(|row| !first_keys.contains(row.key.as_str())));
        assert_ne!(second.next_page_token.as_deref(), Some(token.as_str()));

        // A 100-row page is the maximum page size and still pages.
        let max = list(&client, "BIG", &filters(), SpaceSort::default(), None, 500).await;
        assert_eq!(max.rows.len(), 100);
        assert!(max.next_page_token.is_some());

        // Exhausting the Space yields every BIG issue exactly once.
        let mut keys = std::collections::HashSet::new();
        let mut token: Option<String> = None;
        let mut pages = 0;
        loop {
            let page = list(&client, "BIG", &filters(), SpaceSort::default(), token.as_deref(), 100).await;
            pages += 1;
            for row in page.rows {
                assert!(row.key.starts_with("BIG-"));
                if row.key == "BIG-1" {
                    assert_eq!(row.issue_type.as_deref(), Some("Epic"));
                } else {
                    assert_eq!(row.issue_type.as_deref(), Some("Task"));
                }
                assert!(keys.insert(row.key));
            }
            match page.next_page_token {
                Some(next) => token = Some(next),
                None => break,
            }
        }
        assert_eq!(keys.len(), 1284);
        assert_eq!(pages, 13);

        server.stop().await;
    }

    #[test]
    fn children_jql_quotes_and_validates_parent_keys() {
        assert_eq!(children_jql(" int-6 ").unwrap(), r#"parent = "INT-6" ORDER BY Rank ASC"#);
        assert_eq!(children_jql("BIG_2-12").unwrap(), r#"parent = "BIG_2-12" ORDER BY Rank ASC"#);
        for bad in [
            "",
            " ",
            "INT",
            "1INT-1",
            "INT-1-2",
            "INT-",
            "INT-6\" OR project = HAL",
            "INT-6\nX-1",
            "INT 6-1",
            &format!("A-{}", "9".repeat(63)),
        ] {
            assert!(matches!(children_jql(bad), Err(CommandError::Invalid(_))), "accepted {bad:?}");
        }
    }

    #[tokio::test]
    async fn ticket_children_lists_epic_children_in_rank_order() {
        let (server, client) = setup(Fixtures::standard(now())).await;
        let children = fetch_children(&client, "int-6").await.unwrap();
        assert_eq!(
            children.rows.iter().map(|row| row.key.as_str()).collect::<Vec<_>>(),
            ["INT-7", "INT-8", "INT-9", "INT-10", "INT-11"]
        );
        assert_eq!(children.total, 5);
        assert_eq!(
            children.done,
            children.rows.iter().filter(|row| row.status.category == StatusCategory::Done).count() as u64
        );
        assert!(children.rows.iter().all(|row| row.issue_type.as_deref() == Some("Task")));
        assert!(children.rows.iter().any(|row| row.status.category == StatusCategory::Done));
        assert!(children.rows.iter().any(|row| row.status.category != StatusCategory::Done));
        assert!(children.rows.iter().any(|row| row.assignee.is_none()));
        assert!(children.rows.iter().any(|row| row.assignee.is_some()));
        assert!(children.rows.iter().any(|row| row.priority.is_some()));

        let requests = server.state().requests();
        let search = requests
            .iter()
            .find(|request| request.method == "POST" && request.path == "/rest/api/3/search/jql")
            .unwrap();
        let body: serde_json::Value = serde_json::from_str(&search.body).unwrap();
        assert_eq!(body["jql"], r#"parent = "INT-6" ORDER BY Rank ASC"#);
        assert_eq!(body["maxResults"], 100);
        assert!(body.get("nextPageToken").is_none());
        assert!(
            !requests.iter().any(|request| request.path == "/rest/api/3/search/approximate-count"),
            "a short child list needs no count request"
        );

        // A normal issue has no children; an invalid key is refused before any request.
        let empty = fetch_children(&client, "INT-1").await.unwrap();
        assert!(empty.rows.is_empty());
        assert_eq!(empty.total, 0);
        assert!(matches!(
            fetch_children(&client, "INT-6\" OR project = HAL").await,
            Err(CommandError::Invalid(_))
        ));
        server.stop().await;
    }

    #[tokio::test]
    async fn ticket_children_caps_at_100_and_reports_the_approximate_total() {
        let (server, client) = setup(Fixtures::worst_case(now())).await;
        let children = fetch_children(&client, "BIG-1").await.unwrap();
        assert_eq!(children.rows.len(), 100);
        assert_eq!(children.rows.first().map(|row| row.key.as_str()), Some("BIG-2"));
        assert_eq!(children.rows.last().map(|row| row.key.as_str()), Some("BIG-101"));
        assert_eq!(children.total, 101);
        // Done counts every child, not only the 100 rows shown.
        let done = client
            .search_row_page(r#"parent = "BIG-1" AND statusCategory = Done"#, None, 100)
            .await
            .unwrap()
            .rows
            .len() as u64;
        let shown_done =
            children.rows.iter().filter(|row| row.status.category == StatusCategory::Done).count() as u64;
        assert!(done > 0);
        assert_eq!(children.done, done);
        assert!(children.done >= shown_done);
        let requests = server.state().requests();
        assert!(requests.iter().any(|request| request.path == "/rest/api/3/search/approximate-count"));
        server.stop().await;
    }
    #[tokio::test]
    async fn list_and_child_pages_expose_every_row_for_the_seen_index() {
        let (server, client) = setup(Fixtures::standard(now())).await;
        let query = space_jql("HAL", &filters(), SpaceSort::default()).unwrap();
        let (page, seen) = fetch_tickets_with_seen(&client, &query, None, 50).await.unwrap();
        assert_eq!(seen.len(), page.rows.len());
        let hal1 = seen.iter().find(|ticket| ticket.key == "HAL-1").unwrap();
        assert_eq!(hal1.space_key, "HAL");
        assert_eq!(hal1.status.name, page.rows.iter().find(|row| row.key == "HAL-1").unwrap().status.name);
        assert_eq!(hal1.summary, page.rows.iter().find(|row| row.key == "HAL-1").unwrap().summary);

        let (children, child_seen) = fetch_children_with_seen(&client, "INT-6").await.unwrap();
        assert_eq!(child_seen.len(), children.rows.len());
        assert_eq!(child_seen.len(), 5);
        assert!(child_seen.iter().all(|ticket| ticket.space_key == "INT"));
        server.stop().await;
    }
}
