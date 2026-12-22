//! Quay's domain types and pure logic. No I/O lives here, so everything can
//! run under Miri.
#![forbid(unsafe_code)]

pub mod actions;
pub mod activity;
pub mod colour;
pub mod dashboard;
pub mod dashboard_share;
pub mod filter;
pub mod integrations;
pub mod model;
pub mod notifications;
pub mod tempo;

pub use activity::{
    ActivityRule, ActivityRuleDraft, ActivityRuleKind, ActivityRuleList, ActivitySpan, RecentActivityApp,
};
pub use integrations::{ExternalItem, ExternalKind, ExternalSource, GoogleTask, GoogleTaskList};
pub use model::*;
pub use tempo::{TEMPO_DAILY_TARGET_DEFAULT, TempoDay, TempoEntry, TempoWeek};
