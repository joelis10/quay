//! Google Calendar through its secret iCal (`.ics`) address.
//!
//! Parsing is local: RFC 5545 line unfolding, VEVENT properties, `DTSTART` /
//! `DTEND` / `DURATION`, `TZID`, UTC and floating times, all-day dates,
//! `RRULE` (expanded with the `rrule` crate), `EXDATE`, `RDATE` and
//! `RECURRENCE-ID` overrides. Recurrences expand in the event's local wall
//! clock and each occurrence is then resolved through the IANA time zone
//! database (`chrono-tz`), so a weekly 09:00 event stays at 09:00 across a DST
//! change. The secret address never appears in errors or logs.

use std::collections::HashMap;
use std::str::FromStr;
use std::time::Duration;

use chrono::{DateTime, LocalResult, NaiveDate, NaiveDateTime, TimeZone, Utc};
use chrono_tz::Tz;
use quay_core::{ExternalItem, ExternalKind, ExternalSource, Millis};
use reqwest::header::{ACCEPT, HeaderValue, USER_AGENT};
use rrule::{RRuleSet, Unvalidated};
use secrecy::{ExposeSecret, SecretString};
use url::Url;

const MAX_EVENTS: usize = 4000;
const MAX_OCCURRENCES: usize = 2000;
const MAX_DETAIL_CHARS: usize = 4000;
const MAX_TITLE_CHARS: usize = 300;
const MAX_ICS_BYTES: usize = 16 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 64 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum IcalError {
    #[error("invalid calendar address: {0}")]
    InvalidUrl(String),
    #[error("the calendar link did not return a calendar")]
    NotCalendar,
    #[error("the calendar request failed: {0}")]
    Http(u16),
    #[error("network error: {0}")]
    Network(String),
    #[error("the calendar is too large")]
    TooLarge,
}

impl From<reqwest::Error> for IcalError {
    fn from(e: reqwest::Error) -> Self {
        Self::Network(e.without_url().to_string())
    }
}

pub type Result<T> = std::result::Result<T, IcalError>;

/// The IANA time zone of the machine, falling back to UTC.
#[must_use]
pub fn local_timezone() -> Tz {
    iana_time_zone::get_timezone().ok().and_then(|name| Tz::from_str(name.trim()).ok()).unwrap_or(Tz::UTC)
}

/// The calendar's own time zone, from `X-WR-TIMEZONE` or the system zone.
#[must_use]
pub fn feed_timezone(ics: &str, local: Tz) -> Tz {
    for line in ics.lines() {
        if let Some(rest) = line.strip_prefix("X-WR-TIMEZONE")
            && let Some((_, value)) = rest.split_once(':')
            && let Ok(tz) = Tz::from_str(value.trim().trim_matches('"'))
        {
            return tz;
        }
    }
    local
}

#[derive(Debug, Clone)]
pub struct CalendarClient {
    http: reqwest::Client,
    url: Url,
}

impl CalendarClient {
    /// Builds a client for a secret iCal address. The address must be https
    /// (or plain http on loopback, for the local mock). A `webcal://` address
    /// is treated as https.
    pub fn new(address: &SecretString) -> Result<Self> {
        let url = normalise_address(address.expose_secret())?;
        Self::for_url(url)
    }

    fn for_url(url: Url) -> Result<Self> {
        let mut accept = HeaderValue::from_static("text/calendar, */*;q=0.5");
        accept.set_sensitive(true);
        let http = reqwest::Client::builder()
            .default_headers({
                let mut headers = reqwest::header::HeaderMap::new();
                headers.insert(ACCEPT, accept);
                headers.insert(
                    USER_AGENT,
                    HeaderValue::from_static(concat!("Quay/", env!("CARGO_PKG_VERSION"))),
                );
                headers
            })
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .pool_idle_timeout(Duration::from_secs(90))
            .build()?;
        Ok(Self { http, url })
    }

    /// Downloads and validates the feed before saving the address, returning
    /// the calendar's `X-WR-CALNAME` when it has one.
    pub async fn verify(&self) -> Result<Option<String>> {
        let text = self.fetch_text().await?;
        if !looks_like_calendar(&text) {
            return Err(IcalError::NotCalendar);
        }
        Ok(parse_calendar(&text).name.map(|name| name.trim().to_owned()).filter(|name| !name.is_empty()))
    }

    /// Events overlapping the inclusive local date range `[from, to]`,
    /// expanded and converted to epoch millis in the machine's local zone.
    pub async fn events(&self, from: &str, to: &str, local_tz: Tz) -> Result<Vec<ExternalItem>> {
        let (start_date, end_date) = parse_date_range(from, to)
            .ok_or_else(|| IcalError::InvalidUrl("dates must use the YYYY-MM-DD format".into()))?;
        let range_start = local_midnight(start_date, local_tz);
        let range_end = local_midnight(end_date.succ_opt().unwrap_or(end_date), local_tz);
        let text = self.fetch_text().await?;
        if !looks_like_calendar(&text) {
            return Err(IcalError::NotCalendar);
        }
        let tz = feed_timezone(&text, local_tz);
        Ok(parse_events_in_range(&text, range_start, range_end, tz, local_tz))
    }

