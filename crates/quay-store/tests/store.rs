#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use common::{
    bare_issue, bare_space, changelog_entry, comment, issue, space, status, user, user_without_contact,
    worklog,
};
use quay_core::{
    AccountKind, ChangeItem, ChangelogEntry, Issue, IssueType, NamedChoice, Priority, StatusCategory,
    UserRef, Worklog,
};
use quay_store::{IssueQuery, JumpTicket, LastReply, Order, Store, StoreError};
use serde::{Deserialize, Serialize};

fn assert_send_sync<T: Send + Sync>() {}

struct TempDb {
    path: PathBuf,
}

impl TempDb {
    fn new(label: &str) -> Self {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let name = format!("quay-store-{label}-{}-{nanos}-{n}.db", std::process::id());
        Self { path: std::env::temp_dir().join(name) }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDb {
    fn drop(&mut self) {
        for suffix in ["", "-wal", "-shm"] {
            let mut os = self.path.clone().into_os_string();
            os.push(suffix);
            let _ = std::fs::remove_file(PathBuf::from(os));
        }
    }
}

#[test]
fn store_is_send_and_sync() {
    assert_send_sync::<Store>();
}

#[test]
fn round_trip_every_type_exactly() {
    let store = Store::open_in_memory().unwrap();

    // Spaces, including None optionals, returned ordered by name.
    let halden_space = space("s-hal", "HAL", "Halden Logistics");
    let ops_space = bare_space("s-ops", "OPS", "Operations");
    let zeta_space = space("s-zet", "ZET", "Zeta Support");
    store.upsert_spaces(&[zeta_space.clone(), halden_space.clone(), ops_space.clone()]).unwrap();
    assert_eq!(
        store.list_spaces().unwrap(),
        vec![halden_space.clone(), ops_space.clone(), zeta_space.clone()]
    );

    // Issues at the extremes: 250-char summary, 90-char unbroken summary,
    // 60-char label, unicode labels, emoji and RTL text, None optionals.
    let long_summary = format!("Halden Logistics {}", "a".repeat(250 - "Halden Logistics ".len()));
    assert_eq!(long_summary.chars().count(), 250);
    let unbroken_summary = "b".repeat(90);
    assert_eq!(unbroken_summary.chars().count(), 90);
    let long_label = "l".repeat(60);
    assert_eq!(long_label.chars().count(), 60);

    let all_optional = Issue {
        id: "id-HAL-1".to_owned(),
        key: "HAL-1".to_owned(),
        space_key: "HAL".to_owned(),
        summary: long_summary,
        status: status("20", "In Progress", StatusCategory::InProgress),
        priority: Some(Priority { id: "3".to_owned(), name: "Highest — 緊急".to_owned() }),
        assignee: Some(user_without_contact("acct-priya", "Priya Nair", AccountKind::Atlassian)),
        reporter: Some(user("acct-halden", "Halden Logistics", AccountKind::Customer)),
        request_type: Some("General request 🚀".to_owned()),
        issue_type: Some(IssueType { name: "Epic".to_owned(), hierarchy_level: 1 }),
        labels: vec![
            String::new(),
            "café".to_owned(),
            "日本語".to_owned(),
            "עברית".to_owned(),
            "مرحبا".to_owned(),
            long_label,
        ],
        resolution: Some("Done".to_owned()),
        components: vec![
            NamedChoice { id: "10102".to_owned(), name: "Dispatch App".to_owned() },
            NamedChoice { id: "10101".to_owned(), name: "Scanner Hardware".to_owned() },
        ],
        fix_versions: vec![NamedChoice { id: "20102".to_owned(), name: "2027.01".to_owned() }],
        due_date: Some("2027-01-15".to_owned()),
        request_participants: Vec::new(),
        request_participants_known: true,
        approvers: Vec::new(),
        approvers_known: true,
        organizations: vec!["Halden Logistics".to_owned(), "日本語 Org".to_owned()],
        description_adf: Some("{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\"}]}".to_owned()),
        created: 1_000,
        updated: 5_000,
    };
    let emoji_rtl = Issue {
        id: "id-HAL-2".to_owned(),
        key: "HAL-2".to_owned(),
        space_key: "HAL".to_owned(),
        summary: "🚀 مرحبا بالعالم שלום עולם".to_owned(),
        status: status("30", "Done", StatusCategory::Done),
        priority: Some(Priority { id: "4".to_owned(), name: "Low".to_owned() }),
        assignee: Some(user("acct-omar", "عمر النجار", AccountKind::App)),
        reporter: None,
        request_type: None,
        issue_type: None,
        labels: Vec::new(),
        resolution: None,
        components: Vec::new(),
        fix_versions: Vec::new(),
        due_date: None,
        request_participants: Vec::new(),
        request_participants_known: true,
        approvers: Vec::new(),
        approvers_known: true,
        organizations: Vec::new(),
        description_adf: None,
        created: 1_500,
        updated: 4_000,
    };
    let unbroken_issue = Issue {
        id: "id-OPS-1".to_owned(),
        key: "OPS-1".to_owned(),
        space_key: "OPS".to_owned(),
        summary: unbroken_summary,
        status: status("10", "Open", StatusCategory::ToDo),
        priority: None,
        assignee: None,
        reporter: Some(user("acct-lee", "Lee Okafor", AccountKind::Unknown)),
        request_type: None,
        issue_type: None,
        labels: Vec::new(),
        resolution: None,
        components: Vec::new(),
        fix_versions: Vec::new(),
        due_date: None,
        request_participants: Vec::new(),
        request_participants_known: true,
        approvers: Vec::new(),
        approvers_known: true,
        organizations: Vec::new(),
        description_adf: Some("{\"type\":\"doc\"}".to_owned()),
        created: 2_000,
        updated: 3_000,
    };
    let all_none = bare_issue("OPS-2", "OPS", 2_000);
    let issues = vec![all_optional.clone(), emoji_rtl.clone(), unbroken_issue.clone(), all_none.clone()];
    store.upsert_issues(&issues).unwrap();
    for expected in &issues {
        assert_eq!(store.get_issue(&expected.key).unwrap().as_ref(), Some(expected));
    }
    let mut expected_order = issues.clone();
    expected_order.sort_by(|a, b| b.updated.cmp(&a.updated).then_with(|| a.key.cmp(&b.key)));
    assert_eq!(store.list_issues(&IssueQuery::default()).unwrap(), expected_order);
    assert_eq!(store.get_issue("HAL-999").unwrap(), None);

    // Comments, including a 20 KB body.
    let halden = user("acct-halden", "Halden Logistics", AccountKind::Customer);
    let no_contact = user_without_contact("acct-ali", "Ali Reza", AccountKind::Atlassian);
    let mut big_comment = comment("c-big", "id-HAL-1", &no_contact, true, 3_100);
    let mut big_body = String::new();
    while big_body.len() < 20_000 {
        big_body.push_str("Halden update café ");
    }
    assert!(big_body.len() >= 20_000);
    big_comment.body_text = big_body;
    big_comment.body_adf = format!("{{\"type\":\"doc\",\"text\":\"{}\"}}", "a".repeat(1_000));
    let internal_note = comment("c-internal", "id-HAL-1", &halden, false, 3_200);
    let mut rtl_comment = comment("c-rtl", "id-HAL-2", &halden, true, 3_300);
    rtl_comment.body_text = "שלום, این یک پیام آزمایشی است. مرحبا".to_owned();
    let comments = vec![big_comment.clone(), internal_note.clone(), rtl_comment.clone()];
    store.upsert_comments(&comments).unwrap();
    assert_eq!(store.comment_count("id-HAL-1").unwrap(), 2);
    assert_eq!(store.comment_count("id-HAL-2").unwrap(), 1);
    assert_eq!(store.comment_count("id-OPS-1").unwrap(), 0);
    assert_eq!(
        store.list_comments("id-HAL-1", Order::OldestFirst).unwrap(),
        vec![big_comment.clone(), internal_note.clone()]
    );
    assert_eq!(
        store.list_comments("id-HAL-1", Order::NewestFirst).unwrap(),
        vec![internal_note.clone(), big_comment.clone()]
    );
    assert_eq!(store.list_comments("id-HAL-2", Order::OldestFirst).unwrap(), vec![rtl_comment]);
    // The internal note at 3_200 is newer but must be ignored.
    assert_eq!(
        store.last_public_reply("id-HAL-1").unwrap(),
        Some(LastReply { author: no_contact.clone(), at: 3_100 })
    );
    assert_eq!(
        store.last_public_reply("id-HAL-2").unwrap(),
        Some(LastReply { author: halden.clone(), at: 3_300 })
    );

    // Changelog entries: no author, with author, and empty item list.
    let entry_no_author = ChangelogEntry {
        id: "ch-1".to_owned(),
        issue_id: "id-HAL-1".to_owned(),
        author: None,
        created: 3_400,
        items: vec![ChangeItem {
            field: "assignee".to_owned(),
            from: None,
            to: Some("acct-priya".to_owned()),
        }],
    };
    let entry_author = ChangelogEntry {
        id: "ch-2".to_owned(),
        issue_id: "id-HAL-1".to_owned(),
        author: Some(halden.clone()),
        created: 3_500,
        items: vec![
            ChangeItem {
                field: "status".to_owned(),
                from: Some("Open".to_owned()),
                to: Some("Done".to_owned()),
            },
            ChangeItem { field: "labels".to_owned(), from: Some("old".to_owned()), to: None },
        ],
    };
    let entry_empty_items = ChangelogEntry {
        id: "ch-3".to_owned(),
        issue_id: "id-HAL-2".to_owned(),
        author: Some(user("acct-lee", "Lee Okafor", AccountKind::Unknown)),
        created: 3_600,
        items: Vec::new(),
    };
    store
        .upsert_changelog(&[entry_author.clone(), entry_no_author.clone(), entry_empty_items.clone()])
        .unwrap();
    assert_eq!(
        store.list_changelog("id-HAL-1", Order::OldestFirst).unwrap(),
        vec![entry_no_author.clone(), entry_author.clone()]
    );
    assert_eq!(
        store.list_changelog("id-HAL-1", Order::NewestFirst).unwrap(),
        vec![entry_author, entry_no_author]
    );
    assert_eq!(store.list_changelog("id-HAL-2", Order::OldestFirst).unwrap(), vec![entry_empty_items]);
    assert_eq!(store.list_changelog("id-OPS-1", Order::OldestFirst).unwrap(), Vec::new());

    // Worklogs, including a zero duration and unicode description.
    let first = worklog("t-1", "id-HAL-1", 10_000);
    let mut second = worklog("t-2", "id-HAL-2", 12_000);
    second.duration_seconds = 0;
    second.description = "Standup 🚀".to_owned();
    store.upsert_worklogs(&[second.clone(), first.clone()]).unwrap();
    assert_eq!(store.list_worklogs(0, 10_000).unwrap(), Vec::new());
    assert_eq!(store.list_worklogs(10_000, 12_001).unwrap(), vec![first, second]);
}

#[test]
fn participants_and_approvers_round_trip_with_issue_upserts() {
    let store = Store::open_in_memory().unwrap();
    let people = vec![
        user("acct-mark", "Mark Ellis", AccountKind::Customer),
        user("acct-priya", "Priya Nair", AccountKind::Atlassian),
    ];
    let approvers = vec![user("acct-john", "John Ahern", AccountKind::Atlassian)];
    let mut issue = issue("HAL-1", "HAL", 1_000);
    issue.request_participants = people.clone();
    issue.approvers = approvers.clone();
    store.upsert_issues(std::slice::from_ref(&issue)).unwrap();
    assert_eq!(store.get_issue("HAL-1").unwrap().unwrap(), issue);
    // A list sync upserts the issue with the people from the fetched fields.
    let mut synced = issue.clone();
    synced.request_participants = people[..1].to_vec();
    synced.approvers = Vec::new();
    synced.updated = 2_000;
    store.upsert_issues(std::slice::from_ref(&synced)).unwrap();
    let got = store.get_issue("HAL-1").unwrap().unwrap();
    assert_eq!(got.request_participants, people[..1]);
    assert!(got.approvers.is_empty());
    // A fetch that omitted the people fields (unknown presence) updates the
    // rest of the issue but keeps the cached people.
    let mut unread = issue.clone();
    unread.summary = "Pallet scanner sync fixed".into();
    unread.updated = 3_000;
    unread.request_participants = Vec::new();
    unread.request_participants_known = false;
    unread.approvers = Vec::new();
    unread.approvers_known = false;
    store.upsert_issues(std::slice::from_ref(&unread)).unwrap();
    let kept = store.get_issue("HAL-1").unwrap().unwrap();
    assert_eq!(kept.summary, "Pallet scanner sync fixed");
    assert_eq!(kept.request_participants, people[..1]);
    assert!(!kept.request_participants_known);
    assert!(kept.approvers.is_empty());
    assert!(!kept.approvers_known);
    // A fetch with a present empty value (known) clears them.
    let mut cleared = kept.clone();
    cleared.request_participants = Vec::new();
    cleared.approvers = Vec::new();
    cleared.request_participants_known = true;
    cleared.approvers_known = true;
    cleared.updated = 4_000;
    store.upsert_issues(std::slice::from_ref(&cleared)).unwrap();
    let gone = store.get_issue("HAL-1").unwrap().unwrap();
    assert!(gone.request_participants.is_empty());
    assert!(gone.approvers.is_empty());
    assert!(gone.request_participants_known);
    assert!(gone.approvers_known);
    // Other issues have none.
    let other = store.get_issue("HAL-2").unwrap();
    assert!(other.is_none());
}

#[test]
fn migration_0015_carries_over_ticket_participants() {
    // Existing databases are at version 14 (0013 jump_seen, 0014 activity sites)
    // when 0015_ticket_people arrives.
    let db = TempDb::new("ticket-people-migration");
    {
        let mut conn = rusqlite::Connection::open(db.path()).unwrap();
        let steps = [
            rusqlite_migration::M::up(include_str!("../migrations/0001_init.sql")),
            rusqlite_migration::M::up(include_str!("../migrations/0002_query_members.sql")),
            rusqlite_migration::M::up(include_str!("../migrations/0003_ticket_fetch.sql")),
            rusqlite_migration::M::up(include_str!("../migrations/0004_ai.sql")),
            rusqlite_migration::M::up(include_str!("../migrations/0005_integrations.sql")),
            rusqlite_migration::M::up(include_str!("../migrations/0006_space_colours.sql")),
            rusqlite_migration::M::up(include_str!("../migrations/0007_notifications.sql")),
            rusqlite_migration::M::up(include_str!("../migrations/0008_attachments.sql")),
            rusqlite_migration::M::up(include_str!("../migrations/0009_issue_type.sql")),
            rusqlite_migration::M::up(include_str!("../migrations/0010_space_logo_image.sql")),
            rusqlite_migration::M::up(include_str!("../migrations/0011_activity.sql")),
            rusqlite_migration::M::up(include_str!("../migrations/0012_ticket_fields.sql")),
            rusqlite_migration::M::up(include_str!("../migrations/0013_jump_seen.sql")),
            rusqlite_migration::M::up(include_str!("../migrations/0014_activity_sites.sql")),
        ];
        let old = rusqlite_migration::Migrations::from_slice(&steps);
        old.to_version(&mut conn, 14).unwrap();
        conn.execute(
            "INSERT INTO issues (id, key, space_key, summary, status_id, status_name, status_category, created, updated)
             VALUES ('id-HAL-1', 'HAL-1', 'HAL', 'Summary', '1', 'Open', 'to_do', 1000, 2000)",
            [],
        )
        .unwrap();
        let people = vec![user("acct-mark", "Mark Ellis", AccountKind::Customer)];
        conn.execute(
            "INSERT INTO ticket_participants (issue_id, participants) VALUES ('id-HAL-1', ?1)",
            [serde_json::to_string(&people).unwrap()],
        )
        .unwrap();
    }
    let store = Store::open(db.path()).unwrap();
    let issue = store.get_issue("HAL-1").unwrap().unwrap();
    assert_eq!(issue.request_participants, vec![user("acct-mark", "Mark Ellis", AccountKind::Customer)]);
    assert!(issue.approvers.is_empty());
    let conn = rusqlite::Connection::open(db.path()).unwrap();
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
    assert_eq!(version, 17);
    let old_table: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'ticket_participants'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(old_table, 0);
}

#[test]
fn upsert_updates_issue_in_place() {
    let store = Store::open_in_memory().unwrap();
    let original = issue("HAL-1", "HAL", 1_000);
    store.upsert_issues(std::slice::from_ref(&original)).unwrap();

    let updated = Issue {
        id: original.id.clone(),
        key: original.key.clone(),
        space_key: original.space_key.clone(),
        summary: "Updated summary for HAL-1".to_owned(),
        status: status("30", "Done", StatusCategory::Done),
        priority: None,
        assignee: None,
        reporter: None,
        request_type: None,
        issue_type: None,
        labels: vec!["updated".to_owned(), "café".to_owned()],
        resolution: Some("Resolved".to_owned()),
        components: Vec::new(),
        fix_versions: Vec::new(),
        due_date: None,
        request_participants: Vec::new(),
        request_participants_known: true,
        approvers: Vec::new(),
        approvers_known: true,
        organizations: Vec::new(),
        description_adf: None,
        created: original.created,
        updated: 2_000,
    };
    store.upsert_issues(std::slice::from_ref(&updated)).unwrap();

    assert_eq!(store.get_issue("HAL-1").unwrap(), Some(updated.clone()));
    assert_eq!(store.list_issues(&IssueQuery::default()).unwrap(), vec![updated.clone()]);
    assert_eq!(
        store
            .list_issues(&IssueQuery { assignee: Some("acct-priya".to_owned()), ..Default::default() })
            .unwrap(),
        Vec::new()
    );
    assert_eq!(
        store.list_issues(&IssueQuery { space_keys: vec!["HAL".to_owned()], ..Default::default() }).unwrap(),
        vec![updated]
    );
}

#[test]
fn user_rename_shows_everywhere() {
    let store = Store::open_in_memory().unwrap();
    let old = user("acct-priya", "Priya Nair", AccountKind::Atlassian);
    let renamed = user("acct-priya", "Priya N. (renamed)", AccountKind::Atlassian);
    let reporter = user("acct-halden", "Halden Logistics", AccountKind::Customer);

    let mut hal = issue("HAL-1", "HAL", 1_000);
    hal.assignee = Some(old.clone());
    hal.reporter = Some(reporter.clone());
    store.upsert_issues(std::slice::from_ref(&hal)).unwrap();

    let c = comment("c-1", &hal.id, &old, true, 1_100);
    store.upsert_comments(&[c]).unwrap();
    let e = changelog_entry("ch-1", &hal.id, Some(&old), 1_200);
    store.upsert_changelog(&[e]).unwrap();

    let mut renamed_hal = hal.clone();
    renamed_hal.assignee = Some(renamed.clone());
    renamed_hal.updated = 2_000;
    store.upsert_issues(&[renamed_hal]).unwrap();

    let issue = store.get_issue("HAL-1").unwrap().unwrap();
    assert_eq!(issue.assignee.as_ref(), Some(&renamed));
    assert_eq!(issue.reporter.as_ref(), Some(&reporter));
    assert_eq!(store.list_issues(&IssueQuery::default()).unwrap()[0].assignee.as_ref(), Some(&renamed));
    assert_eq!(store.list_comments(&hal.id, Order::OldestFirst).unwrap()[0].author, renamed);
    assert_eq!(store.list_changelog(&hal.id, Order::OldestFirst).unwrap()[0].author.as_ref(), Some(&renamed));
    assert_eq!(store.last_public_reply(&hal.id).unwrap().unwrap().author, renamed);
    let many = store.last_public_replies(std::slice::from_ref(&hal.id)).unwrap();
    assert_eq!(many[&hal.id].author, renamed);
}

#[test]
fn list_issues_filters_ordering_and_limit() {
    let store = Store::open_in_memory().unwrap();
    let acct_a = user("acct-a", "Asha Rao", AccountKind::Atlassian);
    let acct_b = user("acct-b", "Bram de Vries", AccountKind::Atlassian);

    let a = Issue { assignee: Some(acct_a.clone()), updated: 3_000, ..issue("HAL-1", "HAL", 3_000) };
    let b = Issue { assignee: Some(acct_b.clone()), updated: 1_000, ..issue("HAL-2", "HAL", 1_000) };
    let c = Issue { assignee: Some(acct_a.clone()), updated: 2_000, ..issue("OPS-1", "OPS", 2_000) };
    let d = Issue { assignee: None, updated: 4_000, ..issue("OPS-2", "OPS", 4_000) };
    store.upsert_issues(&[a.clone(), b.clone(), c.clone(), d.clone()]).unwrap();

    let keys = |query: &IssueQuery| -> Vec<String> {
        store.list_issues(query).unwrap().into_iter().map(|i| i.key).collect()
    };

    assert_eq!(keys(&IssueQuery::default()), vec!["OPS-2", "HAL-1", "OPS-1", "HAL-2"]);
    assert_eq!(
        keys(&IssueQuery { space_keys: vec!["HAL".to_owned()], ..Default::default() }),
        vec!["HAL-1", "HAL-2"]
    );
    assert_eq!(
        keys(&IssueQuery { space_keys: vec!["HAL".to_owned(), "OPS".to_owned()], ..Default::default() }),
        vec!["OPS-2", "HAL-1", "OPS-1", "HAL-2"]
    );
    assert_eq!(
        keys(&IssueQuery { keys: vec!["HAL-2".to_owned(), "OPS-1".to_owned()], ..Default::default() }),
        vec!["OPS-1", "HAL-2"]
    );
    assert_eq!(
        keys(&IssueQuery { assignee: Some("acct-a".to_owned()), ..Default::default() }),
        vec!["HAL-1", "OPS-1"]
    );
    assert_eq!(
        keys(&IssueQuery { updated_since: Some(2_500), ..Default::default() }),
        vec!["OPS-2", "HAL-1"]
    );
    assert_eq!(
        keys(&IssueQuery { updated_since: Some(3_000), ..Default::default() }),
        vec!["OPS-2", "HAL-1"]
    );
    assert_eq!(
        keys(&IssueQuery {
            space_keys: vec!["HAL".to_owned()],
            assignee: Some("acct-a".to_owned()),
            updated_since: Some(2_000),
            ..Default::default()
        }),
        vec!["HAL-1"]
    );
    assert_eq!(
        keys(&IssueQuery {
            keys: vec!["HAL-1".to_owned(), "HAL-2".to_owned()],
            assignee: Some("acct-a".to_owned()),
            ..Default::default()
        }),
        vec!["HAL-1"]
    );
    assert_eq!(
        keys(&IssueQuery {
            space_keys: vec!["OPS".to_owned()],
            keys: vec!["OPS-1".to_owned()],
            assignee: Some("acct-a".to_owned()),
            updated_since: Some(1_999),
            ..Default::default()
        }),
        vec!["OPS-1"]
    );
    assert_eq!(keys(&IssueQuery { limit: Some(2), ..Default::default() }), vec!["OPS-2", "HAL-1"]);
    assert_eq!(keys(&IssueQuery { limit: Some(0), ..Default::default() }), Vec::<String>::new());
    assert_eq!(
        keys(&IssueQuery { assignee: Some("acct-missing".to_owned()), ..Default::default() }),
        Vec::<String>::new()
    );
    assert_eq!(
        keys(&IssueQuery {
            space_keys: vec!["HAL".to_owned()],
            updated_since: Some(9_999),
            ..Default::default()
        }),
        Vec::<String>::new()
    );

    // Combined result returns the full structs.
    assert_eq!(
        store.list_issues(&IssueQuery { keys: vec!["HAL-1".to_owned()], ..Default::default() }).unwrap(),
        vec![a]
    );
    let _ = (b, c, d);
}

#[test]
fn list_issues_rejects_injection_like_keys() {
    let store = Store::open_in_memory().unwrap();
    let hal = issue("HAL-1", "HAL", 1_000);
    store.upsert_issues(&[hal]).unwrap();

    let injection = "HAL-1' OR 1=1 --".to_owned();
    let result =
        store.list_issues(&IssueQuery { keys: vec![injection.clone()], ..Default::default() }).unwrap();
    assert!(result.is_empty());

    let result =
        store.list_issues(&IssueQuery { space_keys: vec![injection.clone()], ..Default::default() }).unwrap();
    assert!(result.is_empty());

    let result = store
        .list_issues(&IssueQuery { assignee: Some("acct' OR '1'='1".to_owned()), ..Default::default() })
        .unwrap();
    assert!(result.is_empty());

    // A valid key mixed with an injection string returns only the valid row,
    // and the table is still intact.
    let result = store
        .list_issues(&IssueQuery {
            keys: vec!["HAL-1".to_owned(), "'; DROP TABLE issues; --".to_owned()],
            ..Default::default()
        })
        .unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].key, "HAL-1");
    assert_eq!(store.list_issues(&IssueQuery::default()).unwrap().len(), 1);
}

