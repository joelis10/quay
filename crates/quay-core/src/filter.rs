//! Dashboard panel filters.
//!
//! A filter has two stages. The *source* (Spaces, a saved filter or JQL)
//! runs in Jira and decides which issues get synced. The *conditions* and
//! *title rules* then run locally on cached data, which lets them use
//! things JQL can't express, such as who wrote the last public reply.
//!
//! When matching all conditions, the ones JQL can express are also folded
//! into the source query (`narrowing_jql`) so less data is fetched. Local
//! evaluation still checks them, so the result is the same either way.

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::model::{AccountKind, Issue, Millis, StatusCategory, UserRef};

const DAY_MS: i64 = 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PanelFilter {
    pub source: Source,
    pub match_mode: MatchMode,
    pub conditions: Vec<Condition>,
    pub title_rules: Vec<TitleRule>,
    pub sort: SortOrder,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind", content = "value")]
pub enum Source {
    Spaces(Vec<String>),
    SavedFilter(String),
    Jql(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum MatchMode {
    All,
    Any,
}

/// Who wrote something, from the user's point of view.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum Party {
    Client,
    /// Anyone on our side, including me.
    Team,
    Me,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AssigneeIs {
    Me,
    Unassigned,
    Anyone,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Condition {
    LastPublicReply {
        negate: bool,
        from: Party,
    },
    /// No public reply for at least `days`. Issues with no public reply at
    /// all count from creation.
    QuietFor {
        days: u32,
    },
    UpdatedWithin {
        days: u32,
    },
    Space {
        negate: bool,
        keys: Vec<String>,
    },
    Assignee {
        is: AssigneeIs,
    },
    StatusCategory {
        negate: bool,
        category: StatusCategory,
    },
    Priority {
        names: Vec<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TitleAction {
    OnlyShow,
    Exclude,
    Prioritise,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TitleMatch {
    Contains,
    StartsWith,
    Regex,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TitleRule {
    pub action: TitleAction,
    pub matcher: TitleMatch,
    pub pattern: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SortOrder {
    /// Most recently updated first.
    Updated,
    /// Least recently updated first.
    OldestFirst,
    /// Newest client reply first; issues without one go last.
    LatestClientReply,
    /// Highest priority first, then most recently updated.
    Priority,
}

/// Facts about an issue that aren't on the issue itself.
#[derive(Debug, Clone, Copy)]
pub struct Context<'a> {
    pub last_public_reply: Option<(&'a UserRef, Millis)>,
}

/// Decides whether a user is a client. Portal customers always are; agents
/// can be marked as clients by email domain.
#[derive(Debug, Clone, Default)]
pub struct ClientMatcher {
    domains: Vec<String>,
}

impl ClientMatcher {
    #[must_use]
    pub fn new(domains: impl IntoIterator<Item = impl AsRef<str>>) -> Self {
        let domains = domains
            .into_iter()
            .map(|d| d.as_ref().trim().trim_start_matches('@').to_ascii_lowercase())
            .filter(|d| !d.is_empty())
            .collect();
        Self { domains }
    }

    #[must_use]
    pub fn party(&self, user: &UserRef, me: &str) -> Party {
        if user.account_id == me {
            return Party::Me;
        }
        if user.kind == AccountKind::Customer {
            return Party::Client;
        }
        if let Some(email) = &user.email {
            let email = email.to_ascii_lowercase();
            if let Some((_, domain)) = email.rsplit_once('@')
                && self.domains.iter().any(|d| domain == d || domain.ends_with(&format!(".{d}")))
            {
                return Party::Client;
            }
        }
        Party::Team
    }
}

/// One issue that passed the filter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hit {
    /// Index into the input slice.
    pub index: usize,
    /// Matched a Prioritise title rule: sorted first, title shown in red.
    pub prioritised: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum FilterError {
    #[error("title rule {index}: {message}")]
    BadPattern { index: usize, message: String },
}

/// A filter with its regexes compiled, ready to run on many issues.
#[derive(Debug)]
pub struct Compiled {
    filter: PanelFilter,
    rules: Vec<CompiledRule>,
}

#[derive(Debug)]
struct CompiledRule {
    action: TitleAction,
    test: RuleTest,
}

#[derive(Debug)]
enum RuleTest {
    Contains(String),
    StartsWith(String),
    Regex(regex::Regex),
}

impl RuleTest {
    fn matches(&self, title: &str) -> bool {
        match self {
            Self::Contains(p) => title.to_lowercase().contains(p),
            Self::StartsWith(p) => title.trim_start().to_lowercase().starts_with(p),
            Self::Regex(r) => r.is_match(title),
        }
    }
}

impl PanelFilter {
    /// Compiles title rules. Empty patterns are skipped. Regexes are
    /// case-insensitive and size-limited so a hostile pattern can't blow up.
    pub fn compile(&self) -> Result<Compiled, FilterError> {
        let mut rules = Vec::new();
        for (index, r) in self.title_rules.iter().enumerate() {
            let p = r.pattern.trim();
            if p.is_empty() {
                continue;
            }
            let test = match r.matcher {
                TitleMatch::Contains => RuleTest::Contains(p.to_lowercase()),
                TitleMatch::StartsWith => RuleTest::StartsWith(p.to_lowercase()),
                TitleMatch::Regex => RuleTest::Regex(
                    regex::RegexBuilder::new(p)
                        .case_insensitive(true)
                        .size_limit(1 << 20)
                        .dfa_size_limit(1 << 20)
                        .build()
                        .map_err(|e| FilterError::BadPattern { index, message: e.to_string() })?,
                ),
            };
            rules.push(CompiledRule { action: r.action, test });
        }
        Ok(Compiled { filter: self.clone(), rules })
    }

    /// The JQL sent to Jira: the source, plus conditions JQL can express
    /// when every condition must match.
    #[must_use]
    pub fn narrowing_jql(&self) -> String {
        let base = match &self.source {
            Source::Spaces(keys) if keys.is_empty() => String::new(),
            Source::Spaces(keys) => {
                format!("project in ({})", keys.iter().map(|k| jql_quote(k)).collect::<Vec<_>>().join(", "))
            }
            Source::SavedFilter(id) => format!("filter = {}", jql_quote(id)),
            Source::Jql(q) => strip_order_by(q).trim().to_owned(),
        };
        let mut parts = Vec::new();
        if !base.is_empty() {
            parts.push(format!("({base})"));
        }
        if self.match_mode == MatchMode::All {
            for c in &self.conditions {
                if let Some(j) = condition_jql(c) {
                    parts.push(j);
                }
            }
        }
        parts.join(" AND ")
    }
}

impl Compiled {
    /// Filters and sorts. `issues` and `contexts` must be the same length.
    #[must_use]
    pub fn run(
        &self,
        issues: &[Issue],
        contexts: &[Context<'_>],
        me: &str,
        clients: &ClientMatcher,
        now: Millis,
    ) -> Vec<Hit> {
        let only: Vec<&CompiledRule> =
            self.rules.iter().filter(|r| r.action == TitleAction::OnlyShow).collect();
        let mut hits: Vec<Hit> = issues
            .iter()
            .zip(contexts)
            .enumerate()
            .filter_map(|(index, (issue, ctx))| {
                if !self.conditions_pass(issue, ctx, me, clients, now) {
                    return None;
                }
                let title = issue.summary.as_str();
                if !only.is_empty() && !only.iter().any(|r| r.test.matches(title)) {
                    return None;
                }
                if self.rules.iter().any(|r| r.action == TitleAction::Exclude && r.test.matches(title)) {
                    return None;
                }
                let prioritised =
                    self.rules.iter().any(|r| r.action == TitleAction::Prioritise && r.test.matches(title));
                Some(Hit { index, prioritised })
            })
            .collect();

        let client_reply_at = |i: usize| -> Option<Millis> {
            contexts
                .get(i)
                .and_then(|c| c.last_public_reply)
                .filter(|(u, _)| clients.party(u, me) == Party::Client)
                .map(|(_, at)| at)
        };
        // Stable sort, so ties keep Jira's order.
        hits.sort_by(|a, b| {
            let (ia, ib) = (&issues[a.index], &issues[b.index]);
            b.prioritised.cmp(&a.prioritised).then_with(|| match self.filter.sort {
                SortOrder::Updated => ib.updated.cmp(&ia.updated),
                SortOrder::OldestFirst => ia.updated.cmp(&ib.updated),
                SortOrder::LatestClientReply => {
                    client_reply_at(b.index).cmp(&client_reply_at(a.index)).then(ib.updated.cmp(&ia.updated))
                }
                SortOrder::Priority => {
                    priority_rank(ia).cmp(&priority_rank(ib)).then(ib.updated.cmp(&ia.updated))
                }
            })
        });
        hits
    }

    fn conditions_pass(
        &self,
        issue: &Issue,
        ctx: &Context<'_>,
        me: &str,
        clients: &ClientMatcher,
        now: Millis,
    ) -> bool {
        let conds = &self.filter.conditions;
        if conds.is_empty() {
            return true;
        }
        let mut results = conds.iter().map(|c| condition_passes(c, issue, ctx, me, clients, now));
        match self.filter.match_mode {
            MatchMode::All => results.all(|r| r),
            MatchMode::Any => results.any(|r| r),
        }
    }

    #[must_use]
    pub fn filter(&self) -> &PanelFilter {
        &self.filter
    }
}

fn condition_passes(
    c: &Condition,
    issue: &Issue,
    ctx: &Context<'_>,
    me: &str,
    clients: &ClientMatcher,
    now: Millis,
) -> bool {
    match c {
        Condition::LastPublicReply { negate, from } => {
            let is = ctx.last_public_reply.is_some_and(|(u, _)| {
                let p = clients.party(u, me);
                match from {
                    Party::Client => p == Party::Client,
                    Party::Team => p == Party::Team || p == Party::Me,
                    Party::Me => p == Party::Me,
                }
            });
            is != *negate
        }
        Condition::QuietFor { days } => {
            let last = ctx.last_public_reply.map_or(issue.created, |(_, at)| at);
            now.saturating_sub(last) >= i64::from(*days) * DAY_MS
        }
        Condition::UpdatedWithin { days } => now.saturating_sub(issue.updated) <= i64::from(*days) * DAY_MS,
        Condition::Space { negate, keys } => {
            keys.iter().any(|k| k.eq_ignore_ascii_case(&issue.space_key)) != *negate
        }
        Condition::Assignee { is } => match is {
            AssigneeIs::Me => issue.assignee.as_ref().is_some_and(|a| a.account_id == me),
            AssigneeIs::Unassigned => issue.assignee.is_none(),
            AssigneeIs::Anyone => issue.assignee.is_some(),
        },
        Condition::StatusCategory { negate, category } => (issue.status.category == *category) != *negate,
        Condition::Priority { names } => {
            issue.priority.as_ref().is_some_and(|p| names.iter().any(|n| n.eq_ignore_ascii_case(&p.name)))
        }
    }
}

fn condition_jql(c: &Condition) -> Option<String> {
    match c {
        Condition::UpdatedWithin { days } => Some(format!("updated >= -{days}d")),
        Condition::Space { negate, keys } if !keys.is_empty() => {
            let list = keys.iter().map(|k| jql_quote(k)).collect::<Vec<_>>().join(", ");
            Some(if *negate { format!("project not in ({list})") } else { format!("project in ({list})") })
        }
        Condition::Assignee { is: AssigneeIs::Me } => Some("assignee = currentUser()".into()),
        Condition::Assignee { is: AssigneeIs::Unassigned } => Some("assignee is EMPTY".into()),
        Condition::Assignee { is: AssigneeIs::Anyone } => Some("assignee is not EMPTY".into()),
        Condition::StatusCategory { negate, category } => {
            let name = match category {
                StatusCategory::ToDo => "\"To Do\"",
                StatusCategory::InProgress => "\"In Progress\"",
                StatusCategory::Done => "Done",
            };
            Some(format!("statusCategory {} {name}", if *negate { "!=" } else { "=" }))
        }
        Condition::Priority { names } if !names.is_empty() => Some(format!(
            "priority in ({})",
            names.iter().map(|n| jql_quote(n)).collect::<Vec<_>>().join(", ")
        )),
        _ => None,
    }
}

/// Quotes a JQL value unless it's a plain key or number.
fn jql_quote(s: &str) -> String {
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        s.to_owned()
    } else {
        format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
    }
}

/// Removes a trailing `ORDER BY`, since the narrowed query appends clauses.
fn strip_order_by(q: &str) -> &str {
    let lower = q.to_ascii_lowercase();
    match lower.rfind("order by") {
        Some(i) => &q[..i],
        None => q,
    }
}

fn priority_rank(i: &Issue) -> u8 {
    match i.priority.as_ref().map(|p| p.name.to_ascii_lowercase()).as_deref() {
        Some("highest" | "blocker") => 0,
        Some("high" | "critical") => 1,
        Some("medium" | "major") => 2,
        Some("low" | "minor") => 3,
        Some("lowest" | "trivial") => 4,
        _ => 5,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Priority, Status};

    const NOW: Millis = 100 * DAY_MS;

    fn user(id: &str, kind: AccountKind, email: Option<&str>) -> UserRef {
        UserRef {
            account_id: id.into(),
            display_name: id.into(),
            kind,
            email: email.map(Into::into),
            avatar_url: None,
        }
    }

    fn issue(key: &str, summary: &str, updated_days_ago: i64) -> Issue {
        Issue {
            id: key.into(),
            key: key.into(),
            space_key: key.split('-').next().unwrap_or("").into(),
            summary: summary.into(),
            status: Status {
                id: "1".into(),
                name: "Waiting for support".into(),
                category: StatusCategory::ToDo,
            },
            priority: None,
            assignee: None,
            reporter: None,
            request_type: None,
            issue_type: None,
            labels: vec![],
            resolution: None,
            components: vec![],
            fix_versions: vec![],
            due_date: None,
            request_participants: vec![],
            request_participants_known: true,
            approvers: vec![],
            approvers_known: true,
            organizations: vec![],
            description_adf: None,
            created: NOW - 60 * DAY_MS,
            updated: NOW - updated_days_ago * DAY_MS,
        }
    }

    fn filter(conditions: Vec<Condition>, title_rules: Vec<TitleRule>, sort: SortOrder) -> PanelFilter {
        PanelFilter {
            source: Source::Spaces(vec!["HAL".into(), "BRT".into()]),
            match_mode: MatchMode::All,
            conditions,
            title_rules,
            sort,
        }
    }

    fn rule(action: TitleAction, matcher: TitleMatch, pattern: &str) -> TitleRule {
        TitleRule { action, matcher, pattern: pattern.into() }
    }

    fn keys(issues: &[Issue], hits: &[Hit]) -> Vec<String> {
        hits.iter().map(|h| issues[h.index].key.clone()).collect()
    }

    #[test]
    fn client_matcher() {
        let m = ClientMatcher::new(["@Halden.example", " brightwell.example "]);
        assert_eq!(m.party(&user("me", AccountKind::Atlassian, None), "me"), Party::Me);
        assert_eq!(m.party(&user("c", AccountKind::Customer, None), "me"), Party::Client);
        assert_eq!(
            m.party(&user("a", AccountKind::Atlassian, Some("x@ops.halden.example")), "me"),
            Party::Client
        );
        assert_eq!(
            m.party(&user("a", AccountKind::Atlassian, Some("x@nothalden.example")), "me"),
            Party::Team
        );
        assert_eq!(m.party(&user("a", AccountKind::Atlassian, None), "me"), Party::Team);
    }

    #[test]
    fn last_public_reply_and_quiet_conditions() {
        let client = user("c", AccountKind::Customer, None);
        let agent = user("p", AccountKind::Atlassian, None);
        let me = user("me", AccountKind::Atlassian, None);
        let issues = vec![
            issue("HAL-1", "a", 1),
            issue("HAL-2", "b", 1),
            issue("HAL-3", "c", 1),
            issue("HAL-4", "d", 1),
        ];
        let ctx = vec![
            Context { last_public_reply: Some((&client, NOW - DAY_MS)) },
            Context { last_public_reply: Some((&agent, NOW - 5 * DAY_MS)) },
            Context { last_public_reply: Some((&me, NOW - 4 * DAY_MS)) },
            Context { last_public_reply: None },
        ];
        let m = ClientMatcher::default();
        let run = |c: Vec<Condition>| {
            let f = filter(c, vec![], SortOrder::Updated).compile().unwrap();
            let mut k = keys(&issues, &f.run(&issues, &ctx, "me", &m, NOW));
            k.sort();
            k
        };
        assert_eq!(run(vec![Condition::LastPublicReply { negate: false, from: Party::Client }]), ["HAL-1"]);
        assert_eq!(
            run(vec![Condition::LastPublicReply { negate: false, from: Party::Team }]),
            ["HAL-2", "HAL-3"]
        );
        assert_eq!(run(vec![Condition::LastPublicReply { negate: false, from: Party::Me }]), ["HAL-3"]);
        assert_eq!(
            run(vec![Condition::LastPublicReply { negate: true, from: Party::Client }]),
            ["HAL-2", "HAL-3", "HAL-4"]
        );
        // Waiting on client 3+ days: our reply was last, and it was a while ago.
        assert_eq!(
            run(vec![
                Condition::LastPublicReply { negate: false, from: Party::Team },
                Condition::QuietFor { days: 3 }
            ]),
            ["HAL-2", "HAL-3"]
        );
        assert_eq!(run(vec![Condition::QuietFor { days: 30 }]), ["HAL-4"]);
    }

    #[test]
    fn match_any() {
        let issues = vec![issue("HAL-1", "a", 1), issue("BRT-1", "b", 20), issue("OKA-1", "c", 20)];
        let ctx = vec![Context { last_public_reply: None }; 3];
        let mut f = filter(
            vec![
                Condition::UpdatedWithin { days: 7 },
                Condition::Space { negate: false, keys: vec!["brt".into()] },
            ],
            vec![],
            SortOrder::Updated,
        );
        f.match_mode = MatchMode::Any;
        let c = f.compile().unwrap();
        assert_eq!(
            keys(&issues, &c.run(&issues, &ctx, "me", &ClientMatcher::default(), NOW)),
            ["HAL-1", "BRT-1"]
        );
    }

    #[test]
    fn title_rules_show_exclude_prioritise() {
        let issues = vec![
            issue("HAL-1", "Scanner sync failing", 1),
            issue("HAL-2", "URGENT: depot offline", 3),
            issue("HAL-3", "[Automated] nightly report", 0),
            issue("HAL-4", "urgent label printer", 5),
        ];
        let ctx = vec![Context { last_public_reply: None }; 4];
        let m = ClientMatcher::default();
        let f = filter(
            vec![],
            vec![
                rule(TitleAction::Prioritise, TitleMatch::Contains, "URGENT"),
                rule(TitleAction::Exclude, TitleMatch::StartsWith, "[automated]"),
            ],
            SortOrder::Updated,
        )
        .compile()
        .unwrap();
        let hits = f.run(&issues, &ctx, "me", &m, NOW);
        assert_eq!(keys(&issues, &hits), ["HAL-2", "HAL-4", "HAL-1"]);
        assert!(hits[0].prioritised && hits[1].prioritised && !hits[2].prioritised);

        let only = filter(
            vec![],
            vec![rule(TitleAction::OnlyShow, TitleMatch::Regex, r"^(urgent|scanner)\b")],
            SortOrder::OldestFirst,
        )
        .compile()
        .unwrap();
        assert_eq!(keys(&issues, &only.run(&issues, &ctx, "me", &m, NOW)), ["HAL-4", "HAL-2", "HAL-1"]);
    }

    #[test]
    fn bad_regex_is_reported_and_empty_patterns_ignored() {
        let f = filter(
            vec![],
            vec![
                rule(TitleAction::Exclude, TitleMatch::Contains, "  "),
                rule(TitleAction::OnlyShow, TitleMatch::Regex, "("),
            ],
            SortOrder::Updated,
        );
        assert!(matches!(f.compile(), Err(FilterError::BadPattern { index: 1, .. })));
    }

    #[test]
    fn sort_by_latest_client_reply_and_priority() {
        let client = user("c", AccountKind::Customer, None);
        let agent = user("p", AccountKind::Atlassian, None);
        let mut issues = vec![issue("HAL-1", "a", 1), issue("HAL-2", "b", 2), issue("HAL-3", "c", 3)];
        issues[0].priority = Some(Priority { id: "4".into(), name: "Low".into() });
        issues[2].priority = Some(Priority { id: "1".into(), name: "Highest".into() });
        let ctx = vec![
            Context { last_public_reply: Some((&agent, NOW)) },
            Context { last_public_reply: Some((&client, NOW - 2 * DAY_MS)) },
            Context { last_public_reply: Some((&client, NOW - DAY_MS)) },
        ];
        let m = ClientMatcher::default();
        let by = |s| {
            keys(&issues, &filter(vec![], vec![], s).compile().unwrap().run(&issues, &ctx, "me", &m, NOW))
        };
        assert_eq!(by(SortOrder::LatestClientReply), ["HAL-3", "HAL-2", "HAL-1"]);
        assert_eq!(by(SortOrder::Priority), ["HAL-3", "HAL-1", "HAL-2"]);
        assert_eq!(by(SortOrder::Updated), ["HAL-1", "HAL-2", "HAL-3"]);
        assert_eq!(by(SortOrder::OldestFirst), ["HAL-3", "HAL-2", "HAL-1"]);
    }

    #[test]
    fn narrowing_jql() {
        let mut f = filter(
            vec![
                Condition::UpdatedWithin { days: 14 },
                Condition::StatusCategory { negate: true, category: StatusCategory::Done },
                Condition::Space { negate: true, keys: vec!["INT".into(), "Odd Key\"".into()] },
                Condition::LastPublicReply { negate: false, from: Party::Client },
            ],
            vec![],
            SortOrder::Updated,
        );
        assert_eq!(
            f.narrowing_jql(),
            "(project in (HAL, BRT)) AND updated >= -14d AND statusCategory != Done AND project not in (INT, \"Odd Key\\\"\")"
        );
        f.source = Source::Jql("watcher = currentUser() ORDER BY updated DESC".into());
        f.conditions.truncate(1);
        assert_eq!(f.narrowing_jql(), "(watcher = currentUser()) AND updated >= -14d");
        f.match_mode = MatchMode::Any;
        assert_eq!(f.narrowing_jql(), "(watcher = currentUser())");
        f.source = Source::SavedFilter("10042".into());
        assert_eq!(f.narrowing_jql(), "(filter = 10042)");
    }

    #[test]
    fn serde_shape_is_stable() {
        let f = filter(vec![Condition::QuietFor { days: 3 }], vec![], SortOrder::Updated);
        let v = serde_json::to_value(&f).unwrap();
        assert_eq!(v["source"]["kind"], "spaces");
        assert_eq!(v["conditions"][0]["kind"], "quietFor");
        let back: PanelFilter = serde_json::from_value(v).unwrap();
        assert_eq!(back, f);
    }
}