    async fn fetch_text(&self) -> Result<String> {
        let res = self.http.get(self.url.clone()).send().await?;
        let status = res.status();
        if !status.is_success() {
            return Err(IcalError::Http(status.as_u16()));
        }
        let bytes = res.bytes().await?;
        if bytes.len() > MAX_ICS_BYTES {
            return Err(IcalError::TooLarge);
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
}

/// Parses `YYYY-MM-DD` dates into an inclusive range.
#[must_use]
pub fn parse_date_range(from: &str, to: &str) -> Option<(NaiveDate, NaiveDate)> {
    let from = NaiveDate::parse_from_str(from.trim(), "%Y-%m-%d").ok()?;
    let to = NaiveDate::parse_from_str(to.trim(), "%Y-%m-%d").ok()?;
    if to < from {
        return None;
    }
    Some((from, to))
}

/// The local calendar day (`YYYY-MM-DD`) containing `at` in `tz`.
#[must_use]
pub fn local_day(at: Millis, tz: Tz) -> Option<String> {
    let dt = DateTime::<Utc>::from_timestamp_millis(at)?;
    Some(dt.with_timezone(&tz).date_naive().format("%Y-%m-%d").to_string())
}

/// Inclusive local date window as `(from, to)` strings: `past_days` before
/// today through `future_days` after today.
#[must_use]
pub fn local_window(now: Millis, tz: Tz, past_days: i64, future_days: i64) -> Option<(String, String)> {
    let dt = DateTime::<Utc>::from_timestamp_millis(now)?;
    let today = dt.with_timezone(&tz).date_naive();
    let from = today.checked_sub_signed(chrono::Duration::days(past_days))?;
    let to = today.checked_add_signed(chrono::Duration::days(future_days))?;
    Some((from.format("%Y-%m-%d").to_string(), to.format("%Y-%m-%d").to_string()))
}

/// Local midnight for `date` in `tz`, as a UTC instant.
#[must_use]
pub fn local_midnight(date: NaiveDate, tz: Tz) -> DateTime<Utc> {
    local_instant(date.and_hms_opt(0, 0, 0).unwrap_or_default(), tz)
}

/// Resolves a wall-clock time in `tz` to a UTC instant. Ambiguous times take
/// the earlier offset; times in a spring-forward gap move forward until valid.
#[must_use]
pub fn local_instant(naive: NaiveDateTime, tz: Tz) -> DateTime<Utc> {
    for add_minutes in 0..=180 {
        let candidate = naive + chrono::Duration::minutes(add_minutes);
        match tz.from_local_datetime(&candidate) {
            LocalResult::Single(dt) => return dt.with_timezone(&Utc),
            LocalResult::Ambiguous(a, b) => return a.min(b).with_timezone(&Utc),
            LocalResult::None => {}
        }
    }
    tz.from_utc_datetime(&naive).with_timezone(&Utc)
}

/// Parses events from calendar text overlapping `[range_start, range_end)`.
/// `feed_tz` is the calendar's default time zone (for `X-WR-TIMEZONE`) and
/// `local_tz` is the machine's zone, used for all-day items and floating times.
#[must_use]
pub fn parse_events_in_range(
    ics: &str,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    feed_tz: Tz,
    local_tz: Tz,
) -> Vec<ExternalItem> {
    let parsed = parse_calendar(ics);
    let calendar_name = parsed.name.filter(|n| !n.trim().is_empty());
    let mut groups: HashMap<String, Vec<RawEvent>> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for event in parsed.events {
        let key = event.uid.clone().unwrap_or_else(|| format!("__noid-{}", order.len()));
        if !groups.contains_key(&key) {
            order.push(key.clone());
        }
        groups.entry(key).or_default().push(event);
    }

    let mut out: Vec<ExternalItem> = Vec::new();
    for key in order {
        let Some(events) = groups.get(&key) else { continue };
        let mut master: Option<&RawEvent> = None;
        let mut overrides: Vec<&RawEvent> = Vec::new();
        for event in events {
            if event.recurrence_id.is_some() {
                overrides.push(event);
            } else if master.is_none() {
                master = Some(event);
            }
        }
        let calendar = calendar_name.clone();
        if let Some(master) = master {
            if is_cancelled(master) {
                continue;
            }
            if master.rrule.is_some() || !master.rdates.is_empty() {
                expand_recurring(
                    master,
                    &overrides,
                    range_start,
                    range_end,
                    feed_tz,
                    local_tz,
                    calendar.as_deref(),
                    &mut out,
                );
            } else if let Some(item) = single_event(
                master,
                master.duration_ms,
                range_start,
                range_end,
                feed_tz,
                local_tz,
                calendar.as_deref(),
            ) {
                out.push(item);
            }
        }
        // Overrides without a master stand alone.
        if master.is_none() {
            for event in overrides {
                if is_cancelled(event) {
                    continue;
                }
                if let Some(item) = single_event(
                    event,
                    event.duration_ms.or_else(|| master.and_then(|m| m.duration_ms)),
                    range_start,
                    range_end,
                    feed_tz,
                    local_tz,
                    calendar.as_deref(),
                ) {
                    out.push(item);
                }
            }
        }
    }

    out.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
    out.truncate(MAX_EVENTS);
    out
}

/// Convenience wrapper for a local date range and machine time zone.
#[must_use]
pub fn parse_events(ics: &str, from: &str, to: &str, local_tz: Tz) -> Vec<ExternalItem> {
    let Some((start_date, end_date)) = parse_date_range(from, to) else {
        return Vec::new();
    };
    let range_start = local_midnight(start_date, local_tz);
    let range_end = local_midnight(end_date.succ_opt().unwrap_or(end_date), local_tz);
    let feed_tz = feed_timezone(ics, local_tz);
    parse_events_in_range(ics, range_start, range_end, feed_tz, local_tz)
}

#[allow(clippy::too_many_arguments)]
fn expand_recurring(
    master: &RawEvent,
    overrides: &[&RawEvent],
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    feed_tz: Tz,
    local_tz: Tz,
    calendar: Option<&str>,
    out: &mut Vec<ExternalItem>,
) {
    let Some(start) = master.start.as_ref() else { return };
    let all_day = matches!(start.value, IcalValue::Date(_));
    let base_zone = if all_day { local_tz } else { start.zone(feed_tz, local_tz) };
    let fake_start = start.fake_wall(base_zone, local_tz);
    let Some(fake_start) = fake_start else { return };
    let fake_dtstart = fake_utc(fake_start);

    // Map overrides by the real start of the occurrence they replace.
    let mut replaced: HashMap<Millis, &RawEvent> = HashMap::new();
    for event in overrides {
        if let Some(rid) = &event.recurrence_id {
            let zone = if all_day { local_tz } else { rid.zone(feed_tz, local_tz) };
            if let Some(real) = rid.to_instant(zone, local_tz) {
                replaced.insert(real.timestamp_millis(), *event);
            }
        }
    }

    let duration_ms = if all_day { 0 } else { master.timed_duration_ms(feed_tz, local_tz).unwrap_or(0) };
    let span_days: i64 = if all_day {
        master
            .end
            .as_ref()
            .and_then(|e| e.date())
            .and_then(|end| start.date().map(|s| end.signed_duration_since(s).num_days()))
            .filter(|d| *d >= 1)
            .unwrap_or(1)
    } else {
        0
    };
    let lookback_secs =
        if all_day { (span_days.max(1) + 2) * 86_400 } else { (duration_ms / 1000).max(0) + 86_400 };

    let range_start_wall = range_start.with_timezone(&base_zone).naive_local();
    let range_end_wall = range_end.with_timezone(&base_zone).naive_local();
    let fake_after = fake_utc(range_start_wall - chrono::Duration::seconds(lookback_secs));
    let fake_before = fake_utc(range_end_wall + chrono::Duration::seconds(86_400));

    let mut exdate_fakes: Vec<DateTime<rrule::Tz>> = Vec::new();
    for (value, params) in &master.exdates {
        for time in split_time_list(value, params) {
            if let Some(fake) = time.fake_wall(base_zone, local_tz) {
                exdate_fakes.push(fake_utc(fake));
            }
        }
    }
    let mut rdate_fakes: Vec<DateTime<rrule::Tz>> = Vec::new();
    for (value, params) in &master.rdates {
        for time in split_time_list(value, params) {
            if let Some(fake) = time.fake_wall(base_zone, local_tz) {
                rdate_fakes.push(fake_utc(fake));
            }
        }
    }

    let mut occurrences: Vec<DateTime<rrule::Tz>> = Vec::new();
    if let Some(rule_text) = &master.rrule {
        let rule_text = normalise_until(rule_text, all_day, base_zone);
        let mut set = RRuleSet::new(fake_dtstart);
        match rule_text.parse::<rrule::RRule<Unvalidated>>() {
            Ok(rule) => match rule.validate(fake_dtstart) {
                Ok(valid) => set = set.rrule(valid),
                Err(e) => tracing::debug!("ignoring invalid RRULE: {e}"),
            },
            Err(e) => tracing::debug!("ignoring unreadable RRULE: {e}"),
        }
        for ex in &exdate_fakes {
            set = set.exdate(*ex);
        }
        for rd in &rdate_fakes {
            set = set.rdate(*rd);
        }
        let result = set.after(fake_after).before(fake_before).all(MAX_OCCURRENCES as u16);
        for fake in result.dates {
            if !occurrences.contains(&fake) {
                occurrences.push(fake);
            }
        }
    } else {
        occurrences.push(fake_dtstart);
        for rd in &rdate_fakes {
            if !occurrences.contains(rd) {
                occurrences.push(*rd);
            }
        }
        occurrences.retain(|o| !exdate_fakes.contains(o));
    }
    occurrences.sort();

    let mut emitted_overrides: HashMap<Millis, bool> = HashMap::new();
    for fake in occurrences {
        let wall = fake.with_timezone(&Utc).naive_utc();
        let (at, end, item_all_day) = if all_day {
            let date = wall.date();
            let at = local_midnight(date, local_tz);
            let end_date = date + chrono::Duration::days(span_days);
            let end = local_midnight(end_date, local_tz);
            (at, end, true)
        } else {
            let start = local_instant(wall, base_zone);
            let end = start + chrono::Duration::milliseconds(duration_ms);
            (start, end, false)
        };
        let at_ms = at.timestamp_millis();
        if let Some(override_event) = replaced.get(&at_ms) {
            emitted_overrides.insert(at_ms, true);
            if is_cancelled(override_event) {
                continue;
            }
            if let Some(item) = single_event(
                override_event,
                override_event.duration_ms.or(master.duration_ms),
                range_start,
                range_end,
                feed_tz,
                local_tz,
                calendar,
            ) {
                out.push(item);
            }
            continue;
        }
        if overlaps(at, end, item_all_day, range_start, range_end) {
            let _ = wall;
            out.push(build_item(master, at, end, item_all_day, calendar));
        }
    }

    // An override moved outside the expansion window still needs emitting if
    // it lands inside the requested range.
    for (original_ms, event) in &replaced {
        if emitted_overrides.contains_key(original_ms) || is_cancelled(event) {
            continue;
        }
        if let Some(item) = single_event(
            event,
            event.duration_ms.or(master.duration_ms),
            range_start,
            range_end,
            feed_tz,
            local_tz,
            calendar,
        ) {
            out.push(item);
        }
    }
}

fn fake_utc(naive: NaiveDateTime) -> DateTime<rrule::Tz> {
    DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc).with_timezone(&rrule::Tz::from(Tz::UTC))
}

fn single_event(
    event: &RawEvent,
    fallback_duration: Option<Millis>,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
    feed_tz: Tz,
    local_tz: Tz,
    calendar: Option<&str>,
) -> Option<ExternalItem> {
    let start = event.start.as_ref()?;
    if let IcalValue::Date(date) = &start.value {
        let end_date = event
            .end
            .as_ref()
            .and_then(|e| e.date())
            .filter(|end| *end > *date)
            .or_else(|| {
                fallback_duration.filter(|ms| *ms > 0).map(|ms| *date + chrono::Duration::milliseconds(ms))
            })
            .unwrap_or_else(|| *date + chrono::Duration::days(1));
        let at = local_midnight(*date, local_tz);
        let end = local_midnight(end_date, local_tz);
        if !overlaps(at, end, true, range_start, range_end) {
            return None;
        }
        return Some(build_item(event, at, end, true, calendar));
    }
    let zone = start.zone(feed_tz, local_tz);
    let at = start.to_instant(zone, local_tz)?;
    let end = if let Some(end_time) = &event.end {
        let end_zone = end_time.zone(feed_tz, local_tz);
        end_time.to_instant(end_zone, local_tz).unwrap_or(at)
    } else if let Some(duration) = event.duration_ms.or(fallback_duration) {
        at + chrono::Duration::milliseconds(duration)
    } else {
        at
    };
    if !overlaps(at, end, false, range_start, range_end) {
        return None;
    }
    Some(build_item(event, at, end, false, calendar))
}

fn build_item(
    event: &RawEvent,
    at: DateTime<Utc>,
    end: DateTime<Utc>,
    all_day: bool,
    calendar: Option<&str>,
) -> ExternalItem {
    let at_ms = at.timestamp_millis();
    let title = truncate(
        event.summary.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("(No title)"),
        MAX_TITLE_CHARS,
    );
    let uid = event.uid.clone().unwrap_or_else(|| format!("{title}-{at_ms}"));
    let detail = event
        .description
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(|d| truncate(d, MAX_DETAIL_CHARS));
    let location = event
        .location
        .as_deref()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(|l| truncate(l, MAX_TITLE_CHARS));
    ExternalItem {
        id: format!("ical-{uid}-{at_ms}"),
        source: ExternalSource::Calendar,
        kind: ExternalKind::Event,
        title,
        repo: None,
        url: event.url.clone().filter(|u| u.starts_with("https://") || u.starts_with("http://")),
        at: at_ms,
        end: Some(end.timestamp_millis()),
        all_day,
        detail,
        location,
        calendar: calendar.map(str::to_owned),
        number: None,
    }
}

fn overlaps(
    at: DateTime<Utc>,
    end: DateTime<Utc>,
    all_day: bool,
    range_start: DateTime<Utc>,
    range_end: DateTime<Utc>,
) -> bool {
    if all_day || end <= at {
        at >= range_start && at < range_end
    } else {
        at < range_end && end > range_start
    }
}

fn is_cancelled(event: &RawEvent) -> bool {
    event.status.as_deref().is_some_and(|s| s.eq_ignore_ascii_case("CANCELLED"))
}

fn truncate(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('\u{2026}');
    out
}

fn looks_like_calendar(text: &str) -> bool {
    let trimmed = text.trim_start_matches('\u{feff}').trim_start();
    trimmed.to_ascii_uppercase().contains("BEGIN:VCALENDAR")
}

fn normalise_address(raw: &str) -> Result<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(IcalError::InvalidUrl("empty address".into()));
    }
    let rewritten = if let Some(rest) = trimmed.strip_prefix("webcal://") {
        format!("https://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("webcals://") {
        format!("https://{rest}")
    } else {
        trimmed.to_owned()
    };
    let mut url = Url::parse(&rewritten).map_err(|_| IcalError::InvalidUrl("not a valid URL".into()))?;
    let host = url.host_str().map(str::to_owned).unwrap_or_default();
    let local = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]";
    match url.scheme() {
        "https" => {}
        "http" if local => {}
        _ => return Err(IcalError::InvalidUrl("use an https address".into())),
    }
    if host.is_empty() {
        return Err(IcalError::InvalidUrl("no host".into()));
    }
    url.set_fragment(None);
    Ok(url)
}

