//! Deterministic fictional fixtures for the mock server. Every timestamp is
//! relative to the `now_millis` passed to `Fixtures::standard` or
//! `Fixtures::worst_case`.

mod standard;
mod worst;

use serde_json::Value;

use crate::JIRA_EMAIL;
use crate::adf;
use crate::model::{Issue, ME_ID, Project, User, Worklog};
use crate::state::Inner;
use crate::time::{date_time_to_millis, tempo_date};

/// Initial data for the mock server. Build with [`Fixtures::standard`] or
/// [`Fixtures::worst_case`].
#[derive(Debug, Clone)]
pub struct Fixtures {
    pub(crate) inner: Inner,
}

impl Fixtures {
    /// 46 issues across four client Spaces and Internal (including one Epic
    /// with five children), plus worklogs for the "me" user. Deterministic for
    /// a given `now_millis`.
    pub fn standard(now_millis: i64) -> Fixtures {
        Fixtures { inner: standard::build(now_millis) }
    }

    /// The standard set on a site without an `sd-approvers` field. Approvers
    /// is the multi-user picker `customfield_11300`; the site also has JSM's
    /// `sd-approvals` "Approvals" record and an "Approver groups" group
    /// picker. HAL-7 is Pending QA with one approver (Priya Nair) and a
    /// changelog entry adding her to Approvers.
    pub fn picker_approvers(now_millis: i64) -> Fixtures {
        let mut inner = standard::build(now_millis);
        inner.picker_approvers = true;
        if let Some(issue) = inner.issues.get_mut("HAL-7") {
            issue.custom_user_fields.remove(crate::state::APPROVERS_FIELD);
            issue
                .custom_user_fields
                .insert(crate::state::PICKER_APPROVERS_FIELD.into(), vec!["priya-0002".into()]);
        }
        let at = inner.now - 60_000;
        let display = inner.user("priya-0002").map(|user| user.display_name.clone());
        inner.push_changelog(
            "HAL-7",
            "john-0003",
            at,
            vec![crate::model::ChangeItem {
                field: "Approvers".into(),
                from: None,
                from_string: None,
                to: Some("priya-0002".into()),
                to_string: display,
            }],
        );
        if let Some(issue) = inner.issues.get_mut("HAL-7") {
            issue.updated = issue.updated.max(at);
        }
        Fixtures { inner }
    }

    /// The standard set plus extreme content: a very long Space name, a very
    /// long customer name, a 214-comment issue, a 40-line stack trace, a
    /// 200-character URL, 60-character labels, a 1,284-issue Space and a
    /// day with 11h 05m of overlapping worklogs.
    pub fn worst_case(now_millis: i64) -> Fixtures {
        Fixtures { inner: worst::build(now_millis) }
    }

    /// Consumes the fixtures and prepares them for serving at `base_url`.
    pub(crate) fn into_inner(mut self, base_url: &str) -> Inner {
        self.inner.base_url = base_url.to_string();
        self.inner
    }
}

pub(crate) const AGENTS: [&str; 5] = [ME_ID, "priya-0002", "john-0003", "sam-0004", "aisha-0005"];

/// A declarative issue used by the fixture tables.
pub(crate) struct IssueSeed<'a> {
    pub key: &'a str,
    pub summary: &'a str,
    pub status: &'a str,
    pub priority: Option<&'a str>,
    pub assignee: Option<&'a str>,
    pub reporter: &'a str,
    pub labels: &'a [&'a str],
    pub request_type: Option<&'a str>,
    /// Issue type name or id; defaults to the project's normal type.
    pub issue_type: Option<&'a str>,
    /// Parent issue key, for children.
    pub parent: Option<&'a str>,
    pub created_mins_ago: i64,
    pub description: Option<Value>,
    pub thread: usize,
    pub latest_customer: bool,
    pub opening: &'a str,
}

fn add_user_with_active(
    inner: &mut Inner,
    id: &str,
    account_type: &str,
    display_name: &str,
    email: Option<&str>,
    active: bool,
) {
    inner.users.insert(
        id.to_string(),
        User {
            account_id: id.to_string(),
            account_type: account_type.to_string(),
            display_name: display_name.to_string(),
            email: email.map(ToString::to_string),
            active,
        },
    );
}

fn add_user(inner: &mut Inner, id: &str, account_type: &str, display_name: &str, email: Option<&str>) {
    add_user_with_active(inner, id, account_type, display_name, email, true);
}