#[test]
fn last_public_replies_matches_per_issue_results() {
    let store = Store::open_in_memory().unwrap();
    let client = user("acct-halden", "Halden Logistics", AccountKind::Customer);
    let agent = user("acct-priya", "Priya Nair", AccountKind::Atlassian);
    let issues = [
        issue("HAL-1", "HAL", 1_000),
        issue("HAL-2", "HAL", 1_000),
        issue("HAL-3", "HAL", 1_000),
        issue("HAL-4", "HAL", 1_000),
    ];
    store.upsert_issues(&issues).unwrap();

    // Issue 1: two public replies, then a newer internal note.
    store
        .upsert_comments(&[
            comment("c-1a", "id-HAL-1", &client, true, 100),
            comment("c-1b", "id-HAL-1", &agent, true, 200),
            comment("c-1c", "id-HAL-1", &agent, false, 300),
        ])
        .unwrap();
    // Issue 2: one public reply, then a newer public reply with equal time
    // resolved by id.
    store
        .upsert_comments(&[
            comment("c-2b", "id-HAL-2", &client, true, 400),
            comment("c-2a", "id-HAL-2", &agent, true, 400),
        ])
        .unwrap();
    // Issue 3: only an internal note.
    store.upsert_comments(&[comment("c-3a", "id-HAL-3", &agent, false, 500)]).unwrap();
    // Issue 4: no comments at all.

    let ids: Vec<String> = issues.iter().map(|i| i.id.clone()).collect();
    // Three issues in one call: two with public replies, one without.
    let three = store.last_public_replies(&ids[..3]).unwrap();
    assert_eq!(three.len(), 2);
    assert!(!three.contains_key("id-HAL-3"));
    for id in &ids[..3] {
        let single = store.last_public_reply(id).unwrap();
        match single {
            Some(reply) => assert_eq!(three.get(id), Some(&reply)),
            None => assert!(!three.contains_key(id)),
        }
    }

    let map = store.last_public_replies(&ids).unwrap();
    assert_eq!(map.len(), 2);
    for id in &ids {
        let single = store.last_public_reply(id).unwrap();
        match single {
            Some(reply) => assert_eq!(map.get(id), Some(&reply)),
            None => assert!(!map.contains_key(id)),
        }
    }
    assert_eq!(map["id-HAL-1"], LastReply { author: agent.clone(), at: 200 });
    assert_eq!(map["id-HAL-2"], LastReply { author: client.clone(), at: 400 });
    assert!(!map.contains_key("id-HAL-3"));
    assert!(!map.contains_key("id-HAL-4"));
    assert!(store.last_public_reply("id-HAL-3").unwrap().is_none());
    assert!(store.last_public_reply("id-HAL-4").unwrap().is_none());
    assert!(store.last_public_replies(&[]).unwrap().is_empty());
    // Unknown ids simply produce no entries.
    assert!(store.last_public_replies(&["id-missing".to_owned()]).unwrap().is_empty());
}