type Params = Vec<(String, String)>;

/// One property in a VEVENT.
#[derive(Debug, Clone, Default)]
struct RawEvent {
    uid: Option<String>,
    summary: Option<String>,
    description: Option<String>,
    location: Option<String>,
    url: Option<String>,
    status: Option<String>,
    start: Option<IcalTime>,
    end: Option<IcalTime>,
    duration_ms: Option<Millis>,
    rrule: Option<String>,
    exdates: Vec<(String, Params)>,
    rdates: Vec<(String, Params)>,
    recurrence_id: Option<IcalTime>,
}

impl RawEvent {
    fn timed_duration_ms(&self, feed_tz: Tz, local_tz: Tz) -> Option<Millis> {
        if let Some(duration) = self.duration_ms {
            return Some(duration);
        }
        let start = self.start.as_ref()?;
        let end = self.end.as_ref()?;
        let start_zone = start.zone(feed_tz, local_tz);
        let end_zone = end.zone(feed_tz, local_tz);
        let start_at = start.to_instant(start_zone, local_tz)?;
        let end_at = end.to_instant(end_zone, local_tz)?;
        let ms = (end_at - start_at).num_milliseconds();
        Some(ms.max(0))
    }
}

#[derive(Debug, Clone)]
struct IcalTime {
    value: IcalValue,
    tzid: Option<String>,
}

