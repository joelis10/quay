//! Jira Cloud and Service Management client, sync loop and rate limiting.
#![forbid(unsafe_code)]
#![recursion_limit = "512"]

pub mod adf;
pub mod avatar;
pub mod client;
pub mod custom_fields;
pub mod error;
pub mod limiter;
mod map;
pub mod media;
mod raw;
pub mod time;

pub use client::{
    EditMeta, EditableField, FieldDef, ISSUE_FIELDS, IssueDetail, IssueRow, IssueTransition, JiraClient,
    MAX_ATTACHMENT_BYTES, Me, Page, RowPage, SpaceAvatar, SpaceAvatarImage, Stamp, TransitionField,
    media_id_from_location,
};
pub use custom_fields::{classify_custom_field, is_hidden_custom_type};
pub use error::{JiraError, Result};
