//! The standard fixture set: 46 issues across HAL, BRT, OKA, MFC and INT.

use super::{
    IssueSeed, add_seed, add_standard_projects, add_standard_users, add_worklog, clear_request_type,
    days_ago_date, set_description, set_issue_details, touch_finalize,
};
use crate::adf;
use crate::model::ME_ID;
use crate::state::{
    AFFECTED_URL_FIELD, APPROVERS_FIELD, AUTHORIZED_FIELD, BOOKING_REFERENCE_FIELD, IMPACT_FIELD, Inner,
    OPPORTUNITY_VALUE_FIELD, PLANNED_START_FIELD, PRODUCT_CATEGORY_FIELD, REVIEWER_FIELD, REVIEWERS_FIELD,
    SLA_FIELD, TAGS_FIELD, TARGET_DATE_FIELD, TEMPO_ACCOUNT_FIELD,
};
use serde_json::json;

macro_rules! seed {
    ($key:expr, $summary:expr, $status:expr, $priority:expr, $assignee:expr, $reporter:expr, $labels:expr, $rtype:expr, $age:expr, $thread:expr, $latest_customer:expr, $opening:expr $(,)?) => {
        IssueSeed {
            key: $key,
            summary: $summary,
            status: $status,
            priority: $priority,
            assignee: $assignee,
            reporter: $reporter,
            labels: $labels,
            request_type: $rtype,
            issue_type: None,
            parent: None,
            created_mins_ago: $age,
            description: None,
            thread: $thread,
            latest_customer: $latest_customer,
            opening: $opening,
        }
    };
}