#[derive(Debug, Clone)]
enum IcalValue {
    Date(NaiveDate),
    Floating(NaiveDateTime),
    Utc(DateTime<Utc>),
    Zoned(NaiveDateTime, String),
}

impl IcalTime {
    fn zone(&self, feed_tz: Tz, local_tz: Tz) -> Tz {
        match &self.value {
            IcalValue::Utc(_) => Tz::UTC,
            IcalValue::Floating(_) => feed_tz,
            IcalValue::Zoned(_, _) => self
                .tzid
                .as_deref()
                .or(match &self.value {
                    IcalValue::Zoned(_, z) => Some(z.as_str()),
                    _ => None,
                })
                .and_then(|z| Tz::from_str(z.trim_matches('"')).ok())
                .unwrap_or(feed_tz),
            IcalValue::Date(_) => local_tz,
        }
    }

    fn to_instant(&self, zone: Tz, local_tz: Tz) -> Option<DateTime<Utc>> {
        match &self.value {
            IcalValue::Date(date) => Some(local_midnight(*date, local_tz)),
            IcalValue::Utc(dt) => Some(*dt),
            IcalValue::Floating(naive) => Some(local_instant(*naive, zone)),
            IcalValue::Zoned(naive, _) => Some(local_instant(*naive, zone)),
        }
    }

