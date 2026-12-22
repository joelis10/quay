//! Activity tracking types and rule matching. Platform-neutral and pure, so
//! it can run under Miri.

use serde::{Deserialize, Serialize};
use specta::Type;

/// One recorded stretch of frontmost application use.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySpan {
    pub id: i64,
    pub started: i64,
    pub ended: i64,
    pub app_id: String,
    pub app_name: String,
    /// Window title when accessibility access allowed reading it. May contain
    /// sensitive text, so it stays in the local database.
    pub title: Option<String>,
    /// Page URL for a browser span, when a browser exposes it locally.
    pub url: Option<String>,
    /// Page host/domain for a browser span, e.g. `docs.google.com`.
    pub site: Option<String>,
    /// Set on a span recorded while Quay was showing a ticket.
    pub ticket_key: Option<String>,
    /// Ticket summary recorded with `ticket_key`.
    pub ticket_summary: Option<String>,
}

/// Which side of the Apps and sites list a rule belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ActivityRuleList {
    /// Never record matching activity.
    Ignore,
    /// Record only matching activity.
    Only,
}

/// What a rule matches against.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ActivityRuleKind {
    /// An application bundle identifier (or app id on other systems).
    App,
    /// Text contained in a window title, case-insensitive.
    Title,
    /// A website domain, matching the domain and its subdomains.
    Site,
}

/// One entry in the Apps and sites list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ActivityRule {
    pub id: i64,
    pub list: ActivityRuleList,
    pub kind: ActivityRuleKind,
    pub name: String,
    pub value: String,
}

/// A rule before it is stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ActivityRuleDraft {
    pub list: ActivityRuleList,
    pub kind: ActivityRuleKind,
    pub name: String,
    pub value: String,
}

/// A recently seen application, offered as a suggestion when adding a rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RecentActivityApp {
    pub app_id: String,
    pub app_name: String,
    pub last_used: i64,
}

/// A recently seen website, offered as a suggestion when adding a site rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RecentActivitySite {
    pub site: String,
    pub last_used: i64,
}

/// Normalises a domain typed for a rule or recorded from a URL: converts
/// internationalised labels to punycode, lowercases, and removes scheme, path,
/// port, trailing dot and leading `www.`. Punycode labels and TLDs (`xn--`)
/// are accepted. Returns a plain error text when the value isn't a domain.
pub fn normalise_site(value: &str) -> Result<String, String> {
    let invalid = || "Enter a domain, like youtube.com".to_owned();
    let trimmed = value.trim().to_lowercase();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return Err(invalid());
    }
    let after_scheme = match trimmed.find("://") {
        Some(index) => &trimmed[index + 3..],
        None => trimmed.as_str(),
    };
    let after_scheme = after_scheme.strip_prefix("//").unwrap_or(after_scheme);
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = match host_port.rsplit_once(':') {
        Some((host, port)) if !port.is_empty() && port.chars().all(|ch| ch.is_ascii_digit()) => host,
        _ => host_port,
    };
    let host = host.trim_end_matches('.');
    let host =
        if !host.is_ascii() { idna::domain_to_ascii(host).map_err(|_| invalid())? } else { host.to_owned() };
    let host = host.to_lowercase();
    let host = host.strip_prefix("www.").unwrap_or(&host);
    let valid_labels = !host.is_empty()
        && host.len() <= 200
        && host.contains('.')
        && !host.starts_with('-')
        && !host.ends_with('-')
        && !host.contains("..")
        && !host.starts_with('.')
        && !host.ends_with('.');
    if !valid_labels {
        return Err(invalid());
    }
    let labels: Vec<&str> = host.split('.').collect();
    let valid_chars = host.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '.');
    let valid_labels = labels.iter().all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
    });
    let valid_tld = labels.last().is_some_and(|tld| {
        (tld.len() >= 2 && tld.chars().all(|ch| ch.is_ascii_alphabetic()))
            || (tld.starts_with("xn--")
                && tld.len() > 4
                && !tld.ends_with('-')
                && tld.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-'))
    });
    if !valid_chars || !valid_labels || !valid_tld {
        return Err(invalid());
    }
    Ok(host.to_owned())
}

/// Whether `site` is `rule_value` or one of its subdomains (case-insensitive).
#[must_use]
pub fn site_matches(rule_value: &str, site: &str) -> bool {
    let Ok(rule) = normalise_site(rule_value) else {
        return false;
    };
    let Ok(site) = normalise_site(site) else {
        return false;
    };
    site == rule || site.strip_suffix(&rule).is_some_and(|prefix| prefix.ends_with('.'))
}