fn seeds() -> Vec<IssueSeed<'static>> {
    vec![
        // ---- Halden Logistics (HAL) ------------------------------------
        seed!(
            "HAL-1",
            "Pallet scanner sync failing at Leeds depot",
            "Waiting for support",
            Some("High"),
            Some(ME_ID),
            "cust-0001",
            &["scanner", "sync"],
            Some("Something's broken"),
            12,
            4,
            true,
            "Since this morning the handheld scanners at Leeds depot are not syncing pallet counts to the dashboard. The scanner shows a green tick but the numbers never arrive.",
        ),
        seed!(
            "HAL-2",
            "Bulk shipment CSV import rejects depot codes",
            "In progress",
            Some("Medium"),
            Some(ME_ID),
            "cust-0002",
            &["import", "csv"],
            Some("Something's broken"),
            180,
            6,
            false,
            "Our nightly CSV upload is failing for every row that has a depot code with a hyphen in it. The error only says invalid depot code.",
        ),
        seed!(
            "HAL-3",
            "New starter needs access to the Leeds dispatch board",
            "Waiting for support",
            Some("Low"),
            None,
            "cust-0002",
            &["access"],
            Some("Ask a question"),
            26 * 60,
            2,
            false,
            "We have a new starter joining on Monday and she needs the same dispatch board access as the rest of the Leeds team.",
        ),
        seed!(
            "HAL-4",
            "Delivery note prints twice for split orders",
            "Waiting for customer",
            Some("Medium"),
            Some("john-0003"),
            "cust-0001",
            &["printing", "orders"],
            Some("Something's broken"),
            2 * 1440,
            5,
            true,
            "When an order is split across two vehicles we get two delivery notes with the same reference, which confuses the drivers.",
        ),
        seed!(
            "HAL-5",
            "Quarterly volume report missing March totals",
            "In progress",
            Some("High"),
            Some("priya-0002"),
            "cust-0002",
            &["reporting"],
            Some("Something's broken"),
            4 * 1440,
            8,
            false,
            "The quarterly volume report skips the last week of March. The totals stop on the 24th with no explanation.",
        ),
        seed!(
            "HAL-6",
            "Change pickup window for the Bradford route",
            "In QA",
            Some("Low"),
            Some(ME_ID),
            "cust-0001",
            &["routing", "change"],
            Some("Request a change"),
            6 * 1440,
            3,
            true,
            "Please move the Bradford pickup window from 14:00 to 16:00 starting next month. The morning slot is no longer workable for the store.",
        ),
        seed!(
            "HAL-7",
            "Driver app shows offline after tablet restart",
            "Pending QA",
            Some("Medium"),
            Some(ME_ID),
            "cust-0002",
            &["mobile"],
            Some("Something's broken"),
            9 * 1440,
            7,
            true,
            "Every time the tablet restarts the driver app sits on offline until someone signs out and back in. This happens on all six tablets.",
        ),
        seed!(
            "HAL-8",
            "Return labels not generated for damaged pallets",
            "Resolved",
            Some("Medium"),
            Some("john-0003"),
            "cust-0001",
            &["printing"],
            Some("Something's broken"),
            15 * 1440,
            4,
            false,
            "When a pallet is marked as damaged at goods in, no return label is created. We have been writing them by hand for a week.",
        ),
        seed!(
            "HAL-9",
            "Add second contact for night shift alerts",
            "Closed",
            Some("Low"),
            Some(ME_ID),
            "cust-0002",
            &["notifications", "access"],
            Some("Ask a question"),
            24 * 1440,
            2,
            false,
            "Can we add our night shift supervisor to the alert emails? Right now only the day team receives them.",
        ),
        seed!(
            "HAL-10",
            "Scanner firmware update fails on three handhelds",
            "In progress",
            Some("Highest"),
            Some("priya-0002"),
            "cust-0002",
            &["scanner", "hardware"],
            Some("Something's broken"),
            38 * 1440,
            12,
            true,
            "Three of our handhelds fail the firmware update at 40 percent and then boot into recovery mode. The other twelve updated fine.",
        ),
        seed!(
            "HAL-11",
            "Manifest totals differ from warehouse count",
            "Waiting for customer",
            Some("Medium"),
            Some(ME_ID),
            "cust-0001",
            &["manifest", "data"],
            Some("Ask a question"),
            57 * 1440,
            5,
            true,
            "The manifest summary shows 240 pallets but the warehouse count says 238. Which number should we trust for the daily report?",
        ),
        seed!(
            "HAL-12",
            "Archive old delivery photos after 90 days",
            "Closed",
            None,
            None,
            "cust-0001",
            &["retention", "change"],
            Some("Request a change"),
            86 * 1440,
            0,
            false,
            "We would like delivery photos older than 90 days archived automatically to keep our storage usage down.",
        ),
        // ---- Brightwell Foods (BRT) ------------------------------------
        seed!(
            "BRT-1",
            "Invoice PDF footer overlaps the totals",
            "Waiting for support",
            Some("High"),
            Some(ME_ID),
            "cust-0003",
            &["invoicing", "pdf"],
            Some("Something's broken"),
            5,
            4,
            false,
            "The footer on our invoice PDFs now covers the totals row whenever a purchase order number is present. Printed copies are unusable.",
        ),
        seed!(
            "BRT-2",
            "Cold storage temperature alerts arriving late",
            "In progress",
            Some("Highest"),
            Some(ME_ID),
            "cust-0003",
            &["alerts", "cold-chain"],
            Some("Something's broken"),
            45,
            5,
            false,
            "Temperature alerts from the cold storage sensors arrive 20 to 30 minutes after the excursion started. Earlier this month they were instant.",
        ),
        seed!(
            "BRT-3",
            "Add dairy-free range to the wholesale catalogue",
            "Waiting for customer",
            Some("Medium"),
            Some("aisha-0005"),
            "cust-0003",
            &["catalogue", "change"],
            Some("Request a change"),
            5 * 60,
            4,
            true,
            "We are launching a dairy-free range next quarter and need eight new products added to the wholesale catalogue.",
        ),
        seed!(
            "BRT-4",
            "Weekly order sheet exports duplicates",
            "Pending",
            Some("Medium"),
            Some(ME_ID),
            "cust-0003",
            &["export", "orders"],
            Some("Something's broken"),
            30 * 60,
            6,
            true,
            "The Monday order sheet export lists every trade account twice. The totals are doubled and our buyers are confused.",
        ),
        seed!(
            "BRT-5",
            "Supplier onboarding form times out on upload",
            "In QA",
            Some("High"),
            Some("priya-0002"),
            "cust-0003",
            &["suppliers", "upload"],
            Some("Something's broken"),
            3 * 1440,
            7,
            false,
            "Suppliers cannot submit the onboarding form when they attach insurance documents. The page spins for a minute and then times out.",
        ),
        seed!(
            "BRT-6",
            "Batch codes missing on new pallet labels",
            "Waiting for support",
            Some("Medium"),
            None,
            "cust-0003",
            &["labels", "printing"],
            Some("Something's broken"),
            5 * 1440,
            1,
            false,
            "The pallet labels printed since Tuesday are missing the batch code line, which our warehouse scanner needs.",
        ),
        seed!(
            "BRT-7",
            "How do I add a second warehouse address?",
            "Closed",
            Some("Low"),
            Some("aisha-0005"),
            "cust-0003",
            &["account", "question"],
            Some("Ask a question"),
            12 * 1440,
            2,
            false,
            "We are opening a second warehouse in the autumn. How do we add another delivery address to our account?",
        ),
        seed!(
            "BRT-8",
            "Credit note totals exclude delivery charges",
            "Resolved",
            Some("Medium"),
            Some(ME_ID),
            "cust-0003",
            &["invoicing", "credit"],
            Some("Something's broken"),
            21 * 1440,
            5,
            true,
            "Credit notes show the goods total but leave out the delivery charge that was on the original invoice.",
        ),
        seed!(
            "BRT-9",
            "Recall notice email went to the wrong contact",
            "In progress",
            Some("High"),
            Some("sam-0004"),
            "cust-0003",
            &["notifications", "recall"],
            Some("Something's broken"),
            44 * 1440,
            8,
            false,
            "A product recall notice was emailed to our old buying manager instead of the current quality contact. We need the contact list checked urgently.",
        ),
        seed!(
            "BRT-10",
            "Retire the legacy price list import",
            "Closed",
            Some("Low"),
            Some("john-0003"),
            "cust-0003",
            &["import", "retirement"],
            Some("Request a change"),
            90 * 1440,
            3,
            true,
            "We have moved all pricing to the new feed, so the legacy price list import can be switched off at the end of the month.",
        ),
        // ---- Okapi Studio (OKA) ----------------------------------------
        seed!(
            "OKA-1",
            "Portfolio gallery images load at full resolution",
            "Waiting for support",
            Some("Medium"),
            Some(ME_ID),
            "cust-0004",
            &["website", "performance"],
            Some("Something's broken"),
            2 * 60,
            4,
            true,
            "Our portfolio galleries are downloading the original 40 megapixel files instead of the preview sizes. Pages take over ten seconds to settle.",
        ),
        seed!(
            "OKA-2",
            "Client proofing link expires after one day",
            "In progress",
            Some("High"),
            Some(ME_ID),
            "cust-0004",
            &["proofing", "links"],
            Some("Something's broken"),
            7 * 60,
            5,
            false,
            "Proofing links sent to clients stop working after 24 hours, but we set them to stay open for two weeks.",
        ),
        seed!(
            "OKA-3",
            "Add captions field to project galleries",
            "Waiting for customer",
            Some("Low"),
            None,
            "cust-0004",
            &["galleries", "change"],
            Some("Request a change"),
            28 * 60,
            3,
            true,
            "Could each project gallery get an optional captions field that shows under the images on the shared page?",
        ),
        seed!(
            "OKA-4",
            "Booking deposit emails not sent for overseas clients",
            "In progress",
            Some("High"),
            Some("priya-0002"),
            "cust-0004",
            &["email", "bookings"],
            Some("Something's broken"),
            3 * 1440,
            6,
            true,
            "Clients outside the UK never receive the deposit request email after a booking is confirmed. UK clients get theirs straight away.",
        ),
        seed!(
            "OKA-5",
            "Studio calendar shows bookings one hour early",
            "Pending",
            Some("Medium"),
            Some(ME_ID),
            "cust-0004",
            &["calendar", "timezone"],
            Some("Something's broken"),
            8 * 1440,
            4,
            false,
            "Since the clocks changed, every booking in the studio calendar appears one hour earlier than it should.",
        ),
        seed!(
            "OKA-6",
            "Export shot list as a printable PDF",
            "In QA",
            Some("Low"),
            Some("sam-0004"),
            "cust-0004",
            &["export", "pdf"],
            Some("Request a change"),
            17 * 1440,
            7,
            false,
            "Our photographers still print the shot list before a shoot. A clean PDF export with checkboxes would save a lot of copying and pasting.",
        ),
        seed!(
            "OKA-7",
            "Password reset link lands on a blank page",
            "Resolved",
            Some("Medium"),
            Some(ME_ID),
            "cust-0004",
            &["login"],
            Some("Something's broken"),
            33 * 1440,
            5,
            true,
            "The password reset email arrives, but the link opens a blank page in Chrome. This started after the website refresh.",
        ),
        seed!(
            "OKA-8",
            "Archive completed projects after handover",
            "Closed",
            Some("Low"),
            Some("aisha-0005"),
            "cust-0004",
            &["archive", "change"],
            Some("Request a change"),
            71 * 1440,
            2,
            false,
            "Please hide completed projects from the main list once the client has signed off and the files are handed over.",
        ),
        // ---- Marlow & Finch (MFC) --------------------------------------
        seed!(
            "MFC-1",
            "Retainer invoice split across two cost codes",
            "Waiting for support",
            Some("Medium"),
            Some(ME_ID),
            "cust-0005",
            &["invoicing", "billing"],
            Some("Something's broken"),
            20,
            2,
            true,
            "The June retainer invoice was split across two cost codes even though the matter only uses one. Accounts cannot reconcile it.",
        ),
        seed!(
            "MFC-2",
            "New matter intake form loses attachments",
            "In progress",
            Some("High"),
            Some(ME_ID),
            "cust-0005",
            &["intake", "attachments"],
            Some("Something's broken"),
            9 * 60,
            6,
            false,
            "When a client submits a new matter form with more than three attachments, only the first three arrive. The rest disappear silently.",
        ),
        seed!(
            "MFC-3",
            "Time tracking widget missing from the dashboard",
            "Waiting for customer",
            Some("Medium"),
            Some("john-0003"),
            "cust-0005",
            &["dashboard", "widget"],
            Some("Something's broken"),
            50 * 60,
            4,
            true,
            "The time tracking widget no longer appears on our practice dashboard after the last update. Other widgets are fine.",
        ),
        seed!(
            "MFC-4",
            "Change letterhead on engagement letters",
            "Pending",
            Some("Low"),
            None,
            "cust-0005",
            &["documents", "change"],
            Some("Request a change"),
            11 * 1440,
            3,
            false,
            "We have a refreshed logo and address. Please update the letterhead used on engagement letters and save the old one as a template.",
        ),
        seed!(
            "MFC-5",
            "Client portal login fails on Safari",
            "Closed",
            Some("Medium"),
            Some(ME_ID),
            "cust-0005",
            &["login", "portal"],
            Some("Something's broken"),
            62 * 1440,
            8,
            true,
            "Two of our clients cannot sign in to the portal from Safari. They enter the one time code and land back on the sign in page.",
        ),
        // ---- Internal (INT, software) ----------------------------------
        seed!(
            "INT-1",
            "Upgrade the internal timesheet exporter",
            "In progress",
            Some("Medium"),
            Some(ME_ID),
            ME_ID,
            &["tools"],
            None,
            60,
            2,
            false,
            "The internal timesheet exporter still writes the old CSV columns. It needs to match the new finance template before month end.",
        ),
        seed!(
            "INT-2",
            "Document the release checklist for desktop builds",
            "Waiting for support",
            None,
            None,
            "priya-0002",
            &["docs"],
            None,
            26 * 60,
            3,
            false,
            "The release checklist only lives in chat history. We should write it down before the next handover.",
        ),
        seed!(
            "INT-3",
            "Refresh the staging test data script",
            "In progress",
            Some("Medium"),
            Some("john-0003"),
            "sam-0004",
            &["tooling"],
            None,
            5 * 1440,
            4,
            true,
            "The staging reset script is missing the newer Spaces, so test accounts have nothing to open after a refresh.",
        ),
        seed!(
            "INT-4",
            "Retire the old invoice PDF template",
            "Resolved",
            Some("Low"),
            Some(ME_ID),
            "aisha-0005",
            &["cleanup"],
            None,
            19 * 1440,
            2,
            false,
            "Nobody uses the old invoice template now that finance has moved over. Time to delete it so new exports cannot pick it by mistake.",
        ),
        seed!(
            "INT-5",
            "Plan the quarterly access review",
            "Closed",
            Some("Medium"),
            Some("aisha-0005"),
            ME_ID,
            &["security"],
            None,
            55 * 1440,
            0,
            false,
            "Schedule the quarterly review of who can open which dashboard and retire any accounts that have changed teams.",
        ),
        // An Epic (hierarchy level 1) with five Task children (level 0) for
        // parent/child queries. Statuses mix done and open, one is unassigned.
        IssueSeed {
            key: "INT-6",
            summary: "Quarterly access review rollout",
            status: "In progress",
            priority: Some("High"),
            assignee: Some(ME_ID),
            reporter: ME_ID,
            labels: &["security", "rollout"],
            request_type: None,
            issue_type: Some("Epic"),
            parent: None,
            created_mins_ago: 60 * 1440,
            description: None,
            thread: 1,
            latest_customer: false,
            opening: "Track the depot access changes and checklist updates for the quarterly review.",
        },
        IssueSeed {
            key: "INT-7",
            summary: "Review admin access for the Leeds depot",
            status: "In progress",
            priority: Some("High"),
            assignee: Some("priya-0002"),
            reporter: ME_ID,
            labels: &["security"],
            request_type: None,
            issue_type: None,
            parent: Some("INT-6"),
            created_mins_ago: 20 * 1440,
            description: None,
            thread: 2,
            latest_customer: false,
            opening: "List everyone with admin rights at the Leeds depot and flag accounts that changed team.",
        },
        IssueSeed {
            key: "INT-8",
            summary: "Retire unused contractor accounts",
            status: "Resolved",
            priority: Some("Medium"),
            assignee: Some(ME_ID),
            reporter: ME_ID,
            labels: &["security", "cleanup"],
            request_type: None,
            issue_type: None,
            parent: Some("INT-6"),
            created_mins_ago: 18 * 1440,
            description: None,
            thread: 1,
            latest_customer: false,
            opening: "Close the contractor accounts that have not signed in since the last review.",
        },
        IssueSeed {
            key: "INT-9",
            summary: "Export the current access list",
            status: "Waiting for support",
            priority: Some("Low"),
            assignee: None,
            reporter: ME_ID,
            labels: &["security", "export"],
            request_type: None,
            issue_type: None,
            parent: Some("INT-6"),
            created_mins_ago: 12 * 1440,
            description: None,
            thread: 0,
            latest_customer: false,
            opening: "Export who can open each dashboard so the review can be checked line by line.",
        },
        IssueSeed {
            key: "INT-10",
            summary: "Update the onboarding checklist",
            status: "In progress",
            priority: Some("Medium"),
            assignee: Some("john-0003"),
            reporter: ME_ID,
            labels: &["security", "checklist"],
            request_type: None,
            issue_type: None,
            parent: Some("INT-6"),
            created_mins_ago: 6 * 1440,
            description: None,
            thread: 1,
            latest_customer: false,
            opening: "Add the dashboard access check to the first-week checklist for new starters.",
        },
        IssueSeed {
            key: "INT-11",
            summary: "Archive old access requests",
            status: "Closed",
            priority: Some("Low"),
            assignee: Some("aisha-0005"),
            reporter: ME_ID,
            labels: &["security", "retention"],
            request_type: None,
            issue_type: None,
            parent: Some("INT-6"),
            created_mins_ago: 4 * 1440,
            description: None,
            thread: 0,
            latest_customer: false,
            opening: "Move closed access requests older than a year to the archive project.",
        },
    ]
}