pub(crate) fn add_standard_users(inner: &mut Inner) {
    add_user(inner, ME_ID, "atlassian", "Alex Morgan", Some(JIRA_EMAIL));
    add_user(inner, "priya-0002", "atlassian", "Priya Nair", Some("priya.nair@quay-agency.example"));
    add_user(inner, "john-0003", "atlassian", "John Ahern", Some("john.ahern@quay-agency.example"));
    add_user(inner, "sam-0004", "atlassian", "Sam O'Neill", Some("sam.oneill@quay-agency.example"));
    add_user(inner, "aisha-0005", "atlassian", "Aisha Khan", Some("aisha.khan@quay-agency.example"));
    add_user(inner, "app-0001", "app", "Automation for Jira", None);
    add_user(inner, "cust-0001", "customer", "Mark Ellis", Some("mark.ellis@halden.example"));
    add_user(inner, "cust-0002", "customer", "Dana Whitlock", Some("dana.whitlock@halden.example"));
    add_user(inner, "cust-0003", "customer", "Tom Reyes", Some("tom.reyes@brightwell.example"));
    add_user(inner, "cust-0004", "customer", "Lena Okafor", Some("lena.okafor@okapi.example"));
    add_user(inner, "cust-0005", "customer", "Sophie Marlow", Some("sophie.marlow@marlowfinch.example"));
    // A deactivated agent, to check people search hides them.
    add_user_with_active(inner, "former-0006", "atlassian", "Former Colleague", None, false);
}

pub(crate) fn add_worst_users(inner: &mut Inner) {
    add_user(
        inner,
        "cust-0006",
        "customer",
        "Maximiliana Featherstonehaugh-Worthington",
        Some("maximiliana.worthington@brightwell.example"),
    );
}

pub(crate) fn add_standard_projects(inner: &mut Inner) {
    let projects = [
        ("10001", "HAL", "Halden Logistics", "service_desk", Some("1")),
        ("10002", "BRT", "Brightwell Foods", "service_desk", Some("2")),
        ("10003", "OKA", "Okapi Studio", "service_desk", Some("3")),
        ("10004", "MFC", "Marlow & Finch", "service_desk", Some("4")),
        ("10005", "INT", "Internal", "software", None),
    ];
    for (id, key, name, project_type_key, service_desk_id) in projects {
        inner.projects.push(Project {
            id: id.to_string(),
            key: key.to_string(),
            name: name.to_string(),
            project_type_key: project_type_key.to_string(),
            service_desk_id: service_desk_id.map(ToString::to_string),
        });
    }
}

const CUSTOMER_FOLLOWUPS: [&str; 8] = [
    "Any update on this one?",
    "We are still seeing the same problem this morning.",
    "I have attached a screenshot from the depot tablet.",
    "Thanks, I will try that and let you know how it goes.",
    "This is blocking our morning dispatch, is there any news?",
    "The workaround is fine for now, thank you.",
    "It happened again just after lunch.",
    "Could someone take a look today if possible?",
];

const TEAM_REPLIES: [&str; 8] = [
    "Thanks for reporting this, we are looking into it now.",
    "Could you confirm which browser and device you are using?",
    "I have reproduced the issue and raised it with the platform team.",
    "We have applied a fix to the service and it should recover within the hour.",
    "I have cleared the stuck job from the queue, please try again.",
    "This is now with our vendor and we will update you as soon as we hear back.",
    "I have reset the export settings for your account, let me know if the footer looks right now.",
    "Happy to help, I will leave this open for another day in case it returns.",
];

