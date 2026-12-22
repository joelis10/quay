//! Week summaries for Tempo worklogs.
//!
//! Dates are `YYYY-MM-DD` strings and worklog start times are local wall
//! clock values encoded as epoch milliseconds, so all date maths here treats
//! those milliseconds as UTC without consulting a time zone.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::model::{Millis, Worklog};

/// Default daily target: 7 hours 30 minutes.
pub const TEMPO_DAILY_TARGET_DEFAULT: u32 = 27_000;
/// Largest daily target accepted, one full day.
pub const TEMPO_DAILY_TARGET_MAX: u32 = 86_400;

const DAY_MILLIS: i64 = 86_400_000;

/// One worklog on a day, with the issue's key and summary when cached.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TempoEntry {
    pub tempo_id: String,
    pub issue_id: String,
    pub issue_key: Option<String>,
    pub issue_summary: Option<String>,
    pub space_key: Option<String>,
    pub space_colour: Option<String>,
    pub started: Millis,
    pub duration_seconds: u32,
    pub description: String,
}

/// One day of a week, Monday to Sunday.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TempoDay {
    /// `YYYY-MM-DD`.
    pub date: String,
    pub logged_seconds: u32,
    pub target_seconds: u32,
    /// Entries ordered by start time.
    pub entries: Vec<TempoEntry>,
}

/// A Monday to Sunday week of worklogs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TempoWeek {
    /// Always seven days, Monday first.
    pub days: Vec<TempoDay>,
    pub logged_seconds: u32,
    pub target_seconds: u32,
}

/// The issue key and summary shown next to worklogs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IssueLabel {
    pub key: String,
    pub summary: String,
    pub space_key: String,
    pub space_colour: Option<String>,
}

/// The Monday and following Monday bounds of the week containing `date`, as
/// half-open epoch milliseconds `[start, end)`. Returns `None` when `date`
/// is not a valid `YYYY-MM-DD` date.
#[must_use]
pub fn week_bounds(date: &str) -> Option<(Millis, Millis)> {
    let days = parse_date_days(date)?;
    let monday = days - weekday_monday_zero(days);
    let start = monday.checked_mul(DAY_MILLIS)?;
    let end = monday.checked_add(7)?.checked_mul(DAY_MILLIS)?;
    Some((start, end))
}

/// The Monday and Sunday dates (`YYYY-MM-DD`) of the week containing
/// `date`. Returns `None` when `date` is not a valid `YYYY-MM-DD` date.
#[must_use]
pub fn week_dates(date: &str) -> Option<(String, String)> {
    let days = parse_date_days(date)?;
    let monday = days - weekday_monday_zero(days);
    let format = |days: i64| {
        let (year, month, day) = civil_from_days(days);
        format!("{year:04}-{month:02}-{day:02}")
    };
    Some((format(monday), format(monday.checked_add(6)?)))
}

/// Builds the Monday to Sunday summary for the week containing `date`.
///
/// The target applies Monday to Friday; weekends have a target of zero.
/// Worklogs outside the week are ignored, and overlapping worklogs all count
/// towards the day's total. Returns `None` for an invalid date.
#[must_use]
pub fn week_summary(
    date: &str,
    worklogs: &[Worklog],
    issues: &HashMap<String, IssueLabel>,
    daily_target_seconds: u32,
) -> Option<TempoWeek> {
    let days = parse_date_days(date)?;
    let monday = days - weekday_monday_zero(days);
    let start = monday.checked_mul(DAY_MILLIS)?;
    let end = monday.checked_add(7)?.checked_mul(DAY_MILLIS)?;
    let target = daily_target_seconds.clamp(0, TEMPO_DAILY_TARGET_MAX);

    let mut week_days: Vec<TempoDay> = (0..7)
        .map(|offset| {
            let (year, month, day) = civil_from_days(monday + offset);
            TempoDay {
                date: format!("{year:04}-{month:02}-{day:02}"),
                logged_seconds: 0,
                target_seconds: if offset < 5 { target } else { 0 },
                entries: Vec::new(),
            }
        })
        .collect();

    for worklog in worklogs {
        if worklog.started < start || worklog.started >= end {
            continue;
        }
        let Some(index) = usize::try_from((worklog.started - start) / DAY_MILLIS).ok() else {
            continue;
        };
        let Some(day) = week_days.get_mut(index) else { continue };
        let (issue_key, issue_summary, space_key, space_colour) = match issues.get(&worklog.issue_id) {
            Some(label) => (
                Some(label.key.clone()),
                Some(label.summary.clone()),
                Some(label.space_key.clone()),
                label.space_colour.clone(),
            ),
            None => (None, None, None, None),
        };
        day.entries.push(TempoEntry {
            tempo_id: worklog.tempo_id.clone(),
            issue_id: worklog.issue_id.clone(),
            issue_key,
            issue_summary,
            space_key,
            space_colour,
            started: worklog.started,
            duration_seconds: worklog.duration_seconds,
            description: worklog.description.clone(),
        });
    }

    let mut logged_seconds = 0u32;
    let mut target_seconds = 0u32;
    for day in &mut week_days {
        day.entries.sort_by(|a, b| a.started.cmp(&b.started).then_with(|| a.tempo_id.cmp(&b.tempo_id)));
        day.logged_seconds =
            day.entries.iter().fold(0u32, |total, entry| total.saturating_add(entry.duration_seconds));
        logged_seconds = logged_seconds.saturating_add(day.logged_seconds);
        target_seconds = target_seconds.saturating_add(day.target_seconds);
    }

    Some(TempoWeek { days: week_days, logged_seconds, target_seconds })
}

