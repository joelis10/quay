//! AI settings, stored on one page in Settings › AI.

use serde::{Deserialize, Serialize};
use specta::Type;

/// Default daily cap for automatic AI requests.
pub const DAILY_LIMIT_DEFAULT: u32 = 40;
/// Largest daily cap accepted.
pub const DAILY_LIMIT_MAX: u32 = 1000;
/// Default idle cut-off in days for automatic summaries and similar tickets.
pub const IDLE_DAYS_DEFAULT: u32 = 30;
/// Largest idle cut-off accepted. Zero means never skip.
pub const IDLE_DAYS_MAX: u32 = 3650;
/// Default number of messages before the Summarise button appears.
pub const SUMMARY_THRESHOLD_DEFAULT: u8 = 8;
/// Default cache lifetime in days.
pub const CACHE_TTL_DAYS_DEFAULT: u32 = 7;
/// Largest cache lifetime accepted.
pub const CACHE_TTL_DAYS_MAX: u32 = 365;

/// Sensitive words off by default: any ticket mentioning one is kept from AI.
pub const DEFAULT_SENSITIVE_WORDS: &[&str] =
    &["password", "password reset", "credentials", "2FA", "MFA", "login details"];

/// The model used by the ChatGPT plan. The ChatGPT plan has no model picker.
pub const CHATGPT_MODEL: &str = "gpt-5.1";
pub const OPENCODE_GO_MODEL_DEFAULT: &str = "glm-5.3";
pub const OPENCODE_ZEN_MODEL_DEFAULT: &str = "claude-haiku-5-5";

/// Which AI provider is selected.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ProviderKind {
    ChatGpt,
    OpenCodeGo,
    OpenCodeZen,
    Other,
}

impl ProviderKind {
    /// The key used for this provider in [`quay_platform::SecretKind`].
    #[must_use]
    pub fn key_account(self) -> &'static str {
        match self {
            Self::ChatGpt => "chatgpt-tokens",
            Self::OpenCodeGo => "opencode-go-key",
            Self::OpenCodeZen => "opencode-zen-key",
            Self::Other => "other-ai-key",
        }
    }
}

/// When AI is allowed to run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum RunMode {
    Manual,
    Automatic,
}

/// Which Spaces Find similar searches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SimilarScope {
    SameSpace,
    AllSpaces,
}

/// The tones Tidy up offers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TidyTone {
    LikeMe,
    Friendly,
    Formal,
    Brief,
}

/// Other provider connection. The key lives in the keychain, never here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[derive(Default)]
pub struct OtherProviderSettings {
    pub base_url: String,
    pub model: String,
}

/// Privacy switches. Every default is on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PrivacySettings {
    /// Hide client and Space names.
    pub hide_names: bool,
    /// Hide people's names.
    pub hide_people: bool,
    /// Hide emails and phone numbers.
    pub hide_contacts: bool,
    /// Hide passwords, keys and tokens.
    pub hide_secrets: bool,
    /// Offer "Show what was sent" on results.
    pub show_sent: bool,
    /// How long results are kept, in days.
    pub ttl_days: u32,
}

impl Default for PrivacySettings {
    fn default() -> Self {
        Self {
            hide_names: true,
            hide_people: true,
            hide_contacts: true,
            hide_secrets: true,
            show_sent: true,
            ttl_days: CACHE_TTL_DAYS_DEFAULT,
        }
    }
}

/// Everything on the Settings › AI pane. Secrets are not part of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AiSettings {
    pub provider: ProviderKind,
    pub opencode_go_model: String,
    pub opencode_zen_model: String,
    pub other: OtherProviderSettings,
    pub run_mode: RunMode,
    /// Automatic summaries, when `run_mode` is automatic.
    pub auto_summaries: bool,
    /// Automatic similar tickets, when `run_mode` is automatic.
    pub auto_similar: bool,
    /// Automatic timesheet suggestions, when `run_mode` is automatic.
    pub auto_timesheet: bool,
    /// Daily cap for automatic requests.
    pub daily_limit: u32,
    /// Skip tickets idle for more than this many days. Zero means never.
    pub idle_days: u32,
    /// Number of messages before Summarise appears.
    pub summary_threshold: u8,
    pub similar_scope: SimilarScope,
    /// Offer the "Like me" tone.
    pub like_me: bool,
    /// Offer timesheet suggestions.
    pub timesheet_enabled: bool,
    pub privacy: PrivacySettings,
    /// "Keep tickets from AI": tickets mentioning these are never sent.
    pub sensitive_words: Vec<String>,
}

