//! Jira's timestamp format: `2026-12-17T16:41:07.118+0000`.

use quay_core::Millis;
use time::OffsetDateTime;
use time::format_description::FormatItem;
use time::macros::format_description;

const JIRA: &[FormatItem<'static>] = format_description!(
    "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3][offset_hour sign:mandatory][offset_minute]"
);
const JIRA_NO_MILLIS: &[FormatItem<'static>] = format_description!(
    "[year]-[month]-[day]T[hour]:[minute]:[second][offset_hour sign:mandatory][offset_minute]"
);
const JQL: &[FormatItem<'static>] = format_description!("[year]-[month]-[day] [hour]:[minute]");

/// Parses a Jira timestamp into epoch milliseconds. Also accepts RFC 3339,
/// which some Service Management endpoints return.
#[must_use]
pub fn parse(s: &str) -> Option<Millis> {
    let dt = OffsetDateTime::parse(s, JIRA)
        .or_else(|_| OffsetDateTime::parse(s, JIRA_NO_MILLIS))
        .or_else(|_| OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339))
        .ok()?;
    i64::try_from(dt.unix_timestamp_nanos() / 1_000_000).ok()
}

/// Formats epoch milliseconds for a JQL date comparison, in UTC.
///
/// JQL dates are interpreted in the user's Jira time zone, so callers must
/// pair this with a `-1h`-style safety margin or convert to the profile's
/// zone. The sync loop subtracts a margin and dedupes by `updated`.
#[must_use]
pub fn jql_utc(ms: Millis) -> String {
    OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .ok()
        .and_then(|dt| dt.format(JQL).ok())
        .unwrap_or_else(|| "1970-01-01 00:00".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_jira_format() {
        assert_eq!(parse("1970-01-01T00:00:01.500+0000"), Some(1500));
        assert_eq!(parse("1970-01-01T01:00:00.000+0100"), Some(0));
        assert_eq!(parse("2026-12-17T16:41:07.118-0500"), parse("2026-12-17T21:41:07.118+0000"));
    }

    #[test]
    fn parses_without_millis_and_rfc3339() {
        assert_eq!(parse("1970-01-01T00:00:02+0000"), Some(2000));
        assert_eq!(parse("1970-01-01T00:00:02Z"), Some(2000));
    }

    #[test]
    fn rejects_garbage() {
        assert_eq!(parse("yesterday"), None);
        assert_eq!(parse(""), None);
    }

    #[test]
    fn formats_jql() {
        assert_eq!(jql_utc(0), "1970-01-01 00:00");
        assert_eq!(jql_utc(90 * 60 * 1000), "1970-01-01 01:30");
    }
}