fn add_rich_descriptions(inner: &mut Inner) {
    set_description(
        inner,
        "HAL-1",
        adf::doc(vec![adf::paragraph(
            "The handheld scanners at Leeds depot show a green tick, but pallet counts never reach the dashboard. This started around 07:30 this morning on all four devices.",
        )]),
    );
    set_description(
        inner,
        "HAL-2",
        adf::doc(vec![
            adf::paragraph("The CSV import rejects depot codes that contain a hyphen."),
            adf::bullet_list(&[
                "Leeds depot codes use the LD- prefix",
                "Manchester codes import without errors",
                "Happens on both the daily and ad hoc upload",
            ]),
            adf::paragraph("We can strip the prefix before matching if that is easier for you."),
        ]),
    );
    set_description(
        inner,
        "BRT-1",
        adf::doc(vec![
            adf::paragraph("When a credit note is applied, the footer text sits on top of the totals."),
            adf::blockquote(vec![adf::paragraph(
                "Customer quote: It looks fine on screen but wrong as soon as we print or export to PDF.",
            )]),
            adf::paragraph_nodes(vec![
                adf::text_node("Sample export: "),
                adf::link_text(
                    "invoice sample",
                    "https://files.brightwell.example/samples/invoice-overlap.pdf",
                ),
            ]),
        ]),
    );
    set_description(
        inner,
        "OKA-1",
        adf::doc(vec![
            adf::paragraph_nodes(vec![
                adf::text_node("Gallery pages are pulling the original uploads. "),
                adf::mention("sam-0004", "Sam O'Neill"),
                adf::text_node(" could you check the image pipeline?"),
            ]),
            adf::paragraph_nodes(vec![
                adf::text_node("Steps to reproduce:"),
                adf::hard_break(),
                adf::text_node("1. Open any portfolio gallery on a slow connection."),
            ]),
        ]),
    );
}

