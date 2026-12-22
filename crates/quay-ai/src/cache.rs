//! Pure helpers for the AI result cache.

use sha2::{Digest, Sha256};

use crate::settings::ProviderKind;

/// The features that can be cached. Tidy up is always manual but still cached.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Feature {
    Summary,
    Tidy,
    Similar,
    Timesheet,
}

impl Feature {
    #[must_use]
    pub fn key(self) -> &'static str {
        match self {
            Self::Summary => "summary",
            Self::Tidy => "tidy",
            Self::Similar => "similar",
            Self::Timesheet => "timesheet",
        }
    }
}

/// A cache key: hex SHA-256 over feature, provider, model, prompt version
/// and the redacted input. Lengths are prefixed so fields can't run into
/// each other.
#[must_use]
pub fn cache_key(
    feature: Feature,
    provider: ProviderKind,
    model: &str,
    prompt_version: &str,
    redacted_input: &str,
) -> String {
    let mut hasher = Sha256::new();
    for part in [feature.key(), provider_name(provider), model, prompt_version, redacted_input] {
        hasher.update(part.len().to_string().as_bytes());
        hasher.update(b":");
        hasher.update(part.as_bytes());
        hasher.update(b"|");
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn provider_name(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::ChatGpt => "chatgpt",
        ProviderKind::OpenCodeGo => "opencode-go",
        ProviderKind::OpenCodeZen => "opencode-zen",
        ProviderKind::Other => "other",
    }
}

/// Expiry timestamp for a new cache entry.
#[must_use]
pub fn expires_at(now_ms: i64, ttl_days: u32) -> i64 {
    now_ms.saturating_add(i64::from(ttl_days.max(1)).saturating_mul(86_400_000))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_is_deterministic_and_has_no_raw_input() {
        let key = cache_key(Feature::Summary, ProviderKind::OpenCodeGo, "glm-5.3", "1", "Secret text");
        assert_eq!(key.len(), 64);
        assert!(key.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(key, cache_key(Feature::Summary, ProviderKind::OpenCodeGo, "glm-5.3", "1", "Secret text"));
        assert!(!key.contains("Secret"));
    }

    #[test]
    fn key_changes_with_every_component() {
        let base = cache_key(Feature::Summary, ProviderKind::OpenCodeGo, "glm-5.3", "1", "input");
        assert_ne!(base, cache_key(Feature::Tidy, ProviderKind::OpenCodeGo, "glm-5.3", "1", "input"));
        assert_ne!(base, cache_key(Feature::Summary, ProviderKind::OpenCodeZen, "glm-5.3", "1", "input"));
        assert_ne!(base, cache_key(Feature::Summary, ProviderKind::OpenCodeGo, "kimi-k3", "1", "input"));
        assert_ne!(base, cache_key(Feature::Summary, ProviderKind::OpenCodeGo, "glm-5.3", "2", "input"));
        assert_ne!(base, cache_key(Feature::Summary, ProviderKind::OpenCodeGo, "glm-5.3", "1", "Input"));
        // Delimiters stop field boundaries colliding.
        assert_ne!(
            cache_key(Feature::Summary, ProviderKind::Other, "a|b", "1", "c"),
            cache_key(Feature::Summary, ProviderKind::Other, "a", "1", "b|c")
        );
    }

    #[test]
    fn expiry_is_ttl_days_from_now() {
        assert_eq!(expires_at(1_000, 7), 1_000 + 7 * 86_400_000);
        assert_eq!(expires_at(1_000, 0), 1_000 + 86_400_000);
    }
}
