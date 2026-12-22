//! AI provider layer, prompts, cache and privacy pipeline.
#![forbid(unsafe_code)]

pub mod cache;
pub mod error;
pub mod features;
pub mod oauth;
pub mod privacy;
pub mod provider;
pub mod settings;

pub use error::AiError;
pub use provider::{
    AiHttp, ChatGptProvider, ChatMessage, ChatRequest, GoUsage, ModelOption, OpenAiCompatibleProvider,
    Provider, QUAY_USER_AGENT,
};
pub use settings::{
    AiSettings, OtherProviderSettings, PrivacySettings, ProviderKind, RunMode, SimilarScope, TidyTone,
};