fn add_rich_comments(inner: &mut Inner) {
    // A customer reply with a short console stack trace in a code block.
    let stack = [
        "TypeError: Cannot read properties of undefined (reading 'srcset')",
        "    at renderGalleryTile (gallery.js:118:24)",
        "    at renderGallery (gallery.js:74:9)",
        "    at mountPortfolio (portfolio.js:41:5)",
        "    at HTMLDocument.onReady (app.js:12:3)",
    ]
    .join("\n");
    let body = adf::doc(vec![
        adf::paragraph("Here is the console output when the gallery opens:"),
        adf::code_block("text", &stack),
    ]);
    let plain = adf::plain_text(&body);
    let at = inner.now - 20 * 60_000;
    let _ = inner.add_comment_at("OKA-1", "cust-0004", body, plain, true, at);
    touch_finalize(inner, "OKA-1");

    // An automated public reply from the app user on a closed issue.
    let app_text = "This request was closed automatically after five days without a reply.";
    let app_body = adf::doc_from_text(app_text);
    let app_at = inner.now - 5 * 86_400_000;
    let _ = inner.add_comment_at("HAL-9", "app-0001", app_body, app_text.to_string(), true, app_at);
    touch_finalize(inner, "HAL-9");
}

fn add_standard_worklogs(inner: &mut Inner) {
    let today = days_ago_date(inner, 0);
    let yesterday = days_ago_date(inner, 1);
    let two_days = days_ago_date(inner, 2);
    let four_days = days_ago_date(inner, 4);
    let eight_days = days_ago_date(inner, 8);
    let fifteen_days = days_ago_date(inner, 15);
    let twenty_days = days_ago_date(inner, 20);

    // Today: six entries for "me".
    add_worklog(
        inner,
        "HAL-1",
        ME_ID,
        &today,
        "08:30:00",
        2700,
        "Investigated scanner sync logs for Leeds depot",
    );
    add_worklog(inner, "BRT-1", ME_ID, &today, "09:30:00", 2400, "Reproduced invoice footer overlap");
    add_worklog(inner, "HAL-2", ME_ID, &today, "10:30:00", 1800, "Tested CSV depot code validation");
    add_worklog(inner, "BRT-2", ME_ID, &today, "13:00:00", 3000, "Checked cold storage alert queue timing");
    add_worklog(inner, "OKA-1", ME_ID, &today, "14:15:00", 2100, "Profiled gallery image loading");
    add_worklog(inner, "INT-1", ME_ID, &today, "15:30:00", 1500, "Planned timesheet exporter upgrade");

    // Previous days.
    add_worklog(
        inner,
        "HAL-5",
        ME_ID,
        &yesterday,
        "09:00:00",
        3600,
        "Traced missing March totals in report query",
    );
    add_worklog(inner, "BRT-4", ME_ID, &yesterday, "11:00:00", 2700, "Compared duplicate order exports");
    add_worklog(inner, "OKA-2", ME_ID, &two_days, "10:00:00", 5400, "Reworked proofing link expiry checks");
    add_worklog(inner, "HAL-7", ME_ID, &two_days, "14:00:00", 1800, "Reviewed driver app session handling");
    add_worklog(
        inner,
        "MFC-2",
        ME_ID,
        &four_days,
        "09:15:00",
        4500,
        "Tested matter intake attachment limits",
    );
    add_worklog(inner, "BRT-5", ME_ID, &four_days, "13:30:00", 2700, "Checked supplier upload timeout");
    add_worklog(inner, "INT-3", ME_ID, &eight_days, "10:00:00", 3000, "Updated staging reset script notes");
    add_worklog(inner, "HAL-9", ME_ID, &fifteen_days, "09:30:00", 1200, "Added night shift alert contact");
    add_worklog(
        inner,
        "OKA-4",
        ME_ID,
        &twenty_days,
        "11:00:00",
        3600,
        "Reviewed overseas deposit email rules",
    );
}

