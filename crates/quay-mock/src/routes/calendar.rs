//! Mock secret iCal feed under `/calendar/{secret}/basic.ics`.

use axum::extract::Path;
use axum::http::StatusCode;
use axum::http::header::{CONTENT_TYPE, HeaderValue};
use axum::response::{IntoResponse, Response};

use crate::CALENDAR_SECRET;

const FEED: &str = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Quay mock//EN\r\nX-WR-CALNAME:Work\r\nBEGIN:VEVENT\r\nUID:mock-standup\r\nSUMMARY:Daily standup\r\nDTSTART;TZID=Europe/London:20261214T093000\r\nDTEND;TZID=Europe/London:20261214T094500\r\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=20261218T235959Z\r\nEXDATE;TZID=Europe/London:20261216T093000\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:mock-standup\r\nRECURRENCE-ID;TZID=Europe/London:20261217T093000\r\nSUMMARY:Daily standup moved\r\nDTSTART;TZID=Europe/London:20261217T100000\r\nDTEND;TZID=Europe/London:20261217T101500\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:mock-offsite\r\nSUMMARY:Team offsite\r\nDTSTART;VALUE=DATE:20261218\r\nDTEND;VALUE=DATE:20261219\r\nLOCATION:Leeds depot\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:mock-ny\r\nSUMMARY:Client call New York\r\nDTSTART;TZID=America/New_York:20261215T090000\r\nDTEND;TZID=America/New_York:20261215T100000\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";

pub(super) async fn feed(Path(secret): Path<String>) -> Response {
    if secret != CALENDAR_SECRET {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    let mut response = FEED.into_response();
    response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/calendar; charset=utf-8"));
    response
}
