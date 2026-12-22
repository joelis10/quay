//! Items from outside Jira and Tempo: calendar events and GitHub activity.
//! Both the Timesheet lane and cached integrations share this shape.

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::Millis;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ExternalSource {
    Github,
    Calendar,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ExternalKind {
    Commit,
    PullRequestOpened,
    PullRequestMerged,
    PullRequestReviewed,
    Event,
}

/// A Google Tasks list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GoogleTaskList {
    pub id: String,
    pub title: String,
}

/// One Google Task, with its due date as epoch milliseconds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GoogleTask {
    pub id: String,
    pub list_id: String,
    pub title: String,
    pub notes: Option<String>,
    /// Due date as epoch milliseconds (Google stores it at UTC midnight).
    pub due: Option<Millis>,
    pub completed: bool,
    pub updated: Millis,
    pub web_view_link: Option<String>,
}

/// One calendar event or GitHub item, normalised for the Timesheet lane.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExternalItem {
    /// Stable id from the source (`sha`, `owner/repo#number-kind`, event UID
    /// plus occurrence start).
    pub id: String,
    pub source: ExternalSource,
    pub kind: ExternalKind,
    pub title: String,
    /// GitHub repository as `owner/name`.
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    /// Start in epoch milliseconds. For all-day events this is local midnight
    /// on the first day, and `end` is local midnight after the last day.
    pub at: Millis,
    /// End in epoch milliseconds for timed events and all-day spans.
    #[serde(default)]
    pub end: Option<Millis>,
    #[serde(default)]
    pub all_day: bool,
    /// Commit body, PR description snippet or event description.
    #[serde(default)]
    pub detail: Option<String>,
    /// Event location.
    #[serde(default)]
    pub location: Option<String>,
    /// Calendar name from `X-WR-CALNAME`, when the feed has one.
    #[serde(default)]
    pub calendar: Option<String>,
    /// Pull request number for GitHub pull request items.
    #[serde(default)]
    pub number: Option<u32>,
}