const INTERNAL_NOTES: [&str; 8] = [
    "Internal: checked the logs, nothing obvious yet.",
    "Flagging this for Priya, she owns the sync service.",
    "Vendor ticket raised, waiting on their response.",
    "Customer is on the enterprise plan, keep an eye on the clock.",
    "Looks like a duplicate of last month's export issue, linking internally.",
    "No reply from the vendor yet, will chase tomorrow morning.",
    "Deployment window is Thursday evening, plan the fix for then.",
    "Escalated to the platform rota for review.",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Role {
    Customer,
    Team,
    Internal,
}

fn thread_roles(count: usize, latest_customer: bool) -> Vec<Role> {
    if count == 0 {
        return Vec::new();
    }
    let mut roles = vec![Role::Customer];
    for i in 1..count {
        if i == count - 1 {
            roles.push(if latest_customer { Role::Customer } else { Role::Team });
        } else if i % 3 == 0 {
            roles.push(Role::Internal);
        } else if i % 2 == 1 {
            roles.push(Role::Team);
        } else {
            roles.push(Role::Customer);
        }
    }
    roles
}

fn populate_comments(inner: &mut Inner, key: &str, seed: &IssueSeed<'_>, created: i64) {
    let roles = thread_roles(seed.thread, seed.latest_customer);
    if roles.is_empty() {
        return;
    }
    let now = inner.now;
    let seed_index = inner.issue(key).map_or(0, |issue| issue.numeric_id as usize);
    let project_key = inner.issue(key).map(|issue| issue.project_key.clone()).unwrap_or_default();
    let is_service_desk = inner.project(&project_key).is_some_and(Project::is_service_desk);
    let assignee = inner.issue(key).and_then(|issue| issue.assignee_id.clone());
    let count = roles.len();
    for (i, role) in roles.iter().enumerate() {
        let at = created + (now - created) * (i as i64 + 1) / (count as i64 + 1);
        let (author, text, public) = if i == 0 {
            (seed.reporter.to_string(), seed.opening.to_string(), true)
        } else {
            let idx = seed_index + i;
            match role {
                Role::Customer if is_service_desk => (
                    seed.reporter.to_string(),
                    CUSTOMER_FOLLOWUPS[idx % CUSTOMER_FOLLOWUPS.len()].to_string(),
                    true,
                ),
                Role::Customer | Role::Team => {
                    let author = assignee.clone().unwrap_or_else(|| ME_ID.to_string());
                    (author, TEAM_REPLIES[idx % TEAM_REPLIES.len()].to_string(), true)
                }
                Role::Internal => {
                    let author = assignee.clone().unwrap_or_else(|| AGENTS[idx % AGENTS.len()].to_string());
                    (author, INTERNAL_NOTES[idx % INTERNAL_NOTES.len()].to_string(), false)
                }
            }
        };
        let body = adf::doc_from_text(&text);
        let _ = inner.add_comment_at(key, &author, body, text, public, at);
    }
}

fn populate_changelog(inner: &mut Inner, key: &str, created: i64, seed_index: usize) {
    let Some(issue) = inner.issue(key).cloned() else {
        return;
    };
    let now = inner.now;
    let span = (now - created).max(0);
    let author = |offset: usize| AGENTS[(seed_index + offset) % AGENTS.len()].to_string();
    let mut entries: Vec<(i64, String, crate::model::ChangeItem)> = Vec::new();

    if issue.status_id != "1"
        && let Some(status) = inner.status_def(&issue.status_id).cloned()
    {
        entries.push((
            created + span * 20 / 100,
            author(1),
            crate::model::ChangeItem {
                field: "status".into(),
                from: Some("1".into()),
                from_string: Some("Waiting for support".into()),
                to: Some(status.id.clone()),
                to_string: Some(status.name.clone()),
            },
        ));
    }

    if let Some(assignee_id) = &issue.assignee_id {
        if seed_index.is_multiple_of(2) {
            let display_name = inner.user(assignee_id).map(|user| user.display_name.clone());
            entries.push((
                created + span * 35 / 100,
                author(2),
                crate::model::ChangeItem {
                    field: "assignee".into(),
                    from: None,
                    from_string: None,
                    to: Some(assignee_id.clone()),
                    to_string: display_name,
                },
            ));
        }
    } else if seed_index.is_multiple_of(3) {
        let display_name = inner.user(ME_ID).map(|user| user.display_name.clone());
        entries.push((
            created + span * 35 / 100,
            author(2),
            crate::model::ChangeItem {
                field: "assignee".into(),
                from: Some(ME_ID.into()),
                from_string: display_name,
                to: None,
                to_string: None,
            },
        ));
    }

    if let Some(priority_id) = &issue.priority_id
        && priority_id != "3"
        && seed_index.is_multiple_of(3)
    {
        let priority_name = inner.priority_def(priority_id).map(|priority| priority.name.clone());
        entries.push((
            created + span * 50 / 100,
            author(3),
            crate::model::ChangeItem {
                field: "priority".into(),
                from: Some("3".into()),
                from_string: Some("Medium".into()),
                to: Some(priority_id.clone()),
                to_string: priority_name,
            },
        ));
    }

    entries.sort_by_key(|(at, _, _)| *at);
    for (at, entry_author, item) in entries {
        inner.push_changelog(key, &entry_author, at, vec![item]);
    }
}

fn finalize_updated(inner: &mut Inner, key: &str) {
    let Some(created) = inner.issues.get(key).map(|issue| issue.created) else {
        return;
    };
    let mut latest = created;
    if let Some(max) = inner.comments.get(key).and_then(|comments| comments.iter().map(|c| c.created).max()) {
        latest = latest.max(max);
    }
    if let Some(max) = inner.changelogs.get(key).and_then(|entries| entries.iter().map(|e| e.created).max()) {
        latest = latest.max(max);
    }
    if let Some(issue) = inner.issues.get_mut(key) {
        issue.updated = latest;
    }
}

pub(crate) fn set_issue_details(
    inner: &mut Inner,
    key: &str,
    component_names: &[&str],
    version_names: &[&str],
    due_date: Option<&str>,
    organization_names: &[&str],
    participant_ids: &[&str],
) {
    let key = key.to_ascii_uppercase();
    let users: Vec<String> = inner.users.keys().cloned().collect();
    let Some(issue) = inner.issues.get_mut(&key) else {
        return;
    };
    let components = crate::state::project_components(&issue.project_key);
    issue.components = component_names
        .iter()
        .filter_map(|name| {
            components
                .iter()
                .find(|(id, component)| id == name || component.eq_ignore_ascii_case(name))
                .cloned()
        })
        .collect();
    let versions = crate::state::project_versions(&issue.project_key);
    issue.fix_versions = version_names
        .iter()
        .filter_map(|name| {
            versions.iter().find(|(id, version)| id == name || version.eq_ignore_ascii_case(name)).cloned()
        })
        .collect();
    issue.due_date = due_date.map(ToString::to_string);
    issue.organizations = organization_names
        .iter()
        .enumerate()
        .map(|(index, name)| (format!("org-{}", index + 1), (*name).to_string()))
        .collect();
    issue.participant_ids = participant_ids
        .iter()
        .filter(|id| users.iter().any(|known| known == *id))
        .map(|id| (*id).to_string())
        .collect();
}

/// Clears an issue's request type, as on older Service Management issues
/// created before request types or from the agent view (JSDCLOUD-15609).
pub(crate) fn clear_request_type(inner: &mut Inner, key: &str) {
    if let Some(issue) = inner.issues.get_mut(&key.to_ascii_uppercase()) {
        issue.request_type_id = None;
    }
}

/// Inserts an issue with its generated comment thread and changelog.
pub(crate) fn add_seed(inner: &mut Inner, seed: &IssueSeed<'_>) -> String {
    let key = seed.key.to_ascii_uppercase();
    let prefix = key.split_once('-').map_or(key.as_str(), |(prefix, _)| prefix);
    let project = inner.project(prefix).cloned();
    let project_key = project.as_ref().map_or_else(|| prefix.to_string(), |p| p.key.clone());
    let is_service_desk = project.as_ref().is_some_and(Project::is_service_desk);
    let status_id =
        inner.status_by_name(seed.status).map(|status| status.id.clone()).unwrap_or_else(|| "1".into());
    let priority_id = seed.priority.and_then(|name| {
        inner
            .priorities
            .iter()
            .find(|priority| priority.name.eq_ignore_ascii_case(name))
            .map(|priority| priority.id.clone())
    });
    let request_type_id = if is_service_desk {
        seed.request_type
            .and_then(|name| {
                inner
                    .request_types
                    .iter()
                    .find(|request_type| request_type.name.eq_ignore_ascii_case(name))
                    .map(|request_type| request_type.id.clone())
            })
            .or_else(|| Some("2".into()))
    } else {
        None
    };
    let default_type = if is_service_desk { "10001" } else { "10002" };
    let issue_type_id = match seed.issue_type {
        Some(name) => inner
            .issue_types
            .iter()
            .find(|issue_type| issue_type.name.eq_ignore_ascii_case(name) || issue_type.id == name)
            .map_or_else(|| default_type.to_string(), |issue_type| issue_type.id.clone()),
        None => default_type.to_string(),
    };
    let parent_key = seed.parent.map(str::to_ascii_uppercase);
    let numeric_id = inner.next_issue_id;
    inner.next_issue_id += 1;
    let created = inner.now - seed.created_mins_ago * 60_000;
    let resolution = inner
        .status_def(&status_id)
        .filter(|status| status.category == "done")
        .map(|_| ("1".to_string(), "Done".to_string()));
    let issue = Issue {
        numeric_id,
        id: numeric_id.to_string(),
        key: key.clone(),
        project_key,
        summary: seed.summary.to_string(),
        status_id,
        priority_id,
        assignee_id: seed.assignee.map(ToString::to_string),
        reporter_id: seed.reporter.to_string(),
        labels: seed.labels.iter().map(|label| (*label).to_string()).collect(),
        resolution,
        components: Vec::new(),
        fix_versions: Vec::new(),
        due_date: None,
        organizations: Vec::new(),
        participant_ids: Vec::new(),
        created,
        updated: created,
        description: seed.description.clone(),
        request_type_id,
        issue_type_id,
        parent_key,
        custom_user_fields: std::collections::BTreeMap::new(),
        custom_fields: std::collections::BTreeMap::new(),
    };
    inner.issue_ids.insert(numeric_id, key.clone());
    inner.issues.insert(key.clone(), issue);

    populate_comments(inner, &key, seed, created);
    populate_changelog(inner, &key, created, numeric_id as usize);
    finalize_updated(inner, &key);
    key
}

/// Replaces an issue's description (used to attach richer ADF after seeding).
pub(crate) fn set_description(inner: &mut Inner, key: &str, description: Value) {
    if let Some(issue) = inner.issues.get_mut(&key.to_ascii_uppercase()) {
        issue.description = Some(description);
    }
}

/// Recomputes an issue's `updated` from its newest activity.
pub(crate) fn touch_finalize(inner: &mut Inner, key: &str) {
    finalize_updated(inner, &key.to_ascii_uppercase());
}

/// Adds a worklog for `date` (`YYYY-MM-DD`) and `start_time` (`HH:MM:SS`).
pub(crate) fn add_worklog(
    inner: &mut Inner,
    issue_key: &str,
    author: &str,
    date: &str,
    start_time: &str,
    seconds: u64,
    description: &str,
) {
    let Some(issue_id) = inner.issue(issue_key).map(|issue| issue.numeric_id) else {
        return;
    };
    let start_millis = date_time_to_millis(date, start_time).unwrap_or(inner.now);
    let id = inner.next_worklog_id;
    inner.next_worklog_id += 1;
    inner.worklogs.insert(
        id,
        Worklog {
            id,
            issue_id,
            author_account_id: author.to_string(),
            start_date: date.to_string(),
            start_time: start_time.to_string(),
            time_spent_seconds: seconds,
            description: description.to_string(),
            created_at: start_millis,
            updated_at: start_millis,
        },
    );
}

/// `YYYY-MM-DD` for `days_ago` days before the mock's clock.
pub(crate) fn days_ago_date(inner: &Inner, days_ago: i64) -> String {
    tempo_date(inner.now - days_ago * 86_400_000)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_797_525_667_118;

    #[test]
    fn fixtures_are_deterministic() {
        let first = Fixtures::standard(NOW);
        let second = Fixtures::standard(NOW);
        assert_eq!(format!("{:?}", first.inner), format!("{:?}", second.inner));
        let worst_a = Fixtures::worst_case(NOW);
        let worst_b = Fixtures::worst_case(NOW);
        assert_eq!(format!("{:?}", worst_a.inner), format!("{:?}", worst_b.inner));
    }

    #[test]
    fn fixtures_contain_no_em_dash_or_arrow() {
        for fixtures in [Fixtures::standard(NOW), Fixtures::worst_case(NOW)] {
            let dump = format!("{:?}", fixtures.inner);
            assert!(!dump.contains('\u{2014}'), "em dash found in fixture strings");
            assert!(!dump.contains('\u{2192}'), "arrow found in fixture strings");
        }
    }

    #[test]
    fn worst_case_extremes_have_expected_sizes() {
        let fixtures = Fixtures::worst_case(NOW);
        let inner = &fixtures.inner;

        let hal13 = inner.issues.get("HAL-13").unwrap();
        assert_eq!(hal13.summary.len(), 90);
        assert!(!hal13.summary.contains(' '));
        assert_eq!(hal13.labels.len(), 2);
        assert!(hal13.labels.iter().all(|label| label.len() == 60));

        let brt11 = inner.issues.get("BRT-11").unwrap();
        assert_eq!(brt11.summary.chars().count(), 250);
        assert_eq!(brt11.labels.len(), 2);
        assert!(brt11.labels.iter().all(|label| label.len() == 60));
        assert_eq!(brt11.reporter_id, "cust-0006");
        assert_eq!(
            inner.user("cust-0006").unwrap().display_name,
            "Maximiliana Featherstonehaugh-Worthington"
        );
        assert_eq!(
            inner.status_def(&brt11.status_id).unwrap().name,
            "Waiting for third-party vendor response"
        );
        assert_eq!(
            inner.project("BRT").unwrap().name,
            "Brightwell Foods International Holdings (EMEA) Limited"
        );

        // 40-line stack trace and a 200-character URL in BRT-11 comments.
        let comments = inner.comments.get("BRT-11").unwrap();
        let code = comments
            .iter()
            .find_map(|comment| {
                comment.body["content"].as_array()?.iter().find_map(|node| {
                    if node["type"] == "codeBlock" {
                        Some(node["content"][0]["text"].as_str().unwrap_or("").to_string())
                    } else {
                        None
                    }
                })
            })
            .unwrap();
        assert_eq!(code.lines().count(), 40);
        let urls: Vec<String> = comments
            .iter()
            .flat_map(|comment| {
                let mut urls = Vec::new();
                fn collect(node: &Value, urls: &mut Vec<String>) {
                    if node["type"] == "text"
                        && let Some(text) = node["text"].as_str()
                        && text.starts_with("https://")
                    {
                        urls.push(text.to_string());
                    }
                    if let Some(marks) = node["marks"].as_array() {
                        for mark in marks {
                            if let Some(href) = mark.pointer("/attrs/href").and_then(Value::as_str)
                                && href.starts_with("https://")
                            {
                                urls.push(href.to_string());
                            }
                        }
                    }
                    if let Some(children) = node["content"].as_array() {
                        for child in children {
                            collect(child, urls);
                        }
                    }
                }
                collect(&comment.body, &mut urls);
                urls
            })
            .collect();
        assert!(urls.iter().any(|url| url.len() == 200));

        // 214 comments on OKA-9.
        assert_eq!(inner.comments.get("OKA-9").map_or(0, Vec::len), 214);

        // 1,284 generated issues in BIG.
        assert_eq!(inner.projects.iter().find(|project| project.key == "BIG").unwrap().name, "Big Batch");
        assert_eq!(inner.issues.values().filter(|issue| issue.project_key == "BIG").count(), 1284);

        // A day totalling 11h 05m with overlapping entries and a 4-minute entry.
        let heavy_day = days_ago_date(inner, 10);
        let entries: Vec<&Worklog> = inner
            .worklogs
            .values()
            .filter(|worklog| worklog.author_account_id == ME_ID && worklog.start_date == heavy_day)
            .collect();
        let total: u64 = entries.iter().map(|worklog| worklog.time_spent_seconds).sum();
        assert_eq!(total, 11 * 3600 + 5 * 60);
        assert_eq!(entries.len(), 6);
        assert!(entries.iter().any(|worklog| worklog.time_spent_seconds == 240));
        let mut spans: Vec<(u32, u32)> = entries
            .iter()
            .map(|worklog| {
                let hours: u32 = worklog.start_time[0..2].parse().unwrap();
                let minutes: u32 = worklog.start_time[3..5].parse().unwrap();
                let start = hours * 3600 + minutes * 60;
                (start, start + worklog.time_spent_seconds as u32)
            })
            .collect();
        spans.sort_unstable();
        assert!(spans.windows(2).any(|pair| pair[1].0 < pair[0].1), "expected overlapping entries");
    }

    #[test]
    fn standard_has_me_user_agents_customers_and_app() {
        let inner = Fixtures::standard(NOW).inner;
        let me = inner.user(ME_ID).unwrap();
        assert_eq!(me.display_name, "Alex Morgan");
        assert_eq!(me.account_type, "atlassian");
        assert_eq!(me.email.as_deref(), Some(JIRA_EMAIL));
        assert_eq!(inner.user("app-0001").unwrap().account_type, "app");
        assert!(inner.user("app-0001").unwrap().email.is_none());
        for customer in ["cust-0001", "cust-0002", "cust-0003", "cust-0004", "cust-0005"] {
            assert_eq!(inner.user(customer).unwrap().account_type, "customer");
        }
        assert_eq!(inner.issues.len(), 46);
        assert_eq!(inner.projects.len(), 5);
    }
}