#[test]
fn spaces_upsert_list_and_colour() {
    let store = Store::open_in_memory().unwrap();
    store
        .upsert_spaces(&[space("s-zet", "ZET", "Zeta Support"), space("s-hal", "HAL", "Halden Logistics")])
        .unwrap();
    let listed = store.list_spaces().unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].key, "HAL");
    assert_eq!(listed[1].key, "ZET");

    store.set_space_colour("HAL", Some("#123456")).unwrap();
    let listed = store.list_spaces().unwrap();
    assert_eq!(listed[0].colour.as_deref(), Some("#123456"));
    assert_eq!(listed[1].colour.as_deref(), Some("#4a7c59"));

    store.set_space_colour("HAL", None).unwrap();
    assert_eq!(store.list_spaces().unwrap()[0].colour, None);

    assert!(matches!(store.set_space_colour("NOPE", Some("#000000")), Err(StoreError::NotFound)));

    // Upsert updates the existing row by id.
    let mut renamed = space("s-hal", "HAL", "Halden Logistics (EMEA)");
    renamed.colour = Some("#abcdef".to_owned());
    store.upsert_spaces(&[renamed.clone()]).unwrap();
    assert_eq!(store.list_spaces().unwrap().len(), 2);
    assert_eq!(store.list_spaces().unwrap()[0], renamed);
}

#[test]
fn fts_search_finds_words_ignores_case_and_diacritics() {
    let store = Store::open_in_memory().unwrap();
    let hal = issue("HAL-1", "HAL", 1_000);
    let ops = issue("OPS-1", "OPS", 1_000);
    store.upsert_issues(&[hal.clone(), ops.clone()]).unwrap();
    let author = user("acct-halden", "Halden Logistics", AccountKind::Customer);

    let mut cafe = comment("c-cafe", &hal.id, &author, true, 100);
    cafe.body_text = "The café is closed for the Halden renovation.".to_owned();
    let mut other = comment("c-other", &ops.id, &author, true, 200);
    other.body_text = "Shipment delayed at the depot.".to_owned();
    store.upsert_comments(&[cafe, other]).unwrap();

    let hits = store.search_comments("cafe", 10).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].comment_id, "c-cafe");
    assert_eq!(hits[0].issue_id, "id-HAL-1");
    assert_eq!(hits[0].issue_key, "HAL-1");
    assert!(hits[0].snippet.contains("café"), "snippet was {:?}", hits[0].snippet);

    assert_eq!(store.search_comments("CAFE", 10).unwrap().len(), 1);
    assert_eq!(store.search_comments("Renovation", 10).unwrap().len(), 1);
    assert_eq!(store.search_comments("renovation depot", 10).unwrap().len(), 0);
    let hits = store.search_comments("delayed depot", 10).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].issue_key, "OPS-1");
    assert!(hits[0].snippet.contains("depot"), "snippet was {:?}", hits[0].snippet);
    assert!(store.search_comments("nonexistentword", 10).unwrap().is_empty());
}

#[test]
fn fts_hostile_queries_do_not_error() {
    let store = Store::open_in_memory().unwrap();
    let hal = issue("HAL-1", "HAL", 1_000);
    store.upsert_issues(std::slice::from_ref(&hal)).unwrap();
    let author = user("acct-priya", "Priya Nair", AccountKind::Atlassian);
    let mut c = comment("c-1", &hal.id, &author, true, 100);
    c.body_text = "Priority OR review near the cafe window".to_owned();
    store.upsert_comments(&[c]).unwrap();

    let hostile = [
        "\"",
        "\"\"",
        "*",
        "OR",
        "AND",
        "NOT",
        "NEAR(",
        "NEAR(a b",
        "foo\" OR bar*",
        "('",
        "()",
        ":",
        "^-",
        "cafe*",
        "cafe OR",
        "\\",
        "\0",
    ];
    for query in hostile {
        let result = store.search_comments(query, 10);
        assert!(result.is_ok(), "query {query:?} failed: {result:?}");
    }

    // Empty and whitespace-only input return no hits.
    assert!(store.search_comments("", 10).unwrap().is_empty());
    assert!(store.search_comments("   \t\n ", 10).unwrap().is_empty());
    assert!(store.search_comments("OR", 0).unwrap().is_empty());
    // A valid query still works after all of that.
    assert_eq!(store.search_comments("window", 10).unwrap().len(), 1);
}

#[test]
fn fts_limit_and_update_tracking() {
    let store = Store::open_in_memory().unwrap();
    let hal = issue("HAL-1", "HAL", 1_000);
    store.upsert_issues(std::slice::from_ref(&hal)).unwrap();
    let author = user("acct-priya", "Priya Nair", AccountKind::Atlassian);

    let mut comments = Vec::new();
    for i in 0..3 {
        let mut c = comment(&format!("c-{i}"), &hal.id, &author, true, 100 + i);
        c.body_text = format!("shipment update number {i} about the pallet");
        comments.push(c);
    }
    store.upsert_comments(&comments).unwrap();

    assert_eq!(store.search_comments("shipment", 10).unwrap().len(), 3);
    assert_eq!(store.search_comments("shipment", 2).unwrap().len(), 2);
    assert_eq!(store.search_comments("shipment", 1).unwrap().len(), 1);
    assert!(store.search_comments("shipment", 0).unwrap().is_empty());

    // Update a comment's body: new words match, old words do not.
    let mut updated = comments[0].clone();
    updated.body_text = "replacement quokka note about packing".to_owned();
    updated.updated = 500;
    store.upsert_comments(&[updated]).unwrap();

    assert_eq!(store.search_comments("quokka", 10).unwrap().len(), 1);
    assert_eq!(store.search_comments("quokka", 10).unwrap()[0].comment_id, "c-0");
    assert_eq!(store.search_comments("shipment", 10).unwrap().len(), 2);
    let hits = store.search_comments("pallet number 0", 10).unwrap();
    assert!(hits.is_empty(), "updated comment still matched old text: {hits:?}");
    // The remaining comments still match the old phrase words.
    assert_eq!(store.search_comments("pallet", 10).unwrap().len(), 2);
}

#[test]
fn fts_drops_pruned_comments() {
    let store = Store::open_in_memory().unwrap();
    let old = issue("HAL-1", "HAL", 1_000);
    let fresh = issue("HAL-2", "HAL", 5_000);
    store.upsert_issues(&[old.clone(), fresh.clone()]).unwrap();
    let author = user("acct-halden", "Halden Logistics", AccountKind::Customer);
    let mut old_comment = comment("c-old", &old.id, &author, true, 100);
    old_comment.body_text = "mongoose sighting in the warehouse".to_owned();
    let mut fresh_comment = comment("c-fresh", &fresh.id, &author, true, 100);
    fresh_comment.body_text = "wombat sighting in the warehouse".to_owned();
    store.upsert_comments(&[old_comment, fresh_comment]).unwrap();

    assert_eq!(store.search_comments("mongoose", 10).unwrap().len(), 1);
    assert_eq!(store.search_comments("wombat", 10).unwrap().len(), 1);

    assert_eq!(store.prune_issues_older_than(3_000).unwrap(), 1);
    assert!(store.search_comments("mongoose", 10).unwrap().is_empty());
    assert_eq!(store.search_comments("wombat", 10).unwrap().len(), 1);
    assert_eq!(store.comment_count(&old.id).unwrap(), 0);
}

