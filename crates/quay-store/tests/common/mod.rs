#![allow(dead_code, clippy::unwrap_used, clippy::expect_used)]

use quay_core::{
    AccountKind, ChangeItem, ChangelogEntry, Comment, Issue, Priority, Space, Status, StatusCategory,
    UserRef, Worklog,
};

pub fn user(account_id: &str, display_name: &str, kind: AccountKind) -> UserRef {
    UserRef {
        account_id: account_id.to_owned(),
        display_name: display_name.to_owned(),
        kind,
        email: Some(format!("{account_id}@halden.example")),
        avatar_url: Some(format!("https://avatars.example/{account_id}")),
    }
}

pub fn user_without_contact(account_id: &str, display_name: &str, kind: AccountKind) -> UserRef {
    UserRef {
        account_id: account_id.to_owned(),
        display_name: display_name.to_owned(),
        kind,
        email: None,
        avatar_url: None,
    }
}

pub fn space(id: &str, key: &str, name: &str) -> Space {
    Space {
        id: id.to_owned(),
        key: key.to_owned(),
        name: name.to_owned(),
        avatar_url: Some(format!("https://avatars.example/space/{key}")),
        colour: Some("#4a7c59".to_owned()),
        service_desk_id: Some(format!("sd-{key}")),
    }
}

pub fn bare_space(id: &str, key: &str, name: &str) -> Space {
    Space {
        id: id.to_owned(),
        key: key.to_owned(),
        name: name.to_owned(),
        avatar_url: None,
        colour: None,
        service_desk_id: None,
    }
}

pub fn status(id: &str, name: &str, category: StatusCategory) -> Status {
    Status { id: id.to_owned(), name: name.to_owned(), category }
}

/// A fully populated issue with a deterministic id derived from its key.
pub fn issue(key: &str, space_key: &str, updated: i64) -> Issue {
    Issue {
        id: format!("id-{key}"),
        key: key.to_owned(),
        space_key: space_key.to_owned(),
        summary: format!("Investigate shipment delay for {key}"),
        status: status("10", "Open", StatusCategory::ToDo),
        priority: Some(Priority { id: "2".to_owned(), name: "High".to_owned() }),
        assignee: Some(user("acct-priya", "Priya Nair", AccountKind::Atlassian)),
        reporter: Some(user("acct-halden", "Halden Logistics", AccountKind::Customer)),
        request_type: Some("General request".to_owned()),
        issue_type: None,
        labels: vec!["logistics".to_owned()],
        resolution: None,
        components: Vec::new(),
        fix_versions: Vec::new(),
        due_date: None,
        request_participants: Vec::new(),
        request_participants_known: true,
        approvers: Vec::new(),
        approvers_known: true,
        organizations: Vec::new(),
        description_adf: Some("{\"type\":\"doc\",\"content\":[]}".to_owned()),
        created: 1_700_000_000_000,
        updated,
    }
}

/// An issue with every optional field empty.
pub fn bare_issue(key: &str, space_key: &str, updated: i64) -> Issue {
    Issue {
        id: format!("id-{key}"),
        key: key.to_owned(),
        space_key: space_key.to_owned(),
        summary: format!("Bare issue {key}"),
        status: status("10", "Open", StatusCategory::ToDo),
        priority: None,
        assignee: None,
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
        created: 1_700_000_000_000,
        updated,
    }
}

pub fn comment(id: &str, issue_id: &str, author: &UserRef, public: bool, created: i64) -> Comment {
    Comment {
        id: id.to_owned(),
        issue_id: issue_id.to_owned(),
        author: author.clone(),
        body_adf: format!("{{\"type\":\"doc\",\"id\":\"{id}\"}}"),
        body_text: format!("Comment body {id}"),
        public,
        created,
        updated: created,
    }
}

pub fn changelog_entry(id: &str, issue_id: &str, author: Option<&UserRef>, created: i64) -> ChangelogEntry {
    ChangelogEntry {
        id: id.to_owned(),
        issue_id: issue_id.to_owned(),
        author: author.cloned(),
        created,
        items: vec![ChangeItem {
            field: "status".to_owned(),
            from: Some("Open".to_owned()),
            to: Some("In progress".to_owned()),
        }],
    }
}

pub fn worklog(tempo_id: &str, issue_id: &str, started: i64) -> Worklog {
    Worklog {
        tempo_id: tempo_id.to_owned(),
        issue_id: issue_id.to_owned(),
        author_account_id: "acct-priya".to_owned(),
        started,
        duration_seconds: 1800,
        description: format!("Work on {issue_id}"),
        updated: started + 1_000,
    }
}