    fn date(&self) -> Option<NaiveDate> {
        match &self.value {
            IcalValue::Date(d) => Some(*d),
            IcalValue::Floating(n) | IcalValue::Zoned(n, _) => Some(n.date()),
            IcalValue::Utc(dt) => Some(dt.date_naive()),
        }
    }

    /// The wall-clock time as a fake UTC datetime, used for recurrence
    /// expansion in local time.
    fn fake_wall(&self, base_zone: Tz, _local_tz: Tz) -> Option<NaiveDateTime> {
        match &self.value {
            IcalValue::Date(d) => d.and_hms_opt(0, 0, 0),
            IcalValue::Utc(dt) => Some(dt.with_timezone(&base_zone).naive_local()),
            IcalValue::Floating(n) | IcalValue::Zoned(n, _) => {
                if base_zone == Tz::UTC {
                    Some(*n)
                } else {
                    // Already a wall time in its own zone; keep it as-is.
                    Some(*n)
                }
            }
        }
    }
}

struct ParsedCalendar {
    name: Option<String>,
    events: Vec<RawEvent>,
}

fn parse_calendar(ics: &str) -> ParsedCalendar {
    let lines = unfold(ics);
    let mut events: Vec<RawEvent> = Vec::new();
    let mut name: Option<String> = None;
    let mut stack: Vec<String> = Vec::new();
    let mut current: Option<RawEvent> = None;

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name_part, params, value)) = split_content_line(&line) else { continue };
        let prop = name_part.to_ascii_uppercase();
        if prop == "BEGIN" {
            let comp = value.trim().to_ascii_uppercase();
            if comp == "VEVENT" && current.is_none() {
                current = Some(RawEvent::default());
            }
            stack.push(comp);
            continue;
        }
        if prop == "END" {
            let comp = value.trim().to_ascii_uppercase();
            if comp == "VEVENT"
                && let Some(event) = current.take()
            {
                events.push(event);
            }
            stack.pop();
            continue;
        }
        let in_event = stack.last().map(String::as_str) == Some("VEVENT");
        if !in_event {
            if prop == "X-WR-CALNAME" {
                name = Some(unescape_text(&value));
            }
            continue;
        }
        let Some(event) = current.as_mut() else { continue };
        match prop.as_str() {
            "UID" => event.uid = Some(unescape_text(&value)),
            "SUMMARY" => event.summary = Some(unescape_text(&value)),
            "DESCRIPTION" => event.description = Some(unescape_text(&value)),
            "LOCATION" => event.location = Some(unescape_text(&value)),
            "URL" => event.url = Some(value.trim().to_owned()),
            "STATUS" => event.status = Some(value.trim().to_owned()),
            "DTSTART" => event.start = parse_time_value(&value, &params),
            "DTEND" => event.end = parse_time_value(&value, &params),
            "DURATION" => event.duration_ms = parse_duration_ms(&value),
            "RRULE" => event.rrule = Some(value.trim().to_owned()),
            "EXDATE" => event.exdates.push((value, params)),
            "RDATE" => event.rdates.push((value, params)),
            "RECURRENCE-ID" => event.recurrence_id = parse_time_value(&value, &params),
            _ => {}
        }
    }
    ParsedCalendar { name, events }
}

fn unfold(ics: &str) -> Vec<String> {
    let normalised = ics.replace("\r\n", "\n").replace('\r', "\n");
    let mut out: Vec<String> = Vec::new();
    for raw in normalised.split('\n') {
        if (raw.starts_with(' ') || raw.starts_with('\t'))
            && let Some(last) = out.last_mut()
            && last.len() + raw.len() <= MAX_LINE_BYTES
        {
            last.push_str(&raw[1..]);
        } else if out.len() < 200_000 && !(raw.starts_with(' ') || raw.starts_with('\t')) {
            out.push(raw.to_owned());
        }
    }
    out
}

/// Splits `NAME;PARAM=VALUE:value`, respecting quoted parameter values.
fn split_content_line(line: &str) -> Option<(String, Params, String)> {
    let mut in_quotes = false;
    let mut colon = None;
    for (idx, ch) in line.char_indices() {
        match ch {
            '"' => in_quotes = !in_quotes,
            ':' if !in_quotes => {
                colon = Some(idx);
                break;
            }
            _ => {}
        }
    }
    let colon = colon?;
    let left = &line[..colon];
    let value = line[colon + 1..].to_owned();
    let mut parts = split_params(left);
    let name = if parts.is_empty() { left.to_owned() } else { parts.remove(0) };
    let params = parts
        .into_iter()
        .filter_map(|part| {
            let (key, val) = part.split_once('=')?;
            Some((key.trim().to_ascii_uppercase(), val.trim().trim_matches('"').to_owned()))
        })
        .collect();
    Some((name, params, value))
}

fn split_params(left: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    for ch in left.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                current.push(ch);
            }
            ';' if !in_quotes => {
                out.push(std::mem::take(&mut current));
            }
            _ => current.push(ch),
        }
    }
    out.push(current);
    out
}

fn param<'a>(params: &'a [(String, String)], key: &str) -> Option<&'a str> {
    params.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