#[test]
fn worklogs_range_boundaries_update_and_delete() {
    let store = Store::open_in_memory().unwrap();
    let w1 = worklog("t-1", "id-HAL-1", 1_000);
    let w2 = worklog("t-2", "id-HAL-1", 2_000);
    let w3 = worklog("t-3", "id-OPS-9", 3_000); // Issue not cached: allowed.
    store.upsert_worklogs(&[w3.clone(), w1.clone(), w2.clone()]).unwrap();

    // [from, to): from inclusive, to exclusive.
    assert_eq!(store.list_worklogs(1_000, 3_000).unwrap(), vec![w1.clone(), w2.clone()]);
    assert_eq!(store.list_worklogs(1_000, 3_001).unwrap(), vec![w1.clone(), w2.clone(), w3.clone()]);
    assert_eq!(store.list_worklogs(1_001, 3_000).unwrap(), vec![w2.clone()]);
    assert_eq!(store.list_worklogs(0, 1_000).unwrap(), Vec::<Worklog>::new());
    assert_eq!(store.list_worklogs(3_001, 4_000).unwrap(), Vec::<Worklog>::new());
    assert_eq!(store.list_worklogs(0, 0).unwrap(), Vec::<Worklog>::new());

    let mut updated = w2.clone();
    updated.duration_seconds = 5400;
    updated.description = "Longer session".to_owned();
    updated.updated = 9_999;
    store.upsert_worklogs(std::slice::from_ref(&updated)).unwrap();
    assert_eq!(store.list_worklogs(1_000, 3_000).unwrap(), vec![w1.clone(), updated]);
    assert_eq!(store.list_worklogs(1_000, 3_001).unwrap().len(), 3);

    store.delete_worklog("t-2").unwrap();
    assert_eq!(store.list_worklogs(1_000, 3_001).unwrap(), vec![w1, w3]);
    store.delete_worklog("does-not-exist").unwrap();
    store.upsert_worklogs(&[]).unwrap();
}