pub(super) fn build(now: i64) -> Inner {
    let mut inner = Inner::new(now);
    add_standard_users(&mut inner);
    add_standard_projects(&mut inner);
    for seed in seeds() {
        let _ = add_seed(&mut inner, &seed);
    }
    // An older Halden ticket with no request type (still a service-desk issue).
    clear_request_type(&mut inner, "HAL-12");
    set_issue_details(
        &mut inner,
        "HAL-1",
        &["Dispatch App"],
        &["2027.01"],
        Some("2027-01-15"),
        &["Halden Logistics"],
        &["cust-0001", "john-0003"],
    );
    set_issue_details(
        &mut inner,
        "BRT-1",
        &["Invoicing"],
        &["Winter 2026"],
        Some("2027-02-01"),
        &["Brightwell Foods"],
        &["cust-0003", "me-0001"],
    );
    set_issue_details(&mut inner, "INT-1", &["Security"], &["Q1 2027"], Some("2027-03-01"), &[], &[]);
    // Generic custom field values on HAL-1, covering every mock type. Shapes
    // follow a real site's fields (fictional values), including the read-only
    // cascading select and the hidden SLA and Tempo Account fields.
    if let Some(issue) = inner.issues.get_mut("HAL-1") {
        issue.custom_fields.insert(BOOKING_REFERENCE_FIELD.into(), json!("BK-2041"));
        issue.custom_fields.insert(OPPORTUNITY_VALUE_FIELD.into(), json!(12500.5));
        issue.custom_fields.insert(IMPACT_FIELD.into(), json!({ "id": "102", "value": "Medium" }));
        issue.custom_fields.insert(
            AUTHORIZED_FIELD.into(),
            json!([
                { "id": "200", "value": "Legacy" },
                { "id": "201", "value": "Safety" },
                { "id": "203", "value": "Environmental" }
            ]),
        );
        issue.custom_fields.insert(TAGS_FIELD.into(), json!(["scanner", "escalation"]));
        issue
            .custom_fields
            .insert(AFFECTED_URL_FIELD.into(), json!("https://portal.halden.example/depots/leeds"));
        issue.custom_fields.insert(PLANNED_START_FIELD.into(), json!("2027-01-18T09:30:00.000+0000"));
        issue.custom_fields.insert(TARGET_DATE_FIELD.into(), json!("2027-02-01"));
        issue.custom_fields.insert(
            PRODUCT_CATEGORY_FIELD.into(),
            json!({
                "id": "301",
                "value": "Hardware",
                "child": { "id": "302", "value": "Scanners" }
            }),
        );
        issue
            .custom_fields
            .insert(SLA_FIELD.into(), json!({ "ongoing": false, "withinCalendarHours": false }));
        issue
            .custom_fields
            .insert(TEMPO_ACCOUNT_FIELD.into(), json!({ "id": "1", "value": "Halden Logistics - Support" }));
        issue.custom_user_fields.insert(REVIEWER_FIELD.into(), vec!["priya-0002".into()]);
        issue
            .custom_user_fields
            .insert(REVIEWERS_FIELD.into(), vec!["priya-0002".into(), "john-0003".into()]);
    }
    // HAL-7 is Pending QA with two approvers; HAL-12 is an older service-desk
    // ticket with no request type that still carries a participant through the
    // Request participants custom field.
    if let Some(issue) = inner.issues.get_mut("HAL-7") {
        issue
            .custom_user_fields
            .insert(APPROVERS_FIELD.into(), vec!["priya-0002".into(), "john-0003".into()]);
    }
    set_issue_details(&mut inner, "HAL-12", &[], &[], None, &[], &["cust-0001"]);
    add_rich_descriptions(&mut inner);
    add_rich_comments(&mut inner);
    add_standard_worklogs(&mut inner);
    inner
}
