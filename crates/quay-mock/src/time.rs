//! Timestamp formatting and parsing helpers. Everything here works in UTC.

use time::format_description::FormatItem;
use time::macros::format_description;
use time::{Date, OffsetDateTime, PrimitiveDateTime, Time};

/// Jira REST timestamp: `2026-12-17T16:41:07.118+0000`.
const JIRA_FORMAT: &[FormatItem<'static>] =
    format_description!("[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]+0000");
/// Tempo timestamp: `2026-12-17T08:30:00Z`.
const TEMPO_DATETIME_FORMAT: &[FormatItem<'static>] =
    format_description!("[year]-[month]-[day]T[hour]:[minute]:[second]Z");
/// Tempo date: `2026-12-17`.
const DATE_FORMAT: &[FormatItem<'static>] = format_description!("[year]-[month]-[day]");
/// Tempo start time: `08:30:00`.
const TIME_FORMAT: &[FormatItem<'static>] = format_description!("[hour]:[minute]:[second]");
/// JSM friendly timestamp: `17 Dec 2026 16:41`.
const FRIENDLY_FORMAT: &[FormatItem<'static>] =
    format_description!("[day padding:none] [month repr:short] [year] [hour]:[minute]");

fn to_datetime(millis: i64) -> OffsetDateTime {
    let nanos = i128::from(millis) * 1_000_000;
    OffsetDateTime::from_unix_timestamp_nanos(nanos).unwrap_or(OffsetDateTime::UNIX_EPOCH)
}

/// Formats epoch millis the way Jira REST v3 writes timestamps.
pub(crate) fn jira_timestamp(millis: i64) -> String {
    to_datetime(millis).format(JIRA_FORMAT).unwrap_or_default()
}

/// Formats epoch millis the way Tempo v4 writes `createdAt`/`updatedAt`.
pub(crate) fn tempo_datetime(millis: i64) -> String {
    to_datetime(millis).format(TEMPO_DATETIME_FORMAT).unwrap_or_default()
}

/// Formats epoch millis as a Tempo `startDate` (`YYYY-MM-DD`).
pub(crate) fn tempo_date(millis: i64) -> String {
    to_datetime(millis).format(DATE_FORMAT).unwrap_or_default()
}

/// Formats epoch millis for JSM's `created.friendly` field.
pub(crate) fn friendly_timestamp(millis: i64) -> String {
    to_datetime(millis).format(FRIENDLY_FORMAT).unwrap_or_default()
}

/// Parses a JQL date literal (`yyyy-MM-dd HH:mm`, `yyyy-MM-dd HH:mm:ss` or
/// `yyyy-MM-dd`) as UTC.
pub(crate) fn parse_jql_datetime(input: &str) -> Option<i64> {
    let trimmed = input.trim();
    let formats: &[&[FormatItem<'static>]] = &[
        format_description!("[year]-[month]-[day] [hour]:[minute]"),
        format_description!("[year]-[month]-[day] [hour]:[minute]:[second]"),
    ];
    for format in formats {
        if let Ok(parsed) = PrimitiveDateTime::parse(trimmed, *format) {
            return parsed.assume_utc().unix_timestamp().checked_mul(1_000);
        }
    }
    let date = Date::parse(trimmed, DATE_FORMAT).ok()?;
    date.midnight().assume_utc().unix_timestamp().checked_mul(1_000)
}

/// Parses a `YYYY-MM-DD` date.
pub(crate) fn parse_date(input: &str) -> Option<Date> {
    Date::parse(input.trim(), DATE_FORMAT).ok()
}

/// Parses Jira's documented custom field date-time shape only:
/// `yyyy-MM-dd'T'HH:mm:ss.SSS±HHMM` (for example `2027-03-04T10:15:00.000+0000`),
/// with no colon in the offset and no `Z`.
/// <https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-fields/>
pub(crate) fn parse_iso_datetime(input: &str) -> Option<OffsetDateTime> {
    let trimmed = input.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() != 28
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || bytes[19] != b'.'
        || (bytes[23] != b'+' && bytes[23] != b'-')
    {
        return None;
    }
    for (index, byte) in bytes.iter().enumerate() {
        let punctuation = matches!(index, 4 | 7 | 10 | 13 | 16 | 19 | 23);
        if !punctuation && !byte.is_ascii_digit() {
            return None;
        }
    }
    let date = Date::parse(&trimmed[..10], DATE_FORMAT).ok()?;
    let hour: u8 = trimmed[11..13].parse().ok()?;
    let minute: u8 = trimmed[14..16].parse().ok()?;
    let second: u8 = trimmed[17..19].parse().ok()?;
    let millis: u16 = trimmed[20..23].parse().ok()?;
    let time = Time::from_hms_milli(hour, minute, second, millis).ok()?;
    let offset_hours: i32 = trimmed[24..26].parse().ok()?;
    let offset_minutes: i32 = trimmed[26..28].parse().ok()?;
    if offset_hours > 23 || offset_minutes > 59 {
        return None;
    }
    let sign = if bytes[23] == b'-' { -1 } else { 1 };
    let offset = time::UtcOffset::from_hms(
        i8::try_from(sign * offset_hours).ok()?,
        i8::try_from(sign * offset_minutes).ok()?,
        0,
    )
    .ok()?;
    Some(PrimitiveDateTime::new(date, time).assume_offset(offset))
}

/// True when `input` is a `HH:MM:SS` time.
pub(crate) fn is_valid_time(input: &str) -> bool {
    Time::parse(input.trim(), TIME_FORMAT).is_ok()
}

/// Turns a date and time pair into epoch millis interpreted as UTC.
pub(crate) fn date_time_to_millis(date: &str, time_str: &str) -> Option<i64> {
    let date = parse_date(date)?;
    let time = Time::parse(time_str.trim(), TIME_FORMAT).ok()?;
    PrimitiveDateTime::new(date, time).assume_utc().unix_timestamp().checked_mul(1_000)
}

#[cfg(test)]
mod tests {
    use super::*;

    // 2026-12-17T16:41:07.118Z
    const SAMPLE: i64 = 1_797_525_667_118;

    #[test]
    fn jira_timestamp_has_millis_and_offset() {
        assert_eq!(jira_timestamp(SAMPLE), "2026-12-17T16:41:07.118+0000");
    }

    #[test]
    fn tempo_formats_split_date_and_time() {
        assert_eq!(tempo_datetime(SAMPLE), "2026-12-17T16:41:07Z");
        assert_eq!(tempo_date(SAMPLE), "2026-12-17");
        assert_eq!(friendly_timestamp(SAMPLE), "17 Dec 2026 16:41");
    }

    #[test]
    fn jql_datetime_round_trips() {
        let millis = parse_jql_datetime("2026-12-17 16:41").unwrap();
        assert_eq!(millis, 1_797_525_660_000);
        assert_eq!(parse_jql_datetime("2026-12-17 16:41:07").unwrap(), 1_797_525_667_000);
        assert_eq!(parse_jql_datetime("2026-12-17").unwrap(), 1_797_465_600_000);
        assert!(parse_jql_datetime("not a date").is_none());
    }

    #[test]
    fn custom_field_datetime_accepts_only_the_documented_shape() {
        assert!(parse_iso_datetime("2027-03-04T10:15:00.000+0000").is_some());
        assert!(parse_iso_datetime("2027-03-04T10:15:00.000-0500").is_some());
        for invalid in [
            "2027-03-04T10:15:00.000+00:00",
            "2027-03-04T10:15:00.000Z",
            "2027-03-04T10:15:00+0000",
            "2027-03-04T10:15:00",
            "2027-02-30T10:15:00.000+0000",
        ] {
            assert!(parse_iso_datetime(invalid).is_none(), "{invalid} should be rejected");
        }
    }

    #[test]
    fn date_time_pair_converts_to_millis() {
        let millis = date_time_to_millis("2026-12-17", "08:30:00").unwrap();
        assert_eq!(millis, 1_797_496_200_000);
        assert_eq!(tempo_datetime(millis), "2026-12-17T08:30:00Z");
    }
}