#[test]
fn replace_worklogs_replaces_only_one_author_in_the_window() {
    let store = Store::open_in_memory().unwrap();
    let mut first = worklog("t-1", "id-HAL-1", 1_000);
    let second = worklog("t-2", "id-HAL-1", 2_000);
    let before = worklog("t-0", "id-HAL-1", 500);
    let mut after = worklog("t-9", "id-HAL-1", 4_000);
    let mut other_author = worklog("t-other", "id-HAL-2", 2_500);
    other_author.author_account_id = "acct-other".to_owned();
    store
        .upsert_worklogs(&[
            first.clone(),
            second.clone(),
            before.clone(),
            after.clone(),
            other_author.clone(),
        ])
        .unwrap();

    // Updated t-1, new t-3, t-2 removed; boundary 4_000 is outside [1_000, 4_000),
    // and the other author's worklog stays.
    first.duration_seconds = 3_600;
    first.description = "Updated".to_owned();
    let third = worklog("t-3", "id-HAL-1", 3_500);
    store.replace_worklogs("acct-priya", 1_000, 4_000, &[first.clone(), third.clone()]).unwrap();
    assert_eq!(
        store.list_worklogs(0, 5_000).unwrap(),
        vec![before.clone(), first.clone(), other_author.clone(), third.clone(), after.clone()]
    );

    // An empty replacement clears the author's window only.
    after.author_account_id = "acct-other".to_owned();
    store.replace_worklogs("acct-other", 4_000, 5_000, std::slice::from_ref(&after)).unwrap();
    assert_eq!(store.list_worklogs(0, 5_000).unwrap(), vec![before, first, other_author, third, after]);

    store.replace_worklogs("acct-priya", 1_000, 4_000, &[]).unwrap();
    assert_eq!(store.list_worklogs(0, 5_000).unwrap().len(), 3);

    // clear_worklogs removes everything.
    assert_eq!(store.clear_worklogs().unwrap(), 3);
    assert!(store.list_worklogs(0, 5_000).unwrap().is_empty());
    assert_eq!(store.clear_worklogs().unwrap(), 0);
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct UiPrefs {
    activity_filter: String,
    order: String,
    show_internal: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct SettingsPayload {
    default_order: String,
    retention_days: u32,
    tags: Vec<String>,
}

#[test]
fn kv_round_trip_scopes_and_delete() {
    let store = Store::open_in_memory().unwrap();
    let ui =
        UiPrefs { activity_filter: "internal".to_owned(), order: "oldest".to_owned(), show_internal: true };
    let settings = SettingsPayload {
        default_order: "newest".to_owned(),
        retention_days: 30,
        tags: vec!["café".to_owned(), "🚀".to_owned()],
    };

    assert_eq!(store.get_kv::<UiPrefs>("ui", "ticket_activity").unwrap(), None);
    store.set_kv("ui", "ticket_activity", &ui).unwrap();
    store.set_kv("settings", "ticket_activity", &settings).unwrap();

    assert_eq!(store.get_kv::<UiPrefs>("ui", "ticket_activity").unwrap(), Some(ui.clone()));
    assert_eq!(
        store.get_kv::<SettingsPayload>("settings", "ticket_activity").unwrap(),
        Some(settings.clone())
    );
    assert_eq!(store.get_kv::<UiPrefs>("settings", "missing").unwrap(), None);
    assert_eq!(store.get_kv::<UiPrefs>("missing_scope", "ticket_activity").unwrap(), None);

    let replacement =
        UiPrefs { activity_filter: "replies".to_owned(), order: "newest".to_owned(), show_internal: false };
    store.set_kv("ui", "ticket_activity", &replacement).unwrap();
    assert_eq!(store.get_kv::<UiPrefs>("ui", "ticket_activity").unwrap(), Some(replacement));
    // Other scope untouched by the same key.
    assert_eq!(
        store.get_kv::<SettingsPayload>("settings", "ticket_activity").unwrap(),
        Some(settings.clone())
    );

    store.delete_kv("ui", "ticket_activity").unwrap();
    assert_eq!(store.get_kv::<UiPrefs>("ui", "ticket_activity").unwrap(), None);
    assert_eq!(
        store.get_kv::<SettingsPayload>("settings", "ticket_activity").unwrap(),
        Some(settings.clone())
    );
    store.delete_kv("ui", "never_existed").unwrap();
    assert_eq!(
        store.get_kv::<SettingsPayload>("settings", "ticket_activity").unwrap(),
        Some(settings.clone())
    );
    // Non-object JSON values round-trip too.
    store.set_kv("settings", "count", &42_u32).unwrap();
    assert_eq!(store.get_kv::<u32>("settings", "count").unwrap(), Some(42));
    // Stored value that is not valid for the requested type is a Json error.
    assert!(matches!(store.get_kv::<SettingsPayload>("settings", "count"), Err(StoreError::Json(_))));
}

#[test]
fn cursors_set_get_and_overwrite() {
    let store = Store::open_in_memory().unwrap();
    assert_eq!(store.cursor("jira:last_sync").unwrap(), None);
    store.set_cursor("jira:last_sync", 1_700_000_000_000).unwrap();
    assert_eq!(store.cursor("jira:last_sync").unwrap(), Some(1_700_000_000_000));
    assert_eq!(store.cursor("tempo:last_sync").unwrap(), None);
    store.set_cursor("jira:last_sync", 1_700_000_000_001).unwrap();
    assert_eq!(store.cursor("jira:last_sync").unwrap(), Some(1_700_000_000_001));
    store.set_cursor("jira:last_sync", 0).unwrap();
    assert_eq!(store.cursor("jira:last_sync").unwrap(), Some(0));
}

#[test]
fn retention_prunes_issues_cascades_and_keeps_fts_consistent() {
    let store = Store::open_in_memory().unwrap();
    let fresh_author = user("acct-priya", "Priya Nair", AccountKind::Atlassian);
    let old_author = user("acct-halden", "Halden Logistics", AccountKind::Customer);

    let old = issue("HAL-1", "HAL", 1_000);
    let kept = issue("HAL-2", "HAL", 5_000);
    store.upsert_issues(&[old.clone(), kept.clone()]).unwrap();

    let mut old_comment = comment("c-old", &old.id, &old_author, true, 1_100);
    old_comment.body_text = "extinctword appears only in the old issue".to_owned();
    let mut kept_comment = comment("c-kept", &kept.id, &fresh_author, true, 5_100);
    kept_comment.body_text = "keptword stays searchable after pruning".to_owned();
    store.upsert_comments(&[old_comment, kept_comment]).unwrap();
    store
        .upsert_changelog(&[
            changelog_entry("ch-old", &old.id, Some(&old_author), 1_200),
            changelog_entry("ch-kept", &kept.id, Some(&fresh_author), 5_200),
        ])
        .unwrap();

    // Boundary: updated == cutoff is kept.
    assert_eq!(store.prune_issues_older_than(1_000).unwrap(), 0);
    assert_eq!(store.prune_issues_older_than(3_000).unwrap(), 1);
    assert_eq!(store.prune_issues_older_than(3_000).unwrap(), 0);

    assert_eq!(store.get_issue("HAL-1").unwrap(), None);
    assert_eq!(store.get_issue("HAL-2").unwrap(), Some(kept.clone()));
    assert!(store.list_comments(&old.id, Order::OldestFirst).unwrap().is_empty());
    assert!(store.list_changelog(&old.id, Order::OldestFirst).unwrap().is_empty());
    assert_eq!(store.comment_count(&old.id).unwrap(), 0);
    assert_eq!(store.list_comments(&kept.id, Order::OldestFirst).unwrap().len(), 1);
    assert_eq!(store.list_changelog(&kept.id, Order::OldestFirst).unwrap().len(), 1);
    assert!(store.search_comments("extinctword", 10).unwrap().is_empty());
    assert_eq!(store.search_comments("keptword", 10).unwrap().len(), 1);
    assert_eq!(store.list_issues(&IssueQuery::default()).unwrap().len(), 1);
}

#[test]
fn retention_prunes_worklogs() {
    let store = Store::open_in_memory().unwrap();
    let w1 = worklog("t-1", "id-1", 1_000);
    let w2 = worklog("t-2", "id-2", 2_000);
    let w3 = worklog("t-3", "id-3", 3_000);
    store.upsert_worklogs(&[w1, w2, w3.clone()]).unwrap();

    // started == cutoff is kept.
    assert_eq!(store.prune_worklogs_older_than(1_000).unwrap(), 0);
    assert_eq!(store.prune_worklogs_older_than(2_500).unwrap(), 2);
    assert_eq!(store.prune_worklogs_older_than(2_500).unwrap(), 0);
    assert_eq!(store.list_worklogs(0, 10_000).unwrap(), vec![w3]);
    assert_eq!(store.prune_worklogs_older_than(9_000).unwrap(), 1);
    assert!(store.list_worklogs(0, 10_000).unwrap().is_empty());
}

#[test]
fn retention_prunes_only_orphan_users() {
    let store = Store::open_in_memory().unwrap();
    let assignee = user("acct-assignee", "Asha Rao", AccountKind::Atlassian);
    let reporter = user("acct-reporter", "Halden Logistics", AccountKind::Customer);
    let commenter = user("acct-commenter", "Priya Nair", AccountKind::Atlassian);
    let logger = user("acct-logger", "Lee Okafor", AccountKind::Unknown);
    let orphan = user("acct-orphan", "Bram de Vries", AccountKind::App);
    let old_author = user("acct-old-author", "Old Author", AccountKind::Customer);

    let kept = Issue {
        assignee: Some(assignee.clone()),
        reporter: Some(reporter.clone()),
        ..issue("HAL-1", "HAL", 5_000)
    };
    let old = Issue {
        assignee: Some(orphan.clone()),
        reporter: None,
        updated: 1_000,
        ..issue("HAL-2", "HAL", 1_000)
    };
    store.upsert_issues(&[kept.clone(), old.clone()]).unwrap();
    store
        .upsert_comments(&[
            comment("c-kept", &kept.id, &commenter, true, 5_100),
            comment("c-old", &old.id, &old_author, true, 1_100),
        ])
        .unwrap();
    store
        .upsert_changelog(&[
            changelog_entry("ch-kept", &kept.id, Some(&logger), 5_200),
            changelog_entry("ch-old", &old.id, Some(&old_author), 1_200),
        ])
        .unwrap();

    // Pruning the old issue cascades its comment and changelog, leaving the
    // old author and the old issue's assignee unreferenced.
    assert_eq!(store.prune_issues_older_than(3_000).unwrap(), 1);
    assert_eq!(store.prune_orphan_users().unwrap(), 2); // the old assignee and the old author
    assert_eq!(store.prune_orphan_users().unwrap(), 0);

    // Every reference still resolves with its display name.
    let got = store.get_issue("HAL-1").unwrap().unwrap();
    assert_eq!(got.assignee.as_ref(), Some(&assignee));
    assert_eq!(got.reporter.as_ref(), Some(&reporter));
    assert_eq!(store.list_comments(&kept.id, Order::OldestFirst).unwrap()[0].author, commenter);
    assert_eq!(store.list_changelog(&kept.id, Order::OldestFirst).unwrap()[0].author.as_ref(), Some(&logger));
    assert_eq!(store.last_public_reply(&kept.id).unwrap().unwrap().author, commenter);
}

#[test]
fn reopen_file_database_keeps_data() {
    let db = TempDb::new("reopen");
    let first_issue = issue("HAL-1", "HAL", 1_000);
    let author = user("acct-halden", "Halden Logistics", AccountKind::Customer);
    let comment = comment("c-1", &first_issue.id, &author, true, 1_100);

    {
        let store = Store::open(db.path()).unwrap();
        store.upsert_spaces(&[space("s-hal", "HAL", "Halden Logistics")]).unwrap();
        store.upsert_issues(std::slice::from_ref(&first_issue)).unwrap();
        store.upsert_comments(std::slice::from_ref(&comment)).unwrap();
        store.set_kv("ui", "ticket_activity", &"internal").unwrap();
        store.set_cursor("jira:last_sync", 1_234).unwrap();
    }

    // A raw connection sees WAL mode and every migration applied once.
    {
        let conn = rusqlite::Connection::open(db.path()).unwrap();
        let mode: String = conn.query_row("PRAGMA journal_mode", [], |row| row.get(0)).unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
        let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
        assert_eq!(version, 17);
    }

    {
        let store = Store::open(db.path()).unwrap();
        assert_eq!(store.get_issue("HAL-1").unwrap(), Some(first_issue.clone()));
        assert_eq!(store.list_comments(&first_issue.id, Order::OldestFirst).unwrap(), vec![comment]);
        assert_eq!(store.list_spaces().unwrap().len(), 1);
        assert_eq!(store.get_kv::<String>("ui", "ticket_activity").unwrap(), Some("internal".to_owned()));
        assert_eq!(store.cursor("jira:last_sync").unwrap(), Some(1_234));

        // The reopened database is writable and still has a single migration.
        let second = issue("HAL-2", "HAL", 2_000);
        store.upsert_issues(&[second]).unwrap();
        assert_eq!(store.list_issues(&IssueQuery::default()).unwrap().len(), 2);
    }

    {
        let conn = rusqlite::Connection::open(db.path()).unwrap();
        let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
        assert_eq!(version, 17);
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM issues", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 2);
    }
}

#[test]
fn bulk_upsert_5000_issues_and_list_limit() {
    let store = Store::open_in_memory().unwrap();
    let issues: Vec<Issue> = (0..5_000)
        .map(|i| Issue { updated: 10_000 + i64::from(i), ..issue(&format!("BULK-{i:04}"), "BULK", 0) })
        .collect();
    store.upsert_issues(&issues).unwrap();

    let top = store.list_issues(&IssueQuery { limit: Some(50), ..Default::default() }).unwrap();
    assert_eq!(top.len(), 50);
    assert_eq!(top[0].key, "BULK-4999");
    assert_eq!(top[49].key, "BULK-4950");
    assert!(top.windows(2).all(|w| w[0].updated >= w[1].updated));
    assert_eq!(store.list_issues(&IssueQuery::default()).unwrap().len(), 5_000);
    assert_eq!(store.get_issue("BULK-0000").unwrap(), Some(issues[0].clone()));
    assert_eq!(store.get_issue("BULK-4999").unwrap().as_ref(), issues.last());
}

#[test]
fn concurrent_upserts_from_four_threads() {
    let store = Store::open_in_memory().unwrap();
    let per_thread = 25;
    let threads = 4;

    std::thread::scope(|scope| {
        for t in 0..threads {
            let store = store.clone();
            scope.spawn(move || {
                let author = user("acct-priya", "Priya Nair", AccountKind::Atlassian);
                for i in 0..per_thread {
                    let key = format!("T{t}-{i:02}");
                    let item = issue(&key, "HAL", 10_000 + (t * per_thread + i) as i64);
                    store.upsert_issues(std::slice::from_ref(&item)).unwrap();
                    store
                        .upsert_comments(&[comment(&format!("c-{key}"), &item.id, &author, true, 10_000)])
                        .unwrap();
                    let _ = store.list_issues(&IssueQuery::default()).unwrap();
                    let _ = store.get_issue(&key).unwrap();
                }
                store.set_cursor(&format!("thread-{t}"), t as i64).unwrap();
                store.set_kv("ui", &format!("thread-{t}"), &t).unwrap();
            });
        }
    });

    let all = store.list_issues(&IssueQuery::default()).unwrap();
    assert_eq!(all.len(), threads * per_thread);
    for t in 0..threads {
        assert_eq!(store.cursor(&format!("thread-{t}")).unwrap(), Some(t as i64));
        assert_eq!(store.get_kv::<i64>("ui", &format!("thread-{t}")).unwrap(), Some(t as i64));
        for i in 0..per_thread {
            let key = format!("T{t}-{i:02}");
            let issue = store.get_issue(&key).unwrap().unwrap();
            assert_eq!(issue.key, key);
            assert_eq!(store.list_comments(&issue.id, Order::OldestFirst).unwrap().len(), 1);
        }
    }
    let unique: HashMap<String, usize> = all.iter().fold(HashMap::new(), |mut acc, i| {
        *acc.entry(i.key.clone()).or_default() += 1;
        acc
    });
    assert_eq!(unique.len(), threads * per_thread);
    assert!(unique.values().all(|&n| n == 1));
}

#[test]
fn empty_slice_upserts_are_noops() {
    let store = Store::open_in_memory().unwrap();
    store.upsert_spaces(&[]).unwrap();
    store.upsert_issues(&[]).unwrap();
    store.upsert_comments(&[]).unwrap();
    store.upsert_changelog(&[]).unwrap();
    store.upsert_worklogs(&[]).unwrap();
    assert!(store.list_spaces().unwrap().is_empty());
    assert!(store.list_issues(&IssueQuery::default()).unwrap().is_empty());
}

#[test]
fn fts_rowids_survive_vacuum_after_pruning() {
    let db = TempDb::new("vacuum-fts");
    {
        let store = Store::open(db.path()).unwrap();
        let old = issue("HAL-1", "HAL", 1_000);
        let fresh = issue("HAL-2", "HAL", 5_000);
        store.upsert_issues(&[old.clone(), fresh.clone()]).unwrap();
        let author = user("acct-halden", "Halden Logistics", AccountKind::Customer);
        let mut old1 = comment("c-old-1", &old.id, &author, true, 100);
        old1.body_text = "shipment albatross note on the old issue".to_owned();
        let mut old2 = comment("c-old-2", &old.id, &author, true, 101);
        old2.body_text = "shipment petrel follow-up on the old issue".to_owned();
        let fresh_specs = [
            ("c-fresh-1", "shipment kestrel arrived at the depot"),
            ("c-fresh-2", "shipment osprey left the depot"),
            ("c-fresh-3", "shipment harrier awaiting pickup"),
        ];
        let mut comments = vec![old1, old2];
        for (i, (id, body)) in fresh_specs.iter().enumerate() {
            let mut c = comment(id, &fresh.id, &author, true, 5_100 + i as i64);
            c.body_text = (*body).to_owned();
            comments.push(c);
        }
        store.upsert_comments(&comments).unwrap();

        assert_eq!(store.search_comments("shipment", 10).unwrap().len(), 5);
        assert_eq!(store.prune_issues_older_than(3_000).unwrap(), 1);
    }

    // Compact the file on a fresh connection. VACUUM is allowed to renumber
    // implicit rowids, so the FTS index must key off the stable `seq` column.
    {
        let conn = rusqlite::Connection::open(db.path()).unwrap();
        conn.execute_batch("VACUUM;").unwrap();
    }

    {
        let store = Store::open(db.path()).unwrap();
        assert!(store.search_comments("albatross", 10).unwrap().is_empty());
        assert!(store.search_comments("petrel", 10).unwrap().is_empty());
        let hits = store.search_comments("shipment", 10).unwrap();
        assert_eq!(hits.len(), 3);
        let mut by_id: HashMap<String, String> = HashMap::new();
        for hit in hits {
            assert_eq!(hit.issue_id, "id-HAL-2");
            assert_eq!(hit.issue_key, "HAL-2");
            by_id.insert(hit.comment_id, hit.snippet);
        }
        assert_eq!(by_id.len(), 3);
        for (id, word) in [("c-fresh-1", "kestrel"), ("c-fresh-2", "osprey"), ("c-fresh-3", "harrier")] {
            let snippet = by_id.get(id).unwrap_or_else(|| panic!("missing {id}"));
            assert!(snippet.contains(word), "snippet for {id} was {snippet:?}");
        }
        let kestrel = store.search_comments("kestrel", 10).unwrap();
        assert_eq!(kestrel.len(), 1);
        assert_eq!(kestrel[0].comment_id, "c-fresh-1");
        assert!(kestrel[0].snippet.contains("kestrel"));

        // Updating after VACUUM still keeps the FTS row in sync.
        let mut updated = comment(
            "c-fresh-1",
            "id-HAL-2",
            &user("acct-halden", "Halden Logistics", AccountKind::Customer),
            true,
            5_100,
        );
        updated.body_text = "shipment updated to merlin after the rename".to_owned();
        store.upsert_comments(&[updated]).unwrap();
        assert!(store.search_comments("kestrel", 10).unwrap().is_empty());
        let merlin = store.search_comments("merlin", 10).unwrap();
        assert_eq!(merlin.len(), 1);
        assert_eq!(merlin[0].comment_id, "c-fresh-1");
        assert_eq!(store.search_comments("shipment", 10).unwrap().len(), 3);
    }
}

#[test]
fn upsert_user_preserves_omitted_data_and_updates_provided() {
    let store = Store::open_in_memory().unwrap();
    let full = user("acct-priya", "Priya Nair", AccountKind::Atlassian);
    let mut hal = issue("HAL-1", "HAL", 1_000);
    hal.assignee = Some(full.clone());
    store.upsert_issues(std::slice::from_ref(&hal)).unwrap();

    // Another payload for the same account omits email/avatar and reports an
    // unknown account kind: only the display name changes.
    let stripped = UserRef {
        account_id: "acct-priya".to_owned(),
        display_name: "Priya Renamed".to_owned(),
        kind: AccountKind::Unknown,
        email: None,
        avatar_url: None,
    };
    let mut second = hal.clone();
    second.assignee = Some(stripped);
    second.updated = 2_000;
    store.upsert_issues(&[second]).unwrap();

    let got = store.get_issue("HAL-1").unwrap().unwrap();
    assert_eq!(
        got.assignee,
        Some(UserRef {
            account_id: "acct-priya".to_owned(),
            display_name: "Priya Renamed".to_owned(),
            kind: AccountKind::Atlassian,
            email: Some("acct-priya@halden.example".to_owned()),
            avatar_url: Some("https://avatars.example/acct-priya".to_owned()),
        })
    );

    // A comment payload with only a display name also keeps email/avatar,
    // and updates the display name everywhere the user is read.
    let c1 = comment("c-1", "id-HAL-1", &full, true, 100);
    store.upsert_comments(&[c1]).unwrap();
    let only_name = UserRef {
        account_id: "acct-priya".to_owned(),
        display_name: "Priya N.".to_owned(),
        kind: AccountKind::Unknown,
        email: None,
        avatar_url: None,
    };
    let c2 = comment("c-2", "id-HAL-1", &only_name, true, 200);
    store.upsert_comments(&[c2]).unwrap();
    for c in store.list_comments("id-HAL-1", Order::OldestFirst).unwrap() {
        assert_eq!(c.author.display_name, "Priya N.");
        assert_eq!(c.author.kind, AccountKind::Atlassian);
        assert_eq!(c.author.email.as_deref(), Some("acct-priya@halden.example"));
        assert_eq!(c.author.avatar_url.as_deref(), Some("https://avatars.example/acct-priya"));
    }
    assert_eq!(store.get_issue("HAL-1").unwrap().unwrap().assignee.unwrap().display_name, "Priya N.");

    // Providing new values updates kind, email and avatar as well.
    let updated = UserRef {
        account_id: "acct-priya".to_owned(),
        display_name: "Priya Final".to_owned(),
        kind: AccountKind::Customer,
        email: Some("priya.final@halden.example".to_owned()),
        avatar_url: Some("https://avatars.example/p-final".to_owned()),
    };
    let mut third = hal.clone();
    third.assignee = Some(updated.clone());
    third.updated = 3_000;
    store.upsert_issues(&[third]).unwrap();
    let got = store.get_issue("HAL-1").unwrap().unwrap();
    assert_eq!(got.assignee, Some(updated.clone()));
    for c in store.list_comments("id-HAL-1", Order::OldestFirst).unwrap() {
        assert_eq!(c.author, updated);
    }
}

#[test]
fn issue_type_migration_adds_columns_and_round_trips() {
    let db = TempDb::new("issue-type");
    let store = Store::open(db.path()).unwrap();
    {
        let conn = rusqlite::Connection::open(db.path()).unwrap();
        let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
        assert_eq!(version, 17);
        let mut stmt = conn.prepare("PRAGMA table_info(issues)").unwrap();
        let columns: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .map(std::result::Result::unwrap)
            .collect();
        for column in ["issue_type", "issue_type_level"] {
            assert!(columns.iter().any(|c| c == column), "missing {column}");
        }
    }

    // Older cached rows have no issue type; new rows keep the name and level.
    let mut legacy = bare_issue("HAL-1", "HAL", 1_000);
    store.upsert_issues(std::slice::from_ref(&legacy)).unwrap();
    assert_eq!(store.get_issue("HAL-1").unwrap().unwrap().issue_type, None);

    let mut epic = issue("INT-6", "INT", 2_000);
    epic.issue_type = Some(IssueType { name: "Epic".to_owned(), hierarchy_level: 1 });
    let mut subtask = issue("INT-24", "INT", 3_000);
    subtask.issue_type = Some(IssueType { name: "Sub-task".to_owned(), hierarchy_level: -1 });
    store.upsert_issues(&[epic.clone(), subtask.clone()]).unwrap();
    assert_eq!(store.get_issue("INT-6").unwrap().unwrap().issue_type, epic.issue_type);
    assert_eq!(store.get_issue("INT-24").unwrap().unwrap().issue_type, subtask.issue_type);

    // Updates replace the cached type.
    legacy.issue_type = Some(IssueType { name: "Task".to_owned(), hierarchy_level: 0 });
    legacy.updated = 1_500;
    store.upsert_issues(std::slice::from_ref(&legacy)).unwrap();
    assert_eq!(store.get_issue("HAL-1").unwrap().unwrap().issue_type, legacy.issue_type);
}

#[test]
fn space_colour_migration_caches_logo_and_keeps_override_separate() {
    let db = TempDb::new("space-colours");
    let store = Store::open(db.path()).unwrap();
    // Migration 0006 added the logo cache columns next to the user override.
    {
        let conn = rusqlite::Connection::open(db.path()).unwrap();
        let mut stmt = conn.prepare("PRAGMA table_info(spaces)").unwrap();
        let columns: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .map(std::result::Result::unwrap)
            .collect();
        for column in ["colour", "logo_colour", "logo_avatar_url"] {
            assert!(columns.iter().any(|c| c == column), "missing {column}");
        }
    }

    let mut hal = space("s-hal", "HAL", "Halden Logistics");
    hal.colour = None;
    let first_url = "https://avatars.example/space/HAL?v=1".to_owned();
    hal.avatar_url = Some(first_url.clone());
    store.upsert_spaces(std::slice::from_ref(&hal)).unwrap();
    assert_eq!(store.list_spaces().unwrap()[0].colour, None);
    assert_eq!(
        store.pending_space_logos().unwrap(),
        vec![quay_store::PendingSpaceLogo { key: "HAL".into(), avatar_url: first_url.clone() }]
    );

    // Extracting the logo caches the colour with the URL it came from.
    assert!(store.set_space_logo_colour("HAL", &first_url, Some("#2e7dbd")).unwrap());
    assert_eq!(store.list_spaces().unwrap()[0].colour.as_deref(), Some("#2e7dbd"));
    assert!(store.pending_space_logos().unwrap().is_empty());
    let state = store.list_space_colour_states().unwrap().remove(0);
    assert_eq!(state.current_logo_colour(), Some("#2e7dbd"));

    // A custom override wins, and clearing it restores the cached logo colour.
    store.set_space_colour("HAL", Some("#123456")).unwrap();
    assert_eq!(store.list_spaces().unwrap()[0].colour.as_deref(), Some("#123456"));
    assert_eq!(store.list_space_colour_states().unwrap()[0].override_colour.as_deref(), Some("#123456"));
    assert_eq!(store.list_space_colour_states().unwrap()[0].current_logo_colour(), Some("#2e7dbd"));
    store.set_space_colour("HAL", None).unwrap();
    assert_eq!(store.list_spaces().unwrap()[0].colour.as_deref(), Some("#2e7dbd"));

    // Changing the avatar URL clears the old cache and queues the new logo.
    let second_url = "https://avatars.example/space/HAL?v=2".to_owned();
    let mut resynced = hal.clone();
    resynced.avatar_url = Some(second_url.clone());
    resynced.colour = None;
    store.upsert_spaces(&[resynced]).unwrap();
    assert_eq!(store.list_spaces().unwrap()[0].colour, None);
    assert_eq!(store.pending_space_logos().unwrap()[0].avatar_url, second_url);
    // A late result for the old URL doesn't overwrite the pending new one.
    assert!(!store.set_space_logo_colour("HAL", &first_url, Some("#111111")).unwrap());
    assert_eq!(store.list_spaces().unwrap()[0].colour, None);
    assert!(store.set_space_logo_colour("HAL", &second_url, Some("#b23a6f")).unwrap());
    assert_eq!(store.list_spaces().unwrap()[0].colour.as_deref(), Some("#b23a6f"));
    assert!(store.pending_space_logos().unwrap().is_empty());

    // A logo with no usable colour is processed as None (fallback), not retried.
    assert!(store.set_space_logo_colour("HAL", &second_url, None).unwrap());
    assert_eq!(store.list_spaces().unwrap()[0].colour, None);
    assert!(store.pending_space_logos().unwrap().is_empty());
    assert_eq!(store.list_space_colour_states().unwrap()[0].current_logo_colour(), None);

    // Re-syncing the same URL keeps the processed state.
    let mut resynced = hal.clone();
    resynced.avatar_url = Some(second_url.clone());
    store.upsert_spaces(&[resynced]).unwrap();
    assert!(store.pending_space_logos().unwrap().is_empty());
    assert!(!store.set_space_logo_colour("NOPE", &second_url, Some("#123456")).unwrap());
}

#[test]
fn spaces_processed_before_logo_images_fetch_their_image_once() {
    let db = TempDb::new("space-logo-upgrade");
    let store = Store::open(db.path()).unwrap();
    let mut hal = space("s-hal", "HAL", "Halden Logistics");
    hal.colour = None;
    let url = "https://avatars.example/space/HAL?v=1".to_owned();
    hal.avatar_url = Some(url.clone());
    store.upsert_spaces(std::slice::from_ref(&hal)).unwrap();
    assert!(store.set_space_logo_colour("HAL", &url, Some("#2e7dbd")).unwrap());
    assert!(store.pending_space_logos().unwrap().is_empty());

    // A row as an older build left it: colour extracted, no image checked yet.
    rusqlite::Connection::open(db.path())
        .unwrap()
        .execute("UPDATE spaces SET logo_image_avatar_url = NULL WHERE key = 'HAL'", [])
        .unwrap();
    let pending = store.pending_space_logos().unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].avatar_url, url);
    // The colour still applies while the image is fetched.
    assert_eq!(store.list_space_colour_states().unwrap()[0].current_logo_colour(), Some("#2e7dbd"));

    // Once checked, even with no usable image, it isn't fetched again.
    assert!(store.set_space_logo("HAL", &url, Some("#2e7dbd"), None).unwrap());
    assert!(store.pending_space_logos().unwrap().is_empty());
}