fn parse_date_days(input: &str) -> Option<i64> {
    let trimmed = input.trim();
    let mut parts = trimmed.split('-');
    let year = parse_number(parts.next()?, 4)?;
    let month = parse_number(parts.next()?, 2)?;
    let day = parse_number(parts.next()?, 2)?;
    if parts.next().is_some() {
        return None;
    }
    let month_u32 = u32::try_from(month).ok()?;
    let day_u32 = u32::try_from(day).ok()?;
    if !(1..=12).contains(&month_u32) {
        return None;
    }
    let last = days_in_month(year, month_u32);
    if day_u32 < 1 || day_u32 > last {
        return None;
    }
    Some(days_from_civil(year, month_u32, day_u32))
}

/// Parses a fixed-width unsigned component, rejecting signs and spaces.
fn parse_number(text: &str, digits: usize) -> Option<i64> {
    if text.len() != digits || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

/// Days since 1970-01-01 for a civil date (Howard Hinnant's algorithm).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = i64::from((month + 9) % 12);
    let doy = (153 * mp + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Civil date for days since 1970-01-01.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = u32::try_from(doy - (153 * mp + 2) / 5 + 1).unwrap_or(1);
    let month = u32::try_from(if mp < 10 { mp + 3 } else { mp - 9 }).unwrap_or(1);
    let year = if month <= 2 { y + 1 } else { y };
    (year, month, day)
}

/// Monday = 0 through Sunday = 6. 1970-01-01 was a Thursday.
fn weekday_monday_zero(days: i64) -> i64 {
    (days + 3).rem_euclid(7)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn worklog(tempo_id: &str, issue_id: &str, started: Millis, duration_seconds: u32) -> Worklog {
        Worklog {
            tempo_id: tempo_id.to_owned(),
            issue_id: issue_id.to_owned(),
            author_account_id: "me-0001".to_owned(),
            started,
            duration_seconds,
            description: format!("Work {tempo_id}"),
            updated: started,
        }
    }

    fn lookup() -> HashMap<String, IssueLabel> {
        let mut issues = HashMap::new();
        issues.insert(
            "10001".to_owned(),
            IssueLabel {
                key: "HAL-1".to_owned(),
                summary: "Scanner sync logs".to_owned(),
                space_key: "HAL".to_owned(),
                space_colour: Some("#e4572e".to_owned()),
            },
        );
        issues
    }

    #[test]
    fn sunday_belongs_to_the_previous_monday() {
        // 2026-12-20 is a Sunday; its week starts Monday 2026-12-14.
        let (start, end) = week_bounds("2026-12-20").unwrap();
        assert_eq!(end - start, 7 * DAY_MILLIS);
        let week = week_summary("2026-12-20", &[], &HashMap::new(), TEMPO_DAILY_TARGET_DEFAULT).unwrap();
        assert_eq!(week.days.len(), 7);
        assert_eq!(week.days[0].date, "2026-12-14");
        assert_eq!(week.days[6].date, "2026-12-20");
        assert_eq!(start, week_bounds("2026-12-14").unwrap().0);
        assert_eq!(end, week_bounds("2026-12-21").unwrap().0);

        // Worklogs on the Sunday and Monday belong to their own weeks.
        let sunday = worklog("t-sun", "10001", start + 6 * DAY_MILLIS + 3_600_000, 600);
        let monday = worklog("t-mon", "10001", start + 7 * DAY_MILLIS, 1200);
        let week = week_summary(
            "2026-12-20",
            &[sunday.clone(), monday.clone()],
            &lookup(),
            TEMPO_DAILY_TARGET_DEFAULT,
        )
        .unwrap();
        assert_eq!(week.days[6].entries.len(), 1);
        assert_eq!(week.days[6].entries[0].tempo_id, "t-sun");
        assert_eq!(week.logged_seconds, 600);

        let next =
            week_summary("2026-12-21", &[sunday, monday], &lookup(), TEMPO_DAILY_TARGET_DEFAULT).unwrap();
        assert_eq!(next.days[0].entries.len(), 1);
        assert_eq!(next.days[0].entries[0].tempo_id, "t-mon");
        assert_eq!(next.logged_seconds, 1200);
    }

    #[test]
    fn totals_count_overlapping_worklogs_and_weekends_have_no_target() {
        let (start, _) = week_bounds("2026-12-17").unwrap();
        // Thursday 2026-12-17, two overlapping entries plus one on Saturday.
        let entries = vec![
            worklog("t-b", "10001", start + 3 * DAY_MILLIS + 9 * 3_600_000, 7200),
            worklog("t-a", "10001", start + 3 * DAY_MILLIS + 8 * 3_600_000, 5400),
            worklog("t-sat", "missing", start + 5 * DAY_MILLIS + 10 * 3_600_000, 1800),
        ];
        let week = week_summary("2026-12-17", &entries, &lookup(), 27_000).unwrap();
        assert_eq!(week.days[3].logged_seconds, 12_600);
        assert_eq!(week.days[3].entries.len(), 2);
        assert_eq!(week.days[5].logged_seconds, 1800);
        assert_eq!(week.days[3].target_seconds, 27_000);
        assert_eq!(week.days[5].target_seconds, 0);
        assert_eq!(week.days[6].target_seconds, 0);
        assert_eq!(week.days.iter().filter(|d| d.target_seconds == 0).count(), 2);
        assert_eq!(week.logged_seconds, 12_600 + 1800);
        assert_eq!(week.target_seconds, 5 * 27_000);
        assert_eq!(week.days[3].entries[0].issue_key.as_deref(), Some("HAL-1"));
        assert_eq!(week.days[3].entries[0].issue_summary.as_deref(), Some("Scanner sync logs"));
        assert_eq!(week.days[3].entries[0].space_key.as_deref(), Some("HAL"));
        assert_eq!(week.days[3].entries[0].space_colour.as_deref(), Some("#e4572e"));
        assert_eq!(week.days[5].entries[0].issue_key, None);
        assert_eq!(week.days[5].entries[0].space_key, None);
    }

    #[test]
    fn entries_are_sorted_by_start_time() {
        let (start, _) = week_bounds("2026-12-17").unwrap();
        let day = start + 2 * DAY_MILLIS;
        let entries = vec![
            worklog("t-later", "10001", day + 14 * 3_600_000, 1800),
            worklog("t-earlier", "10001", day + 8 * 3_600_000, 1800),
            worklog("t-tie", "10001", day + 8 * 3_600_000, 1800),
        ];
        let week = week_summary("2026-12-17", &entries, &lookup(), 1000).unwrap();
        let ids: Vec<&str> = week.days[2].entries.iter().map(|e| e.tempo_id.as_str()).collect();
        assert_eq!(ids, vec!["t-earlier", "t-tie", "t-later"]);
        assert_eq!(week.target_seconds, 5000);
    }

    #[test]
    fn invalid_dates_and_target_clamping() {
        assert!(week_bounds("2026-02-30").is_none());
        assert!(week_bounds("2026-2-3").is_none());
        assert!(week_bounds("not a date").is_none());
        assert!(week_summary("2026-13-01", &[], &HashMap::new(), 0).is_none());
        assert!(week_bounds("2028-02-29").is_some());
        assert_eq!(week_dates("2026-12-20"), Some(("2026-12-14".to_owned(), "2026-12-20".to_owned())));
        assert_eq!(week_dates("2026-12-14"), Some(("2026-12-14".to_owned(), "2026-12-20".to_owned())));
        assert_eq!(week_dates("2026-02-30"), None);
        let week = week_summary("2028-02-29", &[], &HashMap::new(), u32::MAX).unwrap();
        assert_eq!(week.days[0].target_seconds, TEMPO_DAILY_TARGET_MAX);
    }
}