fn parse_time_value(value: &str, params: &[(String, String)]) -> Option<IcalTime> {
    let raw = value.trim();
    let tzid = param(params, "TZID").map(str::to_owned);
    let is_date = param(params, "VALUE").is_some_and(|v| v.eq_ignore_ascii_case("DATE"));
    let parsed = if is_date || raw.len() == 8 {
        NaiveDate::parse_from_str(raw, "%Y%m%d").ok().map(IcalValue::Date)
    } else if raw.len() >= 15 {
        let (body, is_utc) = if let Some(stripped) = raw.strip_suffix('Z').or_else(|| raw.strip_suffix('z')) {
            (stripped, true)
        } else {
            (raw, false)
        };
        let naive = parse_naive_datetime(body);
        naive.map(|n| {
            if is_utc {
                IcalValue::Utc(DateTime::<Utc>::from_naive_utc_and_offset(n, Utc))
            } else if let Some(tzid) = &tzid {
                IcalValue::Zoned(n, tzid.clone())
            } else {
                IcalValue::Floating(n)
            }
        })
    } else {
        None
    }?;
    Some(IcalTime { value: parsed, tzid })
}

fn parse_naive_datetime(body: &str) -> Option<NaiveDateTime> {
    let clean = body.trim();
    NaiveDateTime::parse_from_str(clean, "%Y%m%dT%H%M%S")
        .or_else(|_| NaiveDateTime::parse_from_str(clean, "%Y%m%dT%H%M"))
        .ok()
}

fn split_time_list(value: &str, params: &[(String, String)]) -> Vec<IcalTime> {
    value.split(',').filter_map(|part| parse_time_value(part.trim(), params)).collect()
}

fn parse_duration_ms(value: &str) -> Option<Millis> {
    let text = value.trim();
    let rest = text.strip_prefix('P')?;
    let (date_part, time_part) = match rest.split_once('T') {
        Some((d, t)) => (d, Some(t)),
        None => (rest, None),
    };
    let mut total_ms: i64 = 0;
    let mut number = String::new();
    for ch in date_part.chars() {
        if ch.is_ascii_digit() {
            number.push(ch);
            continue;
        }
        let n: i64 = number.parse().ok()?;
        number.clear();
        let factor = match ch {
            'W' => 7 * 86_400_000,
            'D' => 86_400_000,
            _ => return None,
        };
        total_ms = total_ms.checked_add(n.checked_mul(factor)?)?;
    }
    if !number.is_empty() {
        return None;
    }
    if let Some(time) = time_part {
        for ch in time.chars() {
            if ch.is_ascii_digit() {
                number.push(ch);
                continue;
            }
            let n: i64 = number.parse().ok()?;
            number.clear();
            let factor = match ch {
                'H' => 3_600_000,
                'M' => 60_000,
                'S' => 1000,
                _ => return None,
            };
            total_ms = total_ms.checked_add(n.checked_mul(factor)?)?;
        }
        if !number.is_empty() {
            return None;
        }
    }
    Some(total_ms)
}

fn unescape_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('n') | Some('N') => out.push('\n'),
            Some(',') => out.push(','),
            Some(';') => out.push(';'),
            Some('\\') => out.push('\\'),
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}

/// Rewrites UNTIL in an RRULE so it compares against fake-UTC wall clocks in
/// the event's own zone, preserving the intended end instant.
fn normalise_until(rrule: &str, all_day: bool, zone: Tz) -> String {
    let parts: Vec<String> = rrule
        .split(';')
        .map(|part| {
            let Some((key, value)) = part.split_once('=') else { return part.to_owned() };
            if !key.eq_ignore_ascii_case("UNTIL") {
                return part.to_owned();
            }
            let value = value.trim();
            let converted = if all_day && value.len() == 8 {
                NaiveDate::parse_from_str(value, "%Y%m%d")
                    .ok()
                    .map(|d| format!("{}T235959Z", d.format("%Y%m%d")))
            } else if let Some(body) = value.strip_suffix('Z') {
                parse_naive_datetime(body).map(|naive| {
                    let utc = DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc);
                    let local = utc.with_timezone(&zone).naive_local();
                    format!("{}Z", local.format("%Y%m%dT%H%M%S"))
                })
            } else {
                parse_naive_datetime(value).map(|naive| format!("{}Z", naive.format("%Y%m%dT%H%M%S")))
            };
            match converted {
                Some(v) => format!("{key}={v}"),
                None => part.to_owned(),
            }
        })
        .collect();
    parts.join(";")
}

#[cfg(test)]
mod tests {
    use super::*;

    const LONDON: Tz = chrono_tz::Europe::London;
    const NEW_YORK: Tz = chrono_tz::America::New_York;

    fn wrap(body: &str) -> String {
        format!(
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nX-WR-CALNAME:Work\r\n{body}\r\nEND:VCALENDAR\r\n"
        )
    }

    fn ymd_ms(y: i32, m: u32, d: u32, h: u32, min: u32, sec: u32) -> Millis {
        Utc.with_ymd_and_hms(y, m, d, h, min, sec).single().unwrap_or_default().timestamp_millis()
    }

    #[test]
    fn parses_timed_and_all_day_events_in_local_time() {
        let ics = wrap(
            "BEGIN:VEVENT\r\nUID:a\r\nSUMMARY:Standup\r\nDTSTART:20261215T090000Z\r\nDTEND:20261215T093000Z\r\nLOCATION:Room 1\r\nDESCRIPTION:Line one\\nLine two\r\nEND:VEVENT\r\n\
             BEGIN:VEVENT\r\nUID:b\r\nSUMMARY:Offsite\\, team\r\nDTSTART;VALUE=DATE:20261216\r\nDTEND;VALUE=DATE:20261218\r\nEND:VEVENT\r\n",
        );
        let items = parse_events(&ics, "2026-12-14", "2026-12-20", LONDON);
        assert_eq!(items.len(), 2);
        let standup = items.iter().find(|i| i.title == "Standup").unwrap();
        assert_eq!(standup.at, ymd_ms(2026, 12, 15, 9, 0, 0));
        assert_eq!(standup.end, Some(ymd_ms(2026, 12, 15, 9, 30, 0)));
        assert!(!standup.all_day);
        assert_eq!(standup.location.as_deref(), Some("Room 1"));
        assert_eq!(standup.detail.as_deref(), Some("Line one\nLine two"));
        assert_eq!(standup.calendar.as_deref(), Some("Work"));
        assert_eq!(standup.kind, ExternalKind::Event);

        let offsite = items.iter().find(|i| i.title == "Offsite, team").unwrap();
        assert!(offsite.all_day);
        assert_eq!(offsite.at, ymd_ms(2026, 12, 16, 0, 0, 0));
        assert_eq!(offsite.end, Some(ymd_ms(2026, 12, 18, 0, 0, 0)));
    }