/// Whether one rule matches an app id and window title. Site rules only match
/// when a site is supplied through [`activity_rule_matches_span`].
#[must_use]
pub fn activity_rule_matches(rule: &ActivityRule, app_id: &str, title: &str) -> bool {
    activity_rule_matches_span(rule, app_id, title, None)
}

/// Whether one rule matches an app id, title or site.
#[must_use]
pub fn activity_rule_matches_span(
    rule: &ActivityRule,
    app_id: &str,
    title: &str,
    site: Option<&str>,
) -> bool {
    let value = rule.value.trim();
    if value.is_empty() {
        return false;
    }
    match rule.kind {
        ActivityRuleKind::App => value.to_lowercase() == app_id.trim().to_lowercase(),
        ActivityRuleKind::Title => {
            let needle = value.to_lowercase();
            !needle.is_empty() && title.to_lowercase().contains(&needle)
        }
        ActivityRuleKind::Site => site.is_some_and(|site| site_matches(value, site)),
    }
}

/// Applies the Apps and sites rules to one span. Ignored rules win over
/// Only-these rules; an empty Only-these list allows everything. In Only-these
/// mode a browser span counts when either its site or its app is listed.
#[must_use]
pub fn activity_allowed_with_site(
    rules: &[ActivityRule],
    app_id: &str,
    title: &str,
    site: Option<&str>,
) -> bool {
    if rules.iter().any(|rule| {
        rule.list == ActivityRuleList::Ignore && activity_rule_matches_span(rule, app_id, title, site)
    }) {
        return false;
    }
    let has_only = rules.iter().any(|rule| rule.list == ActivityRuleList::Only);
    if !has_only {
        return true;
    }
    rules.iter().any(|rule| {
        rule.list == ActivityRuleList::Only && activity_rule_matches_span(rule, app_id, title, site)
    })
}

