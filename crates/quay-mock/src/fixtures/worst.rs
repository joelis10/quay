//! Worst-case fixtures: the standard set plus extreme content from
//! `docs/plan.md` "Handling extreme content".

use super::{
    IssueSeed, add_seed, add_worklog, add_worst_users, days_ago_date, set_description, standard,
    touch_finalize,
};
use crate::adf;
use crate::model::{Issue, ME_ID, Project, StatusDef};
use crate::state::Inner;
use crate::util::exact_len;

const BIG_ISSUE_COUNT: u64 = 1284;

/// A 90-character unbroken summary.
fn unbroken_summary_90() -> String {
    exact_len("ERR7f3a9c2e4", "b1d8f6a0c5e9d2b4", 90)
}

/// A 250-character sentence summary.
fn long_summary_250() -> String {
    let base = "Invoice PDF footer overlaps the totals and the purchase order reference is cut off when a credit note is applied to a consolidated monthly account across every depot and trading division. Please correct the template so each site can print clean statements before the quarter closes.";
    let mut summary: String = base.chars().take(250).collect();
    while summary.chars().count() < 250 {
        summary.push('.');
    }
    if summary.ends_with(' ') {
        summary.pop();
        summary.push('.');
    }
    summary
}

/// A 60-character label.
fn long_label(prefix: &str, fill: &str) -> String {
    exact_len(prefix, fill, 60)
}

/// A 200-character URL.
fn long_url_200() -> String {
    exact_len("https://portal.brightwell.example/support/attachments/", "a1b2c3d4e5f6", 200)
}

/// A stack trace of exactly 40 lines.
fn stack_trace_40() -> String {
    let mut lines = Vec::with_capacity(40);
    lines.push("TypeError: Cannot read properties of undefined (reading 'invoiceNumber')".to_string());
    for i in 1..40 {
        lines.push(format!("    at renderInvoiceFooter (invoice-export.js:{}:24)", 240 + i * 3));
    }
    lines.join("\n")
}