    #[test]
    fn converts_tzid_and_floating_times() {
        let ics = wrap(
            "BEGIN:VEVENT\r\nUID:ny\r\nSUMMARY:NY call\r\nDTSTART;TZID=America/New_York:20261215T090000\r\nDTEND;TZID=America/New_York:20261215T100000\r\nEND:VEVENT\r\n\
             BEGIN:VEVENT\r\nUID:float\r\nSUMMARY:Floating lunch\r\nDTSTART:20261215T120000\r\nDURATION:PT45M\r\nEND:VEVENT\r\n",
        );
        let items = parse_events(&ics, "2026-12-15", "2026-12-15", LONDON);
        let ny = items.iter().find(|i| i.title == "NY call").unwrap();
        // 09:00 in New York (EST, UTC-5) is 14:00 UTC.
        assert_eq!(ny.at, ymd_ms(2026, 12, 15, 14, 0, 0));
        assert_eq!(ny.end, Some(ymd_ms(2026, 12, 15, 15, 0, 0)));
        let floating = items.iter().find(|i| i.title == "Floating lunch").unwrap();
        // 12:00 floating is 12:00 in London (GMT in December).
        assert_eq!(floating.at, ymd_ms(2026, 12, 15, 12, 0, 0));
        assert_eq!(floating.end, Some(ymd_ms(2026, 12, 15, 12, 45, 0)));
    }