#[test]
fn space_logo_image_migration_caches_image_and_clears_on_url_change() {
    let db = TempDb::new("space-logo-image");
    let store = Store::open(db.path()).unwrap();
    {
        let conn = rusqlite::Connection::open(db.path()).unwrap();
        let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
        assert_eq!(version, 17);
        let mut stmt = conn.prepare("PRAGMA table_info(spaces)").unwrap();
        let columns: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .map(std::result::Result::unwrap)
            .collect();
        for column in ["logo_image", "logo_image_type", "logo_image_avatar_url"] {
            assert!(columns.iter().any(|c| c == column), "missing {column}");
        }
    }

    let mut hal = space("s-hal", "HAL", "Halden Logistics");
    hal.colour = None;
    let first_url = "https://avatars.example/space/HAL?v=1".to_owned();
    hal.avatar_url = Some(first_url.clone());
    store.upsert_spaces(std::slice::from_ref(&hal)).unwrap();
    let png = [0x89_u8, 0x50, 0x4e, 0x47];
    assert!(store.set_space_logo("HAL", &first_url, Some("#2e7dbd"), Some((&png, "image/png"))).unwrap());
    let logos = store.list_space_logos().unwrap();
    assert_eq!(logos.len(), 1);
    assert_eq!(logos[0].key, "HAL");
    assert_eq!(logos[0].bytes, png);
    assert_eq!(logos[0].content_type, "image/png");
    assert!(store.pending_space_logos().unwrap().is_empty());

    // A late result for an old URL is ignored and does not change the image.
    let stale = [1_u8, 2, 3];
    assert!(
        !store
            .set_space_logo("HAL", "https://avatars.example/space/HAL?v=0", None, Some((&stale, "image/png")))
            .unwrap()
    );
    assert_eq!(store.list_space_logos().unwrap()[0].bytes, png);

    // Changing the URL clears both colour and image until the new logo is fetched.
    let second_url = "https://avatars.example/space/HAL?v=2".to_owned();
    let mut resynced = hal.clone();
    resynced.avatar_url = Some(second_url.clone());
    store.upsert_spaces(&[resynced]).unwrap();
    assert!(store.list_space_logos().unwrap().is_empty());
    assert_eq!(store.pending_space_logos().unwrap()[0].avatar_url, second_url);

    // A failed or disallowed image still marks the URL processed, with no image.
    assert!(store.set_space_logo("HAL", &second_url, Some("#b23a6f"), None).unwrap());
    assert!(store.list_space_logos().unwrap().is_empty());
    assert!(store.pending_space_logos().unwrap().is_empty());

    // Re-syncing the same URL keeps the cached result.
    let svg = br##"<svg xmlns="http://www.w3.org/2000/svg"/>"##;
    assert!(store.set_space_logo("HAL", &second_url, Some("#b23a6f"), Some((svg, "image/svg+xml"))).unwrap());
    let mut resynced = hal.clone();
    resynced.avatar_url = Some(second_url.clone());
    store.upsert_spaces(&[resynced]).unwrap();
    let logos = store.list_space_logos().unwrap();
    assert_eq!(logos.len(), 1);
    assert_eq!(logos[0].bytes, svg);
    assert_eq!(logos[0].content_type, "image/svg+xml");
}