pub(super) fn build(now: i64) -> Inner {
    let mut inner = standard::build(now);

    // A Space with a very long name.
    if let Some(brt) = inner.projects.iter_mut().find(|project| project.key == "BRT") {
        brt.name = "Brightwell Foods International Holdings (EMEA) Limited".to_string();
    }

    // An extra status with a long name.
    inner.statuses.push(StatusDef {
        id: "9".into(),
        name: "Waiting for third-party vendor response".into(),
        category: "indeterminate".into(),
    });

    // A customer with a very long name.
    add_worst_users(&mut inner);

    let label_a = long_label("integration-enterprise-rollout-", "phase-two-cutover-");
    let label_b = long_label("brightwell-emea-cold-chain-", "migration-wave-2026-");
    let labels = [label_a.as_str(), label_b.as_str()];
    let unbroken = unbroken_summary_90();
    let long_summary = long_summary_250();

    // 90-character unbroken summary, 60-character labels.
    let hal13 = IssueSeed {
        key: "HAL-13",
        summary: &unbroken,
        status: "Waiting for support",
        priority: Some("High"),
        assignee: Some(ME_ID),
        reporter: "cust-0001",
        labels: &labels,
        request_type: Some("Something's broken"),
        issue_type: None,
        parent: None,
        created_mins_ago: 30 * 60,
        description: None,
        thread: 2,
        latest_customer: true,
        opening: "The scanner is showing error code ERR7f3a9c2e4 on every boot at the Leeds depot. We have tried two devices.",
    };
    let _ = add_seed(&mut inner, &hal13);

    // 250-character summary, very long customer name, long status, stack trace, 200-character URL.
    let brt11 = IssueSeed {
        key: "BRT-11",
        summary: &long_summary,
        status: "Waiting for third-party vendor response",
        priority: Some("Highest"),
        assignee: Some(ME_ID),
        reporter: "cust-0006",
        labels: &labels,
        request_type: Some("Something's broken"),
        issue_type: None,
        parent: None,
        created_mins_ago: 3 * 1440,
        description: None,
        thread: 2,
        latest_customer: false,
        opening: "Our accounts team cannot download consolidated statements for the northern region. The export page stops at the loading spinner.",
    };
    let _ = add_seed(&mut inner, &brt11);
    set_description(
        &mut inner,
        "BRT-11",
        adf::doc(vec![
            adf::paragraph("Consolidated statements fail to export for the northern region."),
            adf::bullet_list(&[
                "Invoices with a purchase order reference",
                "Credit notes applied in the same month",
            ]),
        ]),
    );
    let stack_body = adf::doc(vec![
        adf::paragraph("The vendor asked for the full console output from the export page:"),
        adf::code_block("text", &stack_trace_40()),
        adf::paragraph_nodes(vec![
            adf::text_node("Full log export: "),
            adf::link_text(&long_url_200(), &long_url_200()),
        ]),
    ]);
    let stack_plain = adf::plain_text(&stack_body);
    let stack_at = inner.now - 2 * 3_600_000;
    let _ = inner.add_comment_at("BRT-11", ME_ID, stack_body, stack_plain, true, stack_at);
    touch_finalize(&mut inner, "BRT-11");

    // An issue with 214 comments.
    let oka9 = IssueSeed {
        key: "OKA-9",
        summary: "Recurring label printer jams on the packing line",
        status: "Waiting for third-party vendor response",
        priority: Some("Medium"),
        assignee: Some(ME_ID),
        reporter: "cust-0004",
        labels: &["printer", "hardware"],
        request_type: Some("Something's broken"),
        issue_type: None,
        parent: None,
        created_mins_ago: 40 * 1440,
        description: None,
        thread: 0,
        latest_customer: false,
        opening: "The label printer on the packing line jams after every few hundred labels.",
    };
    let _ = add_seed(&mut inner, &oka9);
    let created = inner.issue("OKA-9").map_or(now, |issue| issue.created);
    let clock = inner.now;
    let span = (clock - created).max(0);
    for i in 0..214usize {
        let at = created + span * (i as i64 + 1) / 215;
        let idx = i + 11;
        let (author, text, public) = match i % 6 {
            0 | 3 => (
                "cust-0004",
                format!(
                    "Update {}: {}",
                    i + 1,
                    super::CUSTOMER_FOLLOWUPS[idx % super::CUSTOMER_FOLLOWUPS.len()]
                ),
                true,
            ),
            2 => (
                ME_ID,
                format!("Update {}: {}", i + 1, super::INTERNAL_NOTES[idx % super::INTERNAL_NOTES.len()]),
                false,
            ),
            _ => (
                ME_ID,
                format!("Update {}: {}", i + 1, super::TEAM_REPLIES[idx % super::TEAM_REPLIES.len()]),
                true,
            ),
        };
        let body = adf::doc_from_text(&text);
        let _ = inner.add_comment_at("OKA-9", author, body, text, public, at);
    }
    touch_finalize(&mut inner, "OKA-9");

    // An extra Space with 1,284 generated, comment-less issues for paging tests.
    inner.projects.push(Project {
        id: "10006".into(),
        key: "BIG".into(),
        name: "Big Batch".into(),
        project_type_key: "software".into(),
        service_desk_id: None,
    });
    let statuses = ["1", "2", "3", "4", "5", "6", "7"];
    let assignees: [Option<&str>; 5] =
        [Some(ME_ID), Some("priya-0002"), Some("john-0003"), Some("aisha-0005"), None];
    let priorities: [Option<&str>; 4] = [Some("2"), Some("3"), Some("4"), None];
    let reporters = [ME_ID, "priya-0002", "john-0003", "sam-0004", "aisha-0005"];
    let clock = inner.now;
    for i in 1..=BIG_ISSUE_COUNT {
        let key = format!("BIG-{i}");
        let numeric_id = 40000 + i;
        let status_id = statuses[(i as usize) % statuses.len()].to_string();
        let created = clock - (i as i64) * 37 * 60_000 - (i as i64 % 59) * 1_000;
        let updated = created + (i % 7) as i64 * 600_000;
        let resolution = if status_id == "6" || status_id == "7" {
            Some(("1".to_string(), "Done".to_string()))
        } else {
            None
        };
        let issue = Issue {
            numeric_id,
            id: numeric_id.to_string(),
            key: key.clone(),
            project_key: "BIG".to_string(),
            summary: format!("Generated backlog item {i} for the warehouse reporting refresh"),
            status_id,
            priority_id: priorities[(i as usize) % priorities.len()].map(ToString::to_string),
            assignee_id: assignees[(i as usize) % assignees.len()].map(ToString::to_string),
            reporter_id: reporters[(i as usize) % reporters.len()].to_string(),
            labels: if i % 5 == 0 { vec!["bulk".to_string()] } else { Vec::new() },
            resolution,
            components: Vec::new(),
            fix_versions: Vec::new(),
            due_date: None,
            organizations: Vec::new(),
            participant_ids: Vec::new(),
            created,
            updated,
            description: None,
            request_type_id: None,
            issue_type_id: if i == 1 { "10003" } else { "10002" }.to_string(),
            // BIG-1 is an Epic with 101 children (BIG-2..=BIG-102), enough to
            // exercise the 100-row cap and approximate total.
            parent_key: (2..=102).contains(&i).then(|| "BIG-1".to_string()),
            custom_user_fields: std::collections::BTreeMap::new(),
            custom_fields: std::collections::BTreeMap::new(),
        };
        inner.issue_ids.insert(numeric_id, key.clone());
        inner.issues.insert(key, issue);
    }

    // A day totalling 11h 05m with overlapping entries and a 4-minute entry.
    let heavy_day = days_ago_date(&inner, 10);
    add_worklog(
        &mut inner,
        "HAL-1",
        ME_ID,
        &heavy_day,
        "08:00:00",
        10_800,
        "Depot scanner triage and call with site lead",
    );
    add_worklog(
        &mut inner,
        "BRT-1",
        ME_ID,
        &heavy_day,
        "09:30:00",
        9_000,
        "Invoice template debugging with vendor notes",
    );
    add_worklog(&mut inner, "HAL-5", ME_ID, &heavy_day, "11:00:00", 7_200, "Report query rewrite");
    add_worklog(
        &mut inner,
        "OKA-1",
        ME_ID,
        &heavy_day,
        "12:30:00",
        9_060,
        "Gallery pipeline profiling and fix",
    );
    add_worklog(&mut inner, "MFC-2", ME_ID, &heavy_day, "14:00:00", 3_600, "Intake form attachment retest");
    add_worklog(
        &mut inner,
        "INT-1",
        ME_ID,
        &heavy_day,
        "15:00:00",
        240,
        "Quick catch-up on exporter columns",
    );

    inner
}