impl Default for AiSettings {
    fn default() -> Self {
        Self {
            provider: ProviderKind::OpenCodeGo,
            opencode_go_model: OPENCODE_GO_MODEL_DEFAULT.to_owned(),
            opencode_zen_model: OPENCODE_ZEN_MODEL_DEFAULT.to_owned(),
            other: OtherProviderSettings::default(),
            run_mode: RunMode::Manual,
            auto_summaries: false,
            auto_similar: false,
            auto_timesheet: false,
            daily_limit: DAILY_LIMIT_DEFAULT,
            idle_days: IDLE_DAYS_DEFAULT,
            summary_threshold: SUMMARY_THRESHOLD_DEFAULT,
            similar_scope: SimilarScope::SameSpace,
            like_me: true,
            timesheet_enabled: true,
            privacy: PrivacySettings::default(),
            sensitive_words: DEFAULT_SENSITIVE_WORDS.iter().map(|word| (*word).to_owned()).collect(),
        }
    }
}

impl AiSettings {
    /// Cleans values that came from the interface or an older settings row.
    pub fn sanitised(mut self) -> Self {
        self.daily_limit = self.daily_limit.clamp(1, DAILY_LIMIT_MAX);
        self.idle_days = self.idle_days.min(IDLE_DAYS_MAX);
        self.summary_threshold = self.summary_threshold.clamp(1, 100);
        self.privacy.ttl_days = self.privacy.ttl_days.clamp(1, CACHE_TTL_DAYS_MAX);
        let mut words: Vec<String> = Vec::new();
        for word in self.sensitive_words {
            let cleaned = word.trim();
            if cleaned.is_empty() || cleaned.chars().count() > 100 {
                continue;
            }
            if words.iter().any(|existing| existing.eq_ignore_ascii_case(cleaned)) {
                continue;
            }
            words.push(cleaned.to_owned());
            if words.len() >= 200 {
                break;
            }
        }
        self.sensitive_words = words;
        self.opencode_go_model = self.opencode_go_model.trim().to_owned();
        self.opencode_zen_model = self.opencode_zen_model.trim().to_owned();
        self.other.base_url = self.other.base_url.trim().trim_end_matches('/').to_owned();
        self.other.model = self.other.model.trim().to_owned();
        self
    }

    /// The model selected for the active provider.
    #[must_use]
    pub fn active_model(&self) -> &str {
        match self.provider {
            ProviderKind::ChatGpt => CHATGPT_MODEL,
            ProviderKind::OpenCodeGo => &self.opencode_go_model,
            ProviderKind::OpenCodeZen => &self.opencode_zen_model,
            ProviderKind::Other => &self.other.model,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_the_plan() {
        let s = AiSettings::default();
        assert_eq!(s.run_mode, RunMode::Manual);
        assert_eq!(s.daily_limit, 40);
        assert_eq!(s.idle_days, 30);
        assert_eq!(s.summary_threshold, 8);
        assert_eq!(s.privacy.ttl_days, 7);
        assert_eq!(
            s.sensitive_words,
            ["password", "password reset", "credentials", "2FA", "MFA", "login details"]
        );
        assert!(s.privacy.hide_names && s.privacy.hide_people && s.privacy.hide_contacts);
        assert!(s.privacy.hide_secrets);
    }

    #[test]
    fn sanitising_clamps_and_dedupes_words() {
        let privacy = PrivacySettings { ttl_days: 0, ..PrivacySettings::default() };
        let s = AiSettings {
            daily_limit: 0,
            summary_threshold: 200,
            privacy,
            other: OtherProviderSettings {
                base_url: " http://localhost:11434/v1/ ".into(),
                model: String::new(),
            },
            sensitive_words: vec![" 2FA ".into(), "2fa".into(), "".into(), "x".repeat(101), "ok".into()],
            ..AiSettings::default()
        };
        let s = s.sanitised();
        assert_eq!(s.daily_limit, 1);
        assert_eq!(s.summary_threshold, 100);
        assert_eq!(s.privacy.ttl_days, 1);
        assert_eq!(s.other.base_url, "http://localhost:11434/v1");
        assert_eq!(s.sensitive_words, ["2FA", "ok"]);
    }
}