#[test]
fn spaces_upsert_preserves_colour_and_clears_via_setter() {
    let store = Store::open_in_memory().unwrap();
    let original = space("s-hal", "HAL", "Halden Logistics");
    assert_eq!(original.colour.as_deref(), Some("#4a7c59"));
    store.upsert_spaces(std::slice::from_ref(&original)).unwrap();

    // A resync from Jira never includes a colour.
    let mut resynced = original.clone();
    resynced.name = "Halden Logistics EMEA".to_owned();
    resynced.colour = None;
    resynced.avatar_url = None;
    store.upsert_spaces(&[resynced]).unwrap();
    let listed = store.list_spaces().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].name, "Halden Logistics EMEA");
    assert_eq!(listed[0].colour.as_deref(), Some("#4a7c59"));
    assert_eq!(listed[0].avatar_url, None);

    // Clearing is still done through set_space_colour.
    store.set_space_colour("HAL", None).unwrap();
    let listed = store.list_spaces().unwrap();
    assert_eq!(listed[0].colour, None);
    assert_eq!(listed[0].name, "Halden Logistics EMEA");

    // Re-upserting with None after clearing keeps it cleared.
    let mut again = listed[0].clone();
    again.name = "Halden Logistics EMEA 2".to_owned();
    again.colour = None;
    store.upsert_spaces(&[again]).unwrap();
    let listed = store.list_spaces().unwrap();
    assert_eq!(listed[0].name, "Halden Logistics EMEA 2");
    assert_eq!(listed[0].colour, None);
}

#[test]
fn retention_indexes_exist_and_are_used() {
    let db = TempDb::new("indexes");
    {
        let store = Store::open(db.path()).unwrap();
        store.upsert_issues(&[issue("HAL-1", "HAL", 1_000)]).unwrap();
    }
    let conn = rusqlite::Connection::open(db.path()).unwrap();
    let indexes = [
        ("comments", "comments_author", "author_id"),
        ("changelog", "changelog_author", "author_id"),
        ("issues", "issues_reporter", "reporter_id"),
    ];
    for (table, index, column) in indexes {
        let found: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND tbl_name = ?1 AND name = ?2",
                rusqlite::params![table, index],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(found, 1, "{index} missing");

        let mut stmt = conn.prepare(&format!("PRAGMA index_info('{index}')")).unwrap();
        let cols: Vec<String> =
            stmt.query_map([], |row| row.get::<_, String>(2)).unwrap().map(|r| r.unwrap()).collect();
        assert_eq!(cols, vec![column.to_owned()], "{index} columns");

        // The lookup used by prune_orphan_users should plan to use the index.
        let probe = format!("SELECT 1 FROM {table} WHERE {column} = 'acct-x'");
        let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {probe}")).unwrap();
        let details: Vec<String> =
            stmt.query_map([], |row| row.get::<_, String>(3)).unwrap().map(|r| r.unwrap()).collect();
        assert!(details.iter().any(|d| d.contains(index)), "plan for {table}.{column} was {details:?}");
    }
}

#[test]
fn query_membership_replaces_and_filters() {
    let store = quay_store::Store::open_in_memory().unwrap();
    let issues: Vec<_> = (1..=4).map(|n| common::issue(&format!("HAL-{n}"), "HAL", n)).collect();
    store.upsert_issues(&issues).unwrap();
    let ids = |v: &[&str]| {
        v.iter().map(|k| issues.iter().find(|i| i.key == *k).unwrap().id.clone()).collect::<Vec<_>>()
    };

    assert_eq!(store.query_synced_at("project = HAL").unwrap(), None);
    store.set_query_members("project = HAL", &ids(&["HAL-1", "HAL-2", "HAL-3"]), 100).unwrap();
    store.set_query_members("assignee = currentUser()", &ids(&["HAL-4"]), 100).unwrap();
    assert_eq!(store.query_synced_at("project = HAL").unwrap(), Some(100));
    assert_eq!(store.query_member_count("project = HAL").unwrap(), 3);

    // Replaced wholesale; unknown ids are skipped.
    let mut next = ids(&["HAL-2"]);
    next.push("not-cached".into());
    store.set_query_members("project = HAL", &next, 200).unwrap();
    let q = quay_store::IssueQuery { member_of: Some("project = HAL".into()), ..Default::default() };
    let keys: Vec<_> = store.list_issues(&q).unwrap().into_iter().map(|i| i.key).collect();
    assert_eq!(keys, ["HAL-2"]);

    let by_id = quay_store::IssueQuery { ids: ids(&["HAL-1", "HAL-4"]), ..Default::default() };
    assert_eq!(store.list_issues(&by_id).unwrap().len(), 2);

    let times = store.updated_times(&ids(&["HAL-1", "HAL-3"])).unwrap();
    assert_eq!(times.len(), 2);

    store.retain_queries(&["assignee = currentUser()".into()]).unwrap();
    assert_eq!(store.query_member_count("project = HAL").unwrap(), 0);
    assert_eq!(store.query_synced_at("project = HAL").unwrap(), None);
    assert_eq!(store.query_member_count("assignee = currentUser()").unwrap(), 1);

    // Pruning an issue removes its memberships.
    store.prune_issues_older_than(i64::MAX).unwrap();
    assert_eq!(store.query_member_count("assignee = currentUser()").unwrap(), 0);
}

#[test]
fn clear_synced_data_keeps_settings() {
    let store = quay_store::Store::open_in_memory().unwrap();
    let i = common::issue("HAL-1", "HAL", 1);
    store.upsert_issues(std::slice::from_ref(&i)).unwrap();
    store.set_ticket_fetched_at(&i.id, 1234).unwrap();
    store.set_query_members("project = HAL", std::slice::from_ref(&i.id), 1).unwrap();
    store.set_kv("ui", "dashboards", &vec!["kept"]).unwrap();
    store.clear_synced_data().unwrap();
    assert!(store.list_issues(&quay_store::IssueQuery::default()).unwrap().is_empty());
    assert_eq!(store.ticket_fetched_at(&i.id).unwrap(), None);
    assert_eq!(store.query_synced_at("project = HAL").unwrap(), None);
    assert!(store.search_comments("anything", 10).unwrap().is_empty());
    assert_eq!(store.get_kv::<Vec<String>>("ui", "dashboards").unwrap(), Some(vec!["kept".to_owned()]));
}

#[test]
fn integration_items_clear_per_source_and_google_tasks_round_trip() {
    use quay_core::{ExternalItem, ExternalKind, ExternalSource, GoogleTask, GoogleTaskList};

    let store = quay_store::Store::open_in_memory().unwrap();
    let item = |id: &str, source: ExternalSource, at: i64| ExternalItem {
        id: id.into(),
        source,
        kind: if source == ExternalSource::Calendar { ExternalKind::Event } else { ExternalKind::Commit },
        title: id.into(),
        repo: None,
        url: None,
        at,
        end: None,
        all_day: false,
        detail: None,
        location: None,
        calendar: None,
        number: None,
    };
    let github = vec![("2026-12-17".to_owned(), item("gh-1", ExternalSource::Github, 100))];
    let calendar = vec![("2026-12-17".to_owned(), item("cal-1", ExternalSource::Calendar, 200))];
    store.replace_external_items("github", "2026-12-04", "2026-12-18", &github).unwrap();
    store.replace_external_items("calendar", "2026-12-04", "2026-12-18", &calendar).unwrap();
    assert_eq!(store.external_items("github", "2026-12-14", "2026-12-18").unwrap().len(), 1);
    assert_eq!(store.external_items("calendar", "2026-12-14", "2026-12-18").unwrap().len(), 1);

    // Disconnecting GitHub clears only GitHub's rows.
    store.clear_external_items("github").unwrap();
    assert!(store.external_items("github", "2026-12-14", "2026-12-18").unwrap().is_empty());
    assert_eq!(store.external_items("calendar", "2026-12-14", "2026-12-18").unwrap().len(), 1);

    store
        .replace_google_task_lists(&[GoogleTaskList { id: "list-1".into(), title: "My tasks".into() }])
        .unwrap();
    let task = GoogleTask {
        id: "t1".into(),
        list_id: "list-1".into(),
        title: "Send report".into(),
        notes: Some("Notes".into()),
        due: Some(1000),
        completed: false,
        updated: 50,
        web_view_link: Some("https://tasks.google.com/task/t1".into()),
    };
    store.replace_google_tasks("list-1", std::slice::from_ref(&task)).unwrap();
    assert_eq!(store.google_task_lists().unwrap().len(), 1);
    assert_eq!(store.google_tasks("list-1").unwrap(), vec![task.clone()]);
    let updated = store.set_google_task_completed("list-1", "t1", true).unwrap().unwrap();
    assert!(updated.completed);
    assert!(store.google_tasks("list-1").unwrap()[0].completed);
    store.clear_google_tasks().unwrap();
    assert!(store.google_task_lists().unwrap().is_empty());
    assert!(store.google_tasks("list-1").unwrap().is_empty());
}

#[test]
fn attachments_round_trip_and_replace_per_issue() {
    use quay_core::Attachment;

    let store = quay_store::Store::open_in_memory().unwrap();
    let a = common::issue("HAL-1", "HAL", 1);
    let b = common::issue("HAL-2", "HAL", 2);
    store.upsert_issues(&[a.clone(), b.clone()]).unwrap();
    let first = Attachment {
        id: "9001".into(),
        filename: "depot-map.png".into(),
        mime_type: "image/png".into(),
        size: 86_016,
        created: 1_000,
    };
    let later = Attachment {
        id: "9002".into(),
        filename: "depot-map.png".into(),
        mime_type: "image/png".into(),
        size: 120_000,
        created: 2_000,
    };
    let other = Attachment {
        id: "9003".into(),
        filename: "notes.pdf".into(),
        mime_type: "application/pdf".into(),
        size: 4_096,
        created: 500,
    };
    store.replace_attachments(&a.id, &[later.clone(), first.clone()]).unwrap();
    store.replace_attachments(&b.id, std::slice::from_ref(&other)).unwrap();
    // Oldest first.
    assert_eq!(store.list_attachments(&a.id).unwrap(), vec![first.clone(), later.clone()]);
    assert_eq!(store.list_attachments(&b.id).unwrap(), vec![other.clone()]);
    assert_eq!(store.attachment("9001").unwrap(), Some(first.clone()));
    assert_eq!(store.attachment("no-such").unwrap(), None);

    // Refreshing replaces the list and drops removed attachments.
    store.replace_attachments(&a.id, std::slice::from_ref(&later)).unwrap();
    assert_eq!(store.list_attachments(&a.id).unwrap(), vec![later.clone()]);
    assert_eq!(store.attachment("9001").unwrap(), None);
    // Other issues keep theirs.
    assert_eq!(store.attachment("9003").unwrap(), Some(other));

    // Deleting the issue (via clearing synced data) removes its attachments.
    store.clear_synced_data().unwrap();
    assert!(store.attachment("9002").unwrap().is_none());
}