    #[test]
    fn weekly_recurrence_keeps_local_time_across_dst() {
        // Sundays 09:00 London from 22 March 2026; clocks go forward on 29 March.
        let ics = wrap(
            "BEGIN:VEVENT\r\nUID:weekly\r\nSUMMARY:Weekly review\r\nDTSTART;TZID=Europe/London:20260322T090000\r\nDTEND;TZID=Europe/London:20260322T100000\r\nRRULE:FREQ=WEEKLY;COUNT=4\r\nEND:VEVENT\r\n",
        );
        let items = parse_events(&ics, "2026-03-20", "2026-04-20", LONDON);
        assert_eq!(items.len(), 4);
        // 22 March 09:00 GMT = 09:00 UTC; 29 March 09:00 BST = 08:00 UTC.
        assert_eq!(items[0].at, ymd_ms(2026, 3, 22, 9, 0, 0));
        assert_eq!(items[1].at, ymd_ms(2026, 3, 29, 8, 0, 0));
        assert_eq!(items[2].at, ymd_ms(2026, 4, 5, 8, 0, 0));
        assert_eq!(items[3].at, ymd_ms(2026, 4, 12, 8, 0, 0));
        // Duration stays an hour across the change.
        assert_eq!(items[1].end.map(|e| e - items[1].at), Some(3_600_000));

        // Autumn: clocks go back on 25 October 2026.
        let ics = wrap(
            "BEGIN:VEVENT\r\nUID:autumn\r\nSUMMARY:Weekly review\r\nDTSTART;TZID=Europe/London:20261018T090000\r\nDTEND;TZID=Europe/London:20261018T100000\r\nRRULE:FREQ=WEEKLY;COUNT=3\r\nEND:VEVENT\r\n",
        );
        let items = parse_events(&ics, "2026-10-15", "2026-11-10", LONDON);
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].at, ymd_ms(2026, 10, 18, 8, 0, 0));
        assert_eq!(items[1].at, ymd_ms(2026, 10, 25, 9, 0, 0));
        assert_eq!(items[2].at, ymd_ms(2026, 11, 1, 9, 0, 0));
    }

    #[test]
    fn recurrence_in_another_zone_across_its_own_dst() {
        // America/New_York changes on 8 March 2026: 09:00 EST is 14:00 UTC,
        // 09:00 EDT is 13:00 UTC.
        let ics = wrap(
            "BEGIN:VEVENT\r\nUID:nyweekly\r\nSUMMARY:NY weekly\r\nDTSTART;TZID=America/New_York:20260301T090000\r\nDURATION:PT30M\r\nRRULE:FREQ=WEEKLY;UNTIL=20260315T130000Z\r\nEND:VEVENT\r\n",
        );
        let items = parse_events(&ics, "2026-02-28", "2026-03-20", LONDON);
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].at, ymd_ms(2026, 3, 1, 14, 0, 0));
        assert_eq!(items[1].at, ymd_ms(2026, 3, 8, 13, 0, 0));
        assert_eq!(items[2].at, ymd_ms(2026, 3, 15, 13, 0, 0));
    }

    #[test]
    fn all_day_recurrence_excludes_exdates_and_applies_overrides() {
        let ics = wrap(
            "BEGIN:VEVENT\r\nUID:series\r\nSUMMARY:Daily standup\r\nDTSTART;VALUE=DATE:20261214\r\nRRULE:FREQ=DAILY;COUNT=5\r\nEXDATE;VALUE=DATE:20261216\r\nEND:VEVENT\r\n\
             BEGIN:VEVENT\r\nUID:series\r\nRECURRENCE-ID;VALUE=DATE:20261217\r\nSUMMARY:Standup moved\r\nDTSTART:20261217T110000Z\r\nDTEND:20261217T113000Z\r\nEND:VEVENT\r\n\
             BEGIN:VEVENT\r\nUID:series\r\nRECURRENCE-ID;VALUE=DATE:20261218\r\nSTATUS:CANCELLED\r\nDTSTART;VALUE=DATE:20261218\r\nEND:VEVENT\r\n",
        );
        let items = parse_events(&ics, "2026-12-14", "2026-12-20", LONDON);
        let dates: Vec<i64> = items.iter().map(|i| i.at).collect();
        assert_eq!(
            dates,
            vec![
                ymd_ms(2026, 12, 14, 0, 0, 0),
                ymd_ms(2026, 12, 15, 0, 0, 0),
                ymd_ms(2026, 12, 17, 11, 0, 0),
                // 16 excluded, 18 cancelled, 19 belongs to COUNT=5 (14..=18) no.
            ]
        );
        assert_eq!(items.len(), 3);
        let moved = &items[2];
        assert_eq!(moved.title, "Standup moved");
        assert!(!moved.all_day);
    }

    #[test]
    fn timed_exdate_and_override_and_until() {
        let ics = wrap(
            "BEGIN:VEVENT\r\nUID:t\r\nSUMMARY:Sync\r\nDTSTART;TZID=Europe/London:20261201T100000\r\nDTEND;TZID=Europe/London:20261201T103000\r\nRRULE:FREQ=DAILY;UNTIL=20261205T100000Z\r\nEXDATE;TZID=Europe/London:20261203T100000\r\nEND:VEVENT\r\n\
             BEGIN:VEVENT\r\nUID:t\r\nRECURRENCE-ID;TZID=Europe/London:20261204T100000\r\nSUMMARY:Sync later\r\nDTSTART;TZID=Europe/London:20261204T113000\r\nDTEND;TZID=Europe/London:20261204T120000\r\nEND:VEVENT\r\n",
        );
        let items = parse_events(&ics, "2026-12-01", "2026-12-10", LONDON);
        assert_eq!(items.len(), 4);
        assert_eq!(
            items.iter().map(|i| i.at).collect::<Vec<_>>(),
            vec![
                ymd_ms(2026, 12, 1, 10, 0, 0),
                ymd_ms(2026, 12, 2, 10, 0, 0),
                ymd_ms(2026, 12, 4, 11, 30, 0),
                ymd_ms(2026, 12, 5, 10, 0, 0),
            ]
        );
        assert_eq!(items[2].title, "Sync later");
    }

    #[test]
    fn range_filter_skips_events_outside_and_handles_folding() {
        let ics = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:fold\r\nSUMMARY:A very long \r\n title\r\nDTSTART:20261218T090000Z\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:other\r\nSUMMARY:Elsewhere\r\nDTSTART:20270101T090000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        let items = parse_events(ics, "2026-12-18", "2026-12-18", LONDON);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].title, "A very long title");
    }

    #[test]
    fn monthly_byday_rule_expands() {
        let ics = wrap(
            "BEGIN:VEVENT\r\nUID:m\r\nSUMMARY:Month end\r\nDTSTART;VALUE=DATE:20260131\r\nRRULE:FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3\r\nEND:VEVENT\r\n",
        );
        let items = parse_events(&ics, "2026-01-01", "2026-04-30", LONDON);
        let days: Vec<String> = items
            .iter()
            .map(|i| {
                DateTime::<Utc>::from_timestamp_millis(i.at)
                    .unwrap()
                    .with_timezone(&LONDON)
                    .format("%Y-%m-%d")
                    .to_string()
            })
            .collect();
        assert_eq!(days, vec!["2026-01-31", "2026-02-28", "2026-03-31"]);
    }

    #[test]
    fn duration_parser_handles_forms() {
        assert_eq!(parse_duration_ms("PT1H30M"), Some(5_400_000));
        assert_eq!(parse_duration_ms("P1D"), Some(86_400_000));
        assert_eq!(parse_duration_ms("P1W"), Some(604_800_000));
        assert_eq!(parse_duration_ms("PT45S"), Some(45_000));
        assert_eq!(parse_duration_ms("nonsense"), None);
    }

    #[test]
    fn address_rules_reject_plain_http() {
        let ok = |s: &str| CalendarClient::new(&SecretString::from(s)).is_ok();
        assert!(ok("https://calendar.google.com/calendar/ical/x/basic.ics"));
        assert!(ok("webcal://calendar.google.com/calendar/ical/x/basic.ics"));
        assert!(ok("http://127.0.0.1:4818/calendar/secret.ics"));
        assert!(!ok("http://calendar.google.com/calendar/ical/x/basic.ics"));
        assert!(!ok(""));
        assert!(!ok("file:///etc/passwd"));
    }

    #[test]
    fn local_window_and_day_use_the_zone() {
        // 2026-12-17T23:30:00Z is already 18 December in London? No: GMT in
        // December, so still 17 December there, but 18 December in Auckland.
        let at = ymd_ms(2026, 12, 17, 23, 30, 0);
        assert_eq!(local_day(at, LONDON).as_deref(), Some("2026-12-17"));
        let auckland = chrono_tz::Pacific::Auckland;
        assert_eq!(local_day(at, auckland).as_deref(), Some("2026-12-18"));
        assert_eq!(local_window(at, LONDON, 13, 1), Some(("2026-12-04".into(), "2026-12-18".into())));
    }

    #[test]
    fn local_midnight_handles_new_york_and_london_dst() {
        let d = NaiveDate::from_ymd_opt(2026, 3, 29).unwrap();
        assert_eq!(local_midnight(d, LONDON).timestamp_millis(), ymd_ms(2026, 3, 29, 0, 0, 0));
        let d = NaiveDate::from_ymd_opt(2026, 7, 1).unwrap();
        assert_eq!(local_midnight(d, NEW_YORK).timestamp_millis(), ymd_ms(2026, 7, 1, 4, 0, 0));
    }
}