/// Applies the Apps and sites rules to one app/title span.
#[must_use]
pub fn activity_allowed(rules: &[ActivityRule], app_id: &str, title: &str) -> bool {
    activity_allowed_with_site(rules, app_id, title, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(list: ActivityRuleList, kind: ActivityRuleKind, value: &str) -> ActivityRule {
        ActivityRule { id: 1, list, kind, name: "Rule".into(), value: value.into() }
    }

    #[test]
    fn app_rules_match_bundle_ids_case_insensitively() {
        let rules = vec![rule(ActivityRuleList::Ignore, ActivityRuleKind::App, "com.spotify.client")];
        assert!(!activity_allowed(&rules, "com.spotify.client", "Music"));
        assert!(!activity_allowed(&rules, "COM.Spotify.Client", ""));
        assert!(activity_allowed(&rules, "com.apple.Safari", "Docs"));
    }

    #[test]
    fn title_rules_match_contained_text_case_insensitively() {
        let rules = vec![rule(ActivityRuleList::Ignore, ActivityRuleKind::Title, "Private")];
        assert!(!activity_allowed(&rules, "com.apple.Safari", "Private Browsing"));
        assert!(!activity_allowed(&rules, "com.apple.Safari", "private window"));
        assert!(activity_allowed(&rules, "com.apple.Safari", "Quay"));
        assert!(activity_allowed(&rules, "com.apple.Safari", ""));
    }

    #[test]
    fn ignore_wins_and_only_requires_a_match() {
        let rules = vec![
            rule(ActivityRuleList::Only, ActivityRuleKind::App, "com.google.Chrome"),
            rule(ActivityRuleList::Ignore, ActivityRuleKind::Title, "Secret"),
        ];
        assert!(activity_allowed(&rules, "com.google.Chrome", "Jira"));
        assert!(!activity_allowed(&rules, "com.google.Chrome", "Secret notes"));
        assert!(!activity_allowed(&rules, "com.apple.Terminal", "Jira"));

        let only = vec![rule(ActivityRuleList::Only, ActivityRuleKind::App, "com.microsoft.VSCode")];
        assert!(activity_allowed(&only, "com.microsoft.VSCode", ""));
        assert!(!activity_allowed(&only, "com.apple.Safari", ""));

        assert!(activity_allowed(&[], "anything", "anything"));
    }

    #[test]
    fn site_rules_match_a_domain_and_its_subdomains() {
        let ignore = vec![rule(ActivityRuleList::Ignore, ActivityRuleKind::Site, "YouTube.com")];
        assert!(!activity_allowed_with_site(&ignore, "com.google.Chrome", "Jira", Some("youtube.com")));
        assert!(!activity_allowed_with_site(&ignore, "com.google.Chrome", "Jira", Some("music.youtube.com")));
        assert!(activity_allowed_with_site(&ignore, "com.google.Chrome", "Jira", Some("notyoutube.com")));
        assert!(activity_allowed_with_site(
            &ignore,
            "com.google.Chrome",
            "Jira",
            Some("youtube.com.example")
        ));
        // A rule for a subdomain does not match its parent.
        let sub = vec![rule(ActivityRuleList::Ignore, ActivityRuleKind::Site, "docs.example.com")];
        assert!(!activity_allowed_with_site(&sub, "browser", "", Some("docs.example.com")));
        assert!(activity_allowed_with_site(&sub, "browser", "", Some("example.com")));
        assert!(!activity_allowed_with_site(&sub, "browser", "", Some("www.docs.example.com")));
    }

    #[test]
    fn only_site_mode_allows_a_browser_by_site_or_by_app() {
        let by_site = vec![
            rule(ActivityRuleList::Only, ActivityRuleKind::Site, "youtube.com"),
            rule(ActivityRuleList::Only, ActivityRuleKind::App, "com.microsoft.VSCode"),
        ];
        assert!(activity_allowed_with_site(&by_site, "com.google.Chrome", "Video", Some("www.youtube.com")));
        assert!(activity_allowed_with_site(&by_site, "com.microsoft.VSCode", "main.rs", None));
        assert!(!activity_allowed_with_site(&by_site, "com.google.Chrome", "Docs", Some("docs.google.com")));
        assert!(activity_allowed_with_site(&by_site, "com.apple.Safari", "Video", Some("youtube.com")));
    }

    #[test]
    fn an_ignore_site_rule_wins_over_an_only_app_rule() {
        let rules = vec![
            rule(ActivityRuleList::Only, ActivityRuleKind::App, "com.google.Chrome"),
            rule(ActivityRuleList::Ignore, ActivityRuleKind::Site, "youtube.com"),
        ];
        assert!(activity_allowed_with_site(&rules, "com.google.Chrome", "Docs", Some("docs.google.com")));
        assert!(!activity_allowed_with_site(&rules, "com.google.Chrome", "Video", Some("youtube.com")));
    }

    #[test]
    fn normalise_site_strips_scheme_path_port_and_www() {
        assert_eq!(normalise_site(" YouTube.com ").unwrap(), "youtube.com");
        assert_eq!(normalise_site("https://www.Example.com:443/watch?v=1#t").unwrap(), "example.com");
        assert_eq!(normalise_site("//docs.example.com/path").unwrap(), "docs.example.com");
        assert_eq!(normalise_site("example.com.").unwrap(), "example.com");
        assert!(normalise_site("").is_err());
        assert!(normalise_site("not a domain").is_err());
        assert!(normalise_site("localhost").is_err());
        assert!(normalise_site("-bad.com").is_err());
        assert!(normalise_site("bad..com").is_err());
        assert!(normalise_site("1.2.3.4").is_err());
    }

    #[test]
    fn internationalised_domains_convert_to_punycode_and_punycode_is_accepted() {
        assert_eq!(normalise_site("Bücher.example").unwrap(), "xn--bcher-kva.example");
        assert_eq!(normalise_site("https://www.Bücher.example/path").unwrap(), "xn--bcher-kva.example");
        assert_eq!(normalise_site("xn--bcher-kva.example").unwrap(), "xn--bcher-kva.example");
        assert_eq!(normalise_site("example.xn--p1ai").unwrap(), "example.xn--p1ai");
        assert_eq!(normalise_site("https://münchen.example").unwrap(), "xn--mnchen-3ya.example");
        assert!(site_matches("bücher.example", "www.xn--bcher-kva.example"));
        assert!(site_matches("xn--bcher-kva.example", "shop.bücher.example"));
        assert!(normalise_site("xn--.example").is_err());
        assert!(normalise_site("example.xn--").is_err());
    }

    #[test]
    fn empty_values_and_site_rules_never_match_without_a_site() {
        let rules = vec![
            rule(ActivityRuleList::Ignore, ActivityRuleKind::App, "  "),
            rule(ActivityRuleList::Ignore, ActivityRuleKind::Site, "youtube.com"),
            rule(ActivityRuleList::Ignore, ActivityRuleKind::Title, ""),
        ];
        assert!(activity_allowed(&rules, "", "anything"));
    }
}