#[test]
fn jump_search_matches_keys_titles_and_spaces_with_ticket_priority() {
    let store = Store::open_in_memory().unwrap();

    let spaces: Vec<quay_core::Space> = vec![
        space("s-hal", "HAL", "Halden Logistics"),
        space("s-brt", "BRT", "Brightwell Foods"),
        space("s-mfc", "MFC", "Marlow & Finch"),
    ];
    store.upsert_spaces(&spaces).unwrap();

    let mut exact = issue("HAL-100", "HAL", 100);
    exact.summary = "Scanner logs".to_owned();
    let mut prefix = issue("HAL-101", "HAL", 200);
    prefix.summary = "Scanner follow-up".to_owned();
    let mut title = issue("BRT-50", "BRT", 300);
    title.summary = "Halden account weekly sync".to_owned();
    let mut bare = issue("MFC-482", "MFC", 400);
    bare.summary = "Refund export".to_owned();
    store.upsert_issues(&[exact, prefix, title, bare]).unwrap();

    let key = store.search_jump("hal-1", None, 8, 4).unwrap();
    let keys: Vec<&str> = key.tickets.iter().map(|ticket| ticket.key.as_str()).collect();
    assert_eq!(keys, vec!["HAL-101", "HAL-100"]);
    let exact_key = store.search_jump("HAL-100", None, 8, 4).unwrap();
    assert_eq!(exact_key.tickets[0].key, "HAL-100");
    assert_eq!(exact_key.tickets[0].summary, "Scanner logs");

    let hal = store.search_jump("hal", None, 8, 4).unwrap();
    let keys: Vec<&str> = hal.tickets.iter().map(|ticket| ticket.key.as_str()).collect();
    assert_eq!(keys, vec!["HAL-101", "HAL-100", "BRT-50"]);
    assert_eq!(hal.spaces.len(), 1);
    assert_eq!(hal.spaces[0].key, "HAL");

    let title_word = store.search_jump("weekly", None, 8, 4).unwrap();
    assert_eq!(title_word.tickets.len(), 1);
    assert_eq!(title_word.tickets[0].key, "BRT-50");

    let bare_match = store.search_jump("482", None, 8, 4).unwrap();
    assert_eq!(bare_match.tickets.len(), 1);
    assert_eq!(bare_match.tickets[0].key, "MFC-482");

    let empty = store.search_jump("   ", None, 8, 4).unwrap();
    assert_eq!(empty, quay_store::JumpResults::default());
}

#[test]
fn jump_search_escapes_wildcards_quotes_and_nul() {
    let store = Store::open_in_memory().unwrap();
    let spaces: Vec<quay_core::Space> = vec![
        space("s-hal", "HAL", "Halden Logistics"),
        space("s-brt", "BRT", "Brightwell Foods"),
        bare_space("s-ops", "OPS", "Ops_% Team"),
    ];
    store.upsert_spaces(&spaces).unwrap();
    let mut literal_percent = issue("HAL-1", "HAL", 500);
    literal_percent.summary = "Progress is 100% ready".to_owned();
    let mut literal_underscore = issue("HAL-2", "HAL", 400);
    literal_underscore.summary = "Depot_code is foo_bar".to_owned();
    let mut quote_title = issue("BRT-3", "BRT", 300);
    quote_title.summary = "Client's \"quoted\" report".to_owned();
    let normal = issue("HAL-4", "HAL", 200);
    store.upsert_issues(&[literal_percent, literal_underscore, quote_title, normal]).unwrap();

    let percent = store.search_jump("%", None, 8, 4).unwrap();
    assert_eq!(percent.tickets.len(), 1);
    assert_eq!(percent.tickets[0].key, "HAL-1");
    assert_eq!(percent.spaces.len(), 1);
    assert_eq!(percent.spaces[0].key, "OPS");

    let underscore = store.search_jump("_", None, 8, 4).unwrap();
    assert_eq!(underscore.tickets.len(), 1);
    assert_eq!(underscore.tickets[0].key, "HAL-2");

    let literal_percent_term = store.search_jump("100%", None, 8, 4).unwrap();
    assert_eq!(literal_percent_term.tickets.len(), 1);
    assert_eq!(literal_percent_term.tickets[0].key, "HAL-1");
    let literal_underscore_term = store.search_jump("foo_", None, 8, 4).unwrap();
    assert_eq!(literal_underscore_term.tickets.len(), 1);
    assert_eq!(literal_underscore_term.tickets[0].key, "HAL-2");
    assert!(store.search_jump("%_foo", None, 8, 4).unwrap().tickets.is_empty());

    let quoted = store.search_jump("client's \"quoted\"", None, 8, 4).unwrap();
    assert_eq!(quoted.tickets.len(), 1);
    assert_eq!(quoted.tickets[0].key, "BRT-3");
    for input in ["' OR 1=1 --", "\" OR \"\"=\"", "\\", "'); DROP TABLE issues; --", "%' OR 1=1 --", "_%'"] {
        let result = store.search_jump(input, None, 8, 4).unwrap();
        assert!(result.tickets.is_empty(), "{input:?} matched tickets");
        assert!(result.spaces.is_empty(), "{input:?} matched spaces");
    }
    let nul = store.search_jump("missing\0term", None, 8, 4).unwrap();
    assert!(nul.tickets.is_empty());
    assert!(store.search_jump("\0", None, 8, 4).unwrap().tickets.is_empty());
    let nul_inside = store.search_jump("foo\0bar_c", None, 8, 4).unwrap();
    assert!(nul_inside.tickets.is_empty(), "NUL becomes a space, not a wildcard");
}

fn seen_ticket(
    key: &str,
    summary: &str,
    status: quay_core::Status,
    space_key: &str,
    updated: i64,
) -> JumpTicket {
    JumpTicket {
        key: key.to_owned(),
        summary: summary.to_owned(),
        status,
        space_key: space_key.to_owned(),
        updated,
    }
}

#[test]
fn jump_search_unions_seen_tickets_and_issues_win() {
    let store = Store::open_in_memory().unwrap();
    store
        .upsert_spaces(&[
            space("s-hal", "HAL", "Halden Logistics"),
            space("s-brt", "BRT", "Brightwell Foods"),
        ])
        .unwrap();
    let mut cached = issue("HAL-1", "HAL", 500);
    cached.summary = "Cached scanner title".to_owned();
    cached.status = status("2", "In progress", StatusCategory::InProgress);
    store.upsert_issues(&[cached]).unwrap();

    store
        .record_jump_seen(
            &[
                seen_ticket(
                    "HAL-1",
                    "Seen scanner title",
                    status("6", "Done", StatusCategory::Done),
                    "BRT",
                    999,
                ),
                seen_ticket(
                    "HAL-120",
                    "Borrowdale pallet tracker stuck after depot tablet update",
                    status("1", "Open", StatusCategory::ToDo),
                    "HAL",
                    400,
                ),
                seen_ticket(
                    "BRT-5",
                    "Okapi Studio invoice template missing",
                    status("1", "Open", StatusCategory::ToDo),
                    "BRT",
                    300,
                ),
            ],
            1_000,
        )
        .unwrap();

    // A key in both tables uses the issues row only.
    let cached_hit = store.search_jump("cached", None, 8, 4).unwrap();
    assert_eq!(cached_hit.tickets.len(), 1);
    assert_eq!(cached_hit.tickets[0].key, "HAL-1");
    assert_eq!(cached_hit.tickets[0].summary, "Cached scanner title");
    assert_eq!(cached_hit.tickets[0].status.name, "In progress");
    let stale_seen = store.search_jump("Seen scanner", None, 8, 4).unwrap();
    assert!(stale_seen.tickets.is_empty(), "the issues row wins over the seen row");
    let by_key = store.search_jump("hal-1", None, 8, 4).unwrap();
    assert_eq!(by_key.tickets.iter().filter(|ticket| ticket.key == "HAL-1").count(), 1);
    assert_eq!(by_key.tickets[0].summary, "Cached scanner title");

    // Seen-only rows are found by exact key and by title words.
    let seen_key = store.search_jump("hal-120", None, 8, 4).unwrap();
    assert_eq!(seen_key.tickets.len(), 1);
    assert_eq!(seen_key.tickets[0].key, "HAL-120");
    assert!(seen_key.tickets[0].summary.starts_with("Borrowdale"));
    assert_eq!(seen_key.tickets[0].space_key, "HAL");
    let seen_title = store.search_jump("borrowdale depot", None, 8, 4).unwrap();
    assert_eq!(seen_title.tickets.len(), 1);
    assert_eq!(seen_title.tickets[0].key, "HAL-120");
    let okapi = store.search_jump("okapi invoice", None, 8, 4).unwrap();
    assert_eq!(okapi.tickets.len(), 1);
    assert_eq!(okapi.tickets[0].key, "BRT-5");

    // Re-seeing a key updates its summary and seen time.
    store
        .record_jump_seen(
            &[seen_ticket(
                "HAL-120",
                "Borrowdale revised list title",
                status("2", "In progress", StatusCategory::InProgress),
                "HAL",
                450,
            )],
            2_000,
        )
        .unwrap();
    let revised = store.search_jump("revised list", None, 8, 4).unwrap();
    assert_eq!(revised.tickets.len(), 1);
    assert_eq!(revised.tickets[0].key, "HAL-120");
    assert_eq!(revised.tickets[0].status.name, "In progress");
}

#[test]
fn jump_seen_index_keeps_newest_5000_rows() {
    let store = Store::open_in_memory().unwrap();
    let old: Vec<JumpTicket> = (0..10)
        .map(|index| {
            seen_ticket(
                &format!("OLD-{index}"),
                "Old list ticket",
                status("1", "Open", StatusCategory::ToDo),
                "OLD",
                100 + index,
            )
        })
        .collect();
    store.record_jump_seen(&old, 1).unwrap();
    let new: Vec<JumpTicket> = (0..5_000)
        .map(|index| {
            seen_ticket(
                &format!("NEW-{index:04}"),
                "New list ticket",
                status("1", "Open", StatusCategory::ToDo),
                "NEW",
                1_000 + index,
            )
        })
        .collect();
    store.record_jump_seen(&new, 2).unwrap();

    let oldest = store.search_jump("OLD-0", None, 8, 4).unwrap();
    assert!(oldest.tickets.is_empty(), "the 5,000 bound prunes the oldest seen_at rows");
    let last_old = store.search_jump("old-9", None, 8, 4).unwrap();
    assert!(last_old.tickets.is_empty());
    let kept = store.search_jump("NEW-4999", None, 8, 4).unwrap();
    assert_eq!(kept.tickets.len(), 1);
    assert_eq!(kept.tickets[0].key, "NEW-4999");
    let first_new = store.search_jump("new-0000", None, 8, 4).unwrap();
    assert_eq!(first_new.tickets.len(), 1);

    // A newer row displaces another old row, still keeping 5,000.
    store
        .record_jump_seen(
            &[seen_ticket(
                "FRESH-1",
                "Fresh seen ticket",
                status("1", "Open", StatusCategory::ToDo),
                "FRESH",
                3_000,
            )],
            3,
        )
        .unwrap();
    assert_eq!(store.search_jump("fresh-1", None, 8, 4).unwrap().tickets.len(), 1);
    assert!(store.search_jump("old-0", None, 8, 4).unwrap().tickets.is_empty());
}

#[test]
fn clearing_synced_data_and_retention_clear_jump_seen() {
    let store = Store::open_in_memory().unwrap();
    store
        .record_jump_seen(
            &[
                seen_ticket(
                    "HAL-10",
                    "Seen before disconnect",
                    status("1", "Open", StatusCategory::ToDo),
                    "HAL",
                    1_000,
                ),
                seen_ticket(
                    "HAL-11",
                    "Newer seen before disconnect",
                    status("1", "Open", StatusCategory::ToDo),
                    "HAL",
                    5_000,
                ),
            ],
            1_000,
        )
        .unwrap();
    assert_eq!(store.search_jump("HAL-10", None, 8, 4).unwrap().tickets.len(), 1);
    store.clear_synced_data().unwrap();
    assert!(store.search_jump("HAL-10", None, 8, 4).unwrap().tickets.is_empty());
    assert!(store.search_jump("HAL-11", None, 8, 4).unwrap().tickets.is_empty());

    store
        .record_jump_seen(
            &[
                seen_ticket(
                    "HAL-20",
                    "Old retained ticket",
                    status("1", "Open", StatusCategory::ToDo),
                    "HAL",
                    1_000,
                ),
                seen_ticket(
                    "HAL-21",
                    "Fresh retained ticket",
                    status("1", "Open", StatusCategory::ToDo),
                    "HAL",
                    5_000,
                ),
            ],
            1_000,
        )
        .unwrap();
    store.prune_issues_older_than(3_000).unwrap();
    assert!(store.search_jump("HAL-20", None, 8, 4).unwrap().tickets.is_empty());
    assert_eq!(store.search_jump("HAL-21", None, 8, 4).unwrap().tickets.len(), 1);
}
