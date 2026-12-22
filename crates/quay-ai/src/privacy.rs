//! The privacy pipeline that runs before every AI request.
//!
//! Pure and synchronous: no I/O, no clock, no randomness. The same input
//! gives the same placeholders, so tests and "Show what was sent" see exactly
//! what the provider receives.

use std::collections::HashMap;
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use specta::Type;

use crate::settings::PrivacySettings;

/// Names to hide, gathered from the ticket and its Space before a request.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PrivacyContext {
    /// Client and Space names. Derived short forms (the first word of a
    /// multi-word name) are hidden with the same placeholder.
    pub client_names: Vec<String>,
    /// People's display names. A unique first name is hidden with the same
    /// placeholder as the full name.
    pub people: Vec<String>,
}

impl PrivacyContext {
    #[must_use]
    pub fn new(client_names: Vec<String>, people: Vec<String>) -> Self {
        Self { client_names, people }
    }
}

/// A placeholder to original value map for one request.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PlaceholderMap {
    entries: Vec<(String, String)>,
}

impl PlaceholderMap {
    /// Puts the original names and contact details back into a result.
    #[must_use]
    pub fn restore(&self, text: &str) -> String {
        let mut out = text.to_owned();
        let mut ordered: Vec<&(String, String)> = self.entries.iter().collect();
        ordered.sort_by_key(|entry| std::cmp::Reverse(entry.0.len()));
        for (placeholder, original) in ordered {
            out = out.replace(placeholder.as_str(), original);
        }
        out
    }

    /// Number of placeholders created.
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// The placeholder pairs, in assignment order, for tests and diagnostics.
    #[must_use]
    pub fn entries(&self) -> &[(String, String)] {
        &self.entries
    }
}

/// The redacted text and the map that swaps placeholders back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Redaction {
    pub text: String,
    pub map: PlaceholderMap,
    /// How many secrets were stripped. Secrets are never restored.
    pub secrets_removed: usize,
}

impl Redaction {
    #[must_use]
    pub fn restore(&self, text: &str) -> String {
        self.map.restore(text)
    }
}

#[derive(Debug, Default)]
struct Counters {
    client: usize,
    person: usize,
    email: usize,
    phone: usize,
}

struct MapBuilder {
    map: PlaceholderMap,
    /// lowercase alias -> placeholder
    assigned: HashMap<String, String>,
    counters: Counters,
}

impl MapBuilder {
    fn new() -> Self {
        Self { map: PlaceholderMap::default(), assigned: HashMap::new(), counters: Counters::default() }
    }

    fn client_placeholder(&mut self, original: &str) -> String {
        let key = original.to_lowercase();
        if let Some(existing) = self.assigned.get(&key) {
            return existing.clone();
        }
        let placeholder = format!("Client {}", client_label(self.counters.client));
        self.counters.client += 1;
        self.assigned.insert(key, placeholder.clone());
        self.map.entries.push((placeholder.clone(), original.to_owned()));
        placeholder
    }

    fn person_placeholder(&mut self, original: &str) -> String {
        let key = original.to_lowercase();
        if let Some(existing) = self.assigned.get(&key) {
            return existing.clone();
        }
        self.counters.person += 1;
        let placeholder = format!("[Person {}]", self.counters.person);
        self.assigned.insert(key, placeholder.clone());
        self.map.entries.push((placeholder.clone(), original.to_owned()));
        placeholder
    }

    fn email_placeholder(&mut self, original: &str) -> String {
        let key = format!("email:{}", original.to_lowercase());
        if let Some(existing) = self.assigned.get(&key) {
            return existing.clone();
        }
        self.counters.email += 1;
        let placeholder = format!("[Email {}]", self.counters.email);
        self.assigned.insert(key, placeholder.clone());
        self.map.entries.push((placeholder.clone(), original.to_owned()));
        placeholder
    }

    fn phone_placeholder(&mut self, original: &str) -> String {
        let key = format!("phone:{}", digits_only(original));
        if let Some(existing) = self.assigned.get(&key) {
            return existing.clone();
        }
        self.counters.phone += 1;
        let placeholder = format!("[Phone {}]", self.counters.phone);
        self.assigned.insert(key, placeholder.clone());
        self.map.entries.push((placeholder.clone(), original.to_owned()));
        placeholder
    }
}

fn client_label(mut index: usize) -> String {
    let mut out = String::new();
    loop {
        let ch = char::from(b'A' + (index % 26) as u8);
        out.insert(0, ch);
        if index < 26 {
            break;
        }
        index = index / 26 - 1;
    }
    out
}

/// Redacts one string according to the current privacy settings.
#[must_use]
pub fn redact(text: &str, context: &PrivacyContext, settings: &PrivacySettings) -> Redaction {
    let mut builder = MapBuilder::new();
    let mut out = text.to_owned();
    let mut secrets_removed = 0usize;

    if settings.hide_secrets {
        let (cleaned, count) = strip_secrets(&out);
        out = cleaned;
        secrets_removed += count;
    }
    if settings.hide_contacts {
        out = replace_emails(&out, &mut builder);
        out = replace_phone(&out, &mut builder);
    }
    if settings.hide_names {
        out = replace_names(&out, &context.client_names, &mut builder, AliasKind::Client);
    }
    if settings.hide_people {
        out = replace_people(&out, &context.people, &mut builder);
    }

    Redaction { text: out, map: builder.map, secrets_removed }
}

fn replace_phone(text: &str, builder: &mut MapBuilder) -> String {
    let regex = phone_regex();
    let mut out = String::with_capacity(text.len());
    let mut last = 0usize;
    for m in regex.find_iter(text) {
        let candidate = m.as_str();
        let digits = digits_only(candidate).len();
        if !(9..=15).contains(&digits) {
            continue;
        }
        out.push_str(&text[last..m.start()]);
        let placeholder = builder.phone_placeholder(candidate);
        out.push_str(&placeholder);
        last = m.end();
    }
    out.push_str(&text[last..]);
    out
}

fn replace_emails(text: &str, builder: &mut MapBuilder) -> String {
    let regex = email_regex();
    let mut out = String::with_capacity(text.len());
    let mut last = 0usize;
    for m in regex.find_iter(text) {
        if m.start() < last {
            continue;
        }
        out.push_str(&text[last..m.start()]);
        let placeholder = builder.email_placeholder(m.as_str());
        out.push_str(&placeholder);
        last = m.end();
    }
    out.push_str(&text[last..]);
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AliasKind {
    Client,
    Person,
}

fn replace_names(text: &str, names: &[String], builder: &mut MapBuilder, kind: AliasKind) -> String {
    // Reserve placeholders in context order so they are stable and readable.
    for raw in names {
        let name = raw.trim();
        if name.chars().count() >= 2 {
            let _ = builder.client_placeholder(name);
        }
    }
    // Longest names first so "Halden Logistics" wins over "Halden".
    let mut patterns: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for raw in names {
        let name = raw.trim();
        if name.chars().count() < 2 {
            continue;
        }
        if seen.insert(name.to_lowercase()) {
            patterns.push(name.to_owned());
        }
        if kind == AliasKind::Client
            && let Some(first) = name.split_whitespace().next()
            && first.len() >= 4
            && first != name
            && first.chars().all(char::is_alphabetic)
            && seen.insert(first.to_lowercase())
        {
            patterns.push(first.to_owned());
        }
    }
    if kind == AliasKind::Person {
        // Only add a first name when it belongs to exactly one person.
        let mut first_counts: HashMap<String, usize> = HashMap::new();
        for name in names {
            if let Some(first) = name.split_whitespace().next()
                && name.contains(' ')
                && first.chars().count() >= 3
                && first.chars().all(char::is_alphabetic)
            {
                *first_counts.entry(first.to_lowercase()).or_default() += 1;
            }
        }
        for name in names {
            let trimmed = name.trim();
            let mut parts = trimmed.split_whitespace();
            if let (Some(first), Some(_)) = (parts.next(), parts.next())
                && first.chars().count() >= 3
                && first.chars().all(char::is_alphabetic)
                && first_counts.get(&first.to_lowercase()).copied() == Some(1)
                && seen.insert(first.to_lowercase())
            {
                patterns.push(first.to_owned());
            }
        }
    }
    patterns.sort_by(|a, b| b.len().cmp(&a.len()).then(a.cmp(b)));

    let mut out = text.to_owned();
    for pattern in patterns {
        if out.to_lowercase().contains(&pattern.to_lowercase()) {
            // Same placeholder for an alias as its full name: look up by
            // canonical name when the alias was derived.
            let canonical = canonical_for(&pattern, names, kind);
            let placeholder = match kind {
                AliasKind::Client => builder.client_placeholder(&canonical),
                AliasKind::Person => builder.person_placeholder(&canonical),
            };
            out = replace_case_insensitive(&out, &pattern, &placeholder);
        }
    }
    out
}

/// Finds the full name a derived alias came from.
fn canonical_for(pattern: &str, names: &[String], kind: AliasKind) -> String {
    let lower = pattern.to_lowercase();
    for raw in names {
        let trimmed = raw.trim();
        if trimmed.to_lowercase() == lower {
            return trimmed.to_owned();
        }
        if kind == AliasKind::Client
            && trimmed.split_whitespace().next().is_some_and(|first| first.to_lowercase() == lower)
        {
            return trimmed.to_owned();
        }
    }
    pattern.to_owned()
}

fn replace_people(text: &str, people: &[String], builder: &mut MapBuilder) -> String {
    // Reserve placeholders in context order so they are stable and readable.
    for raw in people {
        let name = raw.trim();
        if name.chars().count() >= 2 {
            let _ = builder.person_placeholder(name);
        }
    }
    // Full names and unique first names.
    let mut patterns: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut first_counts: HashMap<String, usize> = HashMap::new();
    for raw in people {
        let name = raw.trim();
        if let Some(first) = name.split_whitespace().next()
            && name.contains(' ')
        {
            *first_counts.entry(first.to_lowercase()).or_default() += 1;
        }
    }
    for raw in people {
        let name = raw.trim();
        if name.chars().count() >= 2 && seen.insert(name.to_lowercase()) {
            patterns.push(name.to_owned());
        }
    }
    for raw in people {
        let name = raw.trim();
        let mut parts = name.split_whitespace();
        if let (Some(first), Some(_)) = (parts.next(), parts.next())
            && first.chars().count() >= 3
            && first.chars().all(char::is_alphabetic)
            && first_counts.get(&first.to_lowercase()).copied() == Some(1)
            && seen.insert(first.to_lowercase())
        {
            patterns.push(first.to_owned());
        }
    }
    patterns.sort_by(|a, b| b.len().cmp(&a.len()).then(a.cmp(b)));

    let mut out = text.to_owned();
    for pattern in patterns {
        if out.to_lowercase().contains(&pattern.to_lowercase()) {
            let canonical = canonical_person(&pattern, people);
            let placeholder = builder.person_placeholder(&canonical);
            out = replace_case_insensitive(&out, &pattern, &placeholder);
        }
    }
    out
}

fn canonical_person(pattern: &str, people: &[String]) -> String {
    let lower = pattern.to_lowercase();
    for raw in people {
        let trimmed = raw.trim();
        if trimmed.to_lowercase() == lower {
            return trimmed.to_owned();
        }
        if trimmed.split_whitespace().next().is_some_and(|first| first.to_lowercase() == lower) {
            return trimmed.to_owned();
        }
    }
    pattern.to_owned()
}

fn replace_case_insensitive(text: &str, needle: &str, replacement: &str) -> String {
    if needle.is_empty() {
        return text.to_owned();
    }
    let lower_text = text.to_lowercase();
    let lower_needle = needle.to_lowercase();
    // Lowercasing can change byte lengths for some scripts; fall back to a
    // regex escape when offsets don't line up.
    if lower_text.len() != text.len() || lower_needle.len() != needle.len() {
        return replace_with_regex(text, needle, replacement);
    }
    let mut out = String::with_capacity(text.len());
    let mut start = 0usize;
    while let Some(index) = lower_text[start..].find(&lower_needle) {
        let at = start + index;
        out.push_str(&text[start..at]);
        out.push_str(replacement);
        start = at + needle.len();
    }
    out.push_str(&text[start..]);
    out
}

fn replace_with_regex(text: &str, needle: &str, replacement: &str) -> String {
    match regex::RegexBuilder::new(&regex::escape(needle)).case_insensitive(true).build() {
        Ok(re) => re.replace_all(text, replacement).into_owned(),
        Err(_) => text.to_owned(),
    }
}

fn strip_secrets(text: &str) -> (String, usize) {
    let mut out = text.to_owned();
    let mut removed = 0usize;

    // Key/value lines, for example `password: hunter2` or `api_key=abc`.
    let line_regex = secret_line_regex();
    let mut kept = Vec::new();
    for line in out.split_inclusive('\n') {
        if line_regex.is_match(line) {
            removed += 1;
            let newline = if line.ends_with('\n') { "\n" } else { "" };
            kept.push(format!("[Secret]{newline}"));
        } else {
            kept.push(line.to_owned());
        }
    }
    out = kept.concat();

    // Bearer tokens anywhere.
    let bearer = bearer_regex();
    let count = bearer.find_iter(&out).count();
    if count > 0 {
        removed += count;
        out = bearer.replace_all(&out, "[Secret]").into_owned();
    }

    // Inline `key=value` or `password: value` mid-sentence.
    let inline = inline_secret_regex();
    let count = inline.find_iter(&out).count();
    if count > 0 {
        removed += count;
        out = inline.replace_all(&out, "[Secret]").into_owned();
    }

    // High-entropy tokens.
    let token = high_entropy_regex();
    let mut result = String::with_capacity(out.len());
    let mut last = 0usize;
    for m in token.find_iter(&out) {
        let value = m.as_str();
        if is_high_entropy(value) {
            removed += 1;
            result.push_str(&out[last..m.start()]);
            result.push_str("[Secret]");
            last = m.end();
        }
    }
    result.push_str(&out[last..]);
    (result, removed)
}

fn is_high_entropy(token: &str) -> bool {
    let len = token.chars().count();
    if len < 24 {
        return false;
    }
    let has_lower = token.chars().any(|c| c.is_ascii_lowercase());
    let has_upper = token.chars().any(|c| c.is_ascii_uppercase());
    let has_digit = token.chars().any(|c| c.is_ascii_digit());
    let hexish = token.chars().all(|c| c.is_ascii_hexdigit()) && len >= 32;
    if !hexish && !(has_upper && has_lower && has_digit) {
        return false;
    }
    let mut counts = [0usize; 128];
    for c in token.bytes() {
        if (c as usize) < 128 {
            counts[c as usize] += 1;
        }
    }
    let total = len as f64;
    let entropy: f64 = counts
        .iter()
        .filter(|&&n| n > 0)
        .map(|&n| {
            let p = n as f64 / total;
            -p * p.log2()
        })
        .sum();
    entropy >= 3.5
}

fn digits_only(text: &str) -> String {
    text.chars().filter(char::is_ascii_digit).collect()
}

fn email_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")
            .unwrap_or_else(|_| unreachable_regex())
    })
}

fn phone_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\+?\(?\d[\d\s().\-]{7,}\d").unwrap_or_else(|_| unreachable_regex()))
}

fn secret_line_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^\s*(?:[a-z0-9 _-]*)(?:password|passwd|pwd|secret|token|key|api[_-]?key|access[_-]?key|private[_-]?key)\s*[:=]")
            .unwrap_or_else(|_| unreachable_regex())
    })
}

fn inline_secret_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:password|passwd|pwd|secret|token|key|api[_-]?key|access[_-]?key|private[_-]?key)\s*[:=]\s*[^\s,;]+")
            .unwrap_or_else(|_| unreachable_regex())
    })
}

fn bearer_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=\-]{8,}").unwrap_or_else(|_| unreachable_regex())
    })
}

fn high_entropy_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[A-Za-z0-9+/=_.\-]{24,}").unwrap_or_else(|_| unreachable_regex()))
}

fn unreachable_regex() -> Regex {
    Regex::new("a^").unwrap_or_else(|_| panic!("constant regex must compile"))
}

/// Where a sensitive word appeared.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SensitiveLocation {
    Title,
    Description,
    Comment,
}

/// The sensitive word that keeps a ticket away from AI, and where it was.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SensitiveMatch {
    pub word: String,
    pub location: SensitiveLocation,
}

/// Checks a ticket's title, description and comments against the sensitive
/// word list. Blank words are ignored; matching is case-insensitive.
#[must_use]
pub fn find_sensitive(
    title: &str,
    description: &str,
    comments: &[String],
    words: &[String],
) -> Option<SensitiveMatch> {
    let clean: Vec<&str> = words.iter().map(|word| word.trim()).filter(|word| !word.is_empty()).collect();
    let lower_title = title.to_lowercase();
    for word in &clean {
        if lower_title.contains(&word.to_lowercase()) {
            return Some(SensitiveMatch { word: (*word).to_owned(), location: SensitiveLocation::Title });
        }
    }
    let lower_description = description.to_lowercase();
    for word in &clean {
        if lower_description.contains(&word.to_lowercase()) {
            return Some(SensitiveMatch {
                word: (*word).to_owned(),
                location: SensitiveLocation::Description,
            });
        }
    }
    for comment in comments {
        let lower = comment.to_lowercase();
        for word in &clean {
            if lower.contains(&word.to_lowercase()) {
                return Some(SensitiveMatch {
                    word: (*word).to_owned(),
                    location: SensitiveLocation::Comment,
                });
            }
        }
    }
    None
}

/// Removes quoted reply blocks from a public reply before it is used as a
/// style example.
#[must_use]
pub fn strip_quoted(text: &str) -> String {
    let mut out = Vec::new();
    let mut in_original = false;
    for line in text.replace("\r\n", "\n").replace('\r', "\n").lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with('>') {
            continue;
        }
        if trimmed.starts_with("-----Original Message") || trimmed.starts_with("--- Original Message") {
            in_original = true;
            continue;
        }
        if in_original {
            continue;
        }
        // Drop a trailing "On ... wrote:" attribution line.
        if (trimmed.starts_with("On ") && trimmed.ends_with("wrote:"))
            || (trimmed.ends_with("wrote:") && trimmed.contains(" at "))
        {
            continue;
        }
        out.push(line.trim_end().to_owned());
    }
    let joined = out.join("\n");
    joined.trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all_on() -> PrivacySettings {
        PrivacySettings::default()
    }

    fn context() -> PrivacyContext {
        PrivacyContext::new(
            vec!["Halden Logistics".into(), "Brightwell Foods".into()],
            vec!["Mark Ellis".into(), "Priya Nair".into(), "Dana Whitlock".into()],
        )
    }

    #[test]
    fn client_space_and_people_become_stable_placeholders_and_restore() {
        let ctx = context();
        let input = "Halden Logistics (Halden) asked Mark Ellis and Priya to check Brightwell Foods. Mark said hi to PRIYA NAIR and Dana.";
        let red = redact(input, &ctx, &all_on());
        assert_eq!(
            red.text,
            "Client A (Client A) asked [Person 1] and [Person 2] to check Client B. [Person 1] said hi to [Person 2] and [Person 3]."
        );
        assert_eq!(
            red.restore(&red.text),
            "Halden Logistics (Halden Logistics) asked Mark Ellis and Priya Nair to check Brightwell Foods. Mark Ellis said hi to Priya Nair and Dana Whitlock."
        );
        // Placeholders are stable: same original, same placeholder.
        assert_eq!(red.text.matches("Client A").count(), 2);
        assert_eq!(red.text.matches("[Person 1]").count(), 2);
    }

    #[test]
    fn shared_first_names_are_not_aliased_but_full_names_are() {
        let ctx =
            PrivacyContext::new(vec![], vec!["Alex Morgan".into(), "Alex Smith".into(), "Priya Nair".into()]);
        let red = redact("Alex Morgan and Alex Smith met Alex and Priya.", &ctx, &all_on());
        assert_eq!(red.text, "[Person 1] and [Person 2] met Alex and [Person 3].");
        assert_eq!(red.restore(&red.text), "Alex Morgan and Alex Smith met Alex and Priya Nair.");
    }

    #[test]
    fn emails_and_phones_become_stable_placeholders_and_restore() {
        let ctx = PrivacyContext::default();
        let input = "Email mark.ellis@halden.example or call +44 7700 900123. Again mark.ellis@halden.example, 07700 900456.";
        let red = redact(input, &ctx, &all_on());
        assert!(!red.text.contains("mark.ellis@halden.example"));
        assert!(!red.text.contains("7700 900123"));
        assert_eq!(red.text.matches("[Email 1]").count(), 2);
        assert!(red.text.contains("[Phone 1]"));
        assert!(red.text.contains("[Phone 2]"));
        assert!(red.restore(&red.text).contains("mark.ellis@halden.example"));
        assert!(red.restore(&red.text).contains("+44 7700 900123"));
    }

    #[test]
    fn short_number_strings_are_not_phones() {
        let red = redact(
            "Ticket HAL-482 updated 2026-12-18 at 09:30, 45 mins.",
            &PrivacyContext::default(),
            &all_on(),
        );
        assert_eq!(red.text, "Ticket HAL-482 updated 2026-12-18 at 09:30, 45 mins.");
        assert_eq!(red.secrets_removed, 0);
    }

    #[test]
    fn secrets_bearer_lines_and_high_entropy_tokens_are_stripped_and_never_restored() {
        let input = "Authorization: Bearer abcdefghijklmnop12345\npassword: hunter2\napi_key=sk_live_1234567890\nUse key=secretvalue and token: abcdef\nRotated secret token 9fK2mQ7xR4tV8wZ1pL6nB3cD5hJ0aE9u";
        let red = redact(input, &PrivacyContext::default(), &all_on());
        assert!(!red.text.contains("hunter2"));
        assert!(!red.text.contains("abcdefghijklmnop12345"));
        assert!(!red.text.contains("sk_live_1234567890"));
        assert!(!red.text.contains("secretvalue"));
        assert!(!red.text.contains("9fK2mQ7xR4tV8wZ1pL6nB3cD5hJ0aE9u"));
        assert!(red.secrets_removed >= 4);
        assert!(red.text.contains("[Secret]"));
        assert_eq!(red.restore(&red.text), red.text);
    }

    #[test]
    fn ordinary_words_and_urls_are_not_high_entropy_secrets() {
        let input = "See https://halden-logistics.example/support/pages/12345 for the long explanation of what happened.";
        let red = redact(input, &PrivacyContext::default(), &all_on());
        assert!(red.text.contains("https://halden-logistics.example/support/pages/12345"));
        assert_eq!(red.secrets_removed, 0);
    }

    #[test]
    fn toggles_control_each_step() {
        let input = "Halden Logistics, Mark Ellis, helpdesk@example.org, password: hunter2";
        let ctx = context();

        let no_names = PrivacySettings { hide_names: false, ..all_on() };
        let red = redact(input, &ctx, &no_names);
        assert!(red.text.contains("Halden Logistics"));
        assert!(red.text.contains("[Person 1]"));
        assert!(red.text.contains("[Email 1]"));

        let no_people = PrivacySettings { hide_people: false, ..all_on() };
        let red = redact(input, &ctx, &no_people);
        assert!(red.text.contains("Mark Ellis"));
        assert!(red.text.contains("Client A"));

        let no_contacts = PrivacySettings { hide_contacts: false, ..all_on() };
        let red = redact(input, &ctx, &no_contacts);
        assert!(red.text.contains("helpdesk@example.org"));

        let no_secrets = PrivacySettings { hide_secrets: false, ..all_on() };
        let red = redact("password: hunter2", &ctx, &no_secrets);
        assert!(red.text.contains("hunter2"));
    }

    #[test]
    fn placeholders_restore_longest_first() {
        let mut map = PlaceholderMap::default();
        map.entries.push(("[Person 1]".into(), "A".into()));
        map.entries.push(("[Person 10]".into(), "B".into()));
        assert_eq!(map.restore("[Person 10] and [Person 1]"), "B and A");
    }

    #[test]
    fn sensitive_words_match_title_description_and_comments() {
        let words: Vec<String> = vec!["password".into(), "2FA".into(), "MFA".into()];
        let m = find_sensitive("Reset password", "nothing", &[], &words).unwrap();
        assert_eq!(m.word, "password");
        assert_eq!(m.location, SensitiveLocation::Title);

        let m = find_sensitive("Login", "Need 2fa help", &[], &words).unwrap();
        assert_eq!(m.word, "2FA");
        assert_eq!(m.location, SensitiveLocation::Description);

        let m = find_sensitive("Login", "", &["Caller gave their mfa code".into()], &words).unwrap();
        assert_eq!(m.word, "MFA");
        assert_eq!(m.location, SensitiveLocation::Comment);

        assert!(
            find_sensitive("Pallet scanner", "Sync failing", &["Trailing space".into()], &words).is_none()
        );
        assert!(find_sensitive("", "", &[], &["  ".into()]).is_none());
    }

    #[test]
    fn quoted_replies_are_removed_before_style_examples() {
        let text =
            "Thanks Mark, sorted now.\n\nOn Wed, Mark wrote:\n> Can you check?\n> Thanks\n\n> old reply";
        assert_eq!(strip_quoted(text), "Thanks Mark, sorted now.");
        let with_original = "Fixed it.\n-----Original Message-----\nFrom: x\nOld stuff";
        assert_eq!(strip_quoted(with_original), "Fixed it.");
        assert_eq!(strip_quoted("   \n> only quote"), "");
    }

    #[test]
    fn client_labels_walk_a_to_z_then_aa() {
        assert_eq!(client_label(0), "A");
        assert_eq!(client_label(25), "Z");
        assert_eq!(client_label(26), "AA");
        assert_eq!(client_label(27), "AB");
    }

    #[test]
    fn empty_context_and_settings_off_leave_text_unchanged() {
        let input = "Halden Logistics asked Mark Ellis at mark@halden.example about password: x";
        let off = PrivacySettings {
            hide_names: false,
            hide_people: false,
            hide_contacts: false,
            hide_secrets: false,
            show_sent: false,
            ttl_days: 7,
        };
        let red = redact(input, &context(), &off);
        assert_eq!(red.text, input);
        assert!(red.map.is_empty());
        assert_eq!(red.secrets_removed, 0);
    }

    #[test]
    fn phone_with_extension_or_dashes_is_hidden() {
        let red = redact("Call 020-7946-0958 or (020) 7946 0958.", &PrivacyContext::default(), &all_on());
        assert!(!red.text.contains("7946"));
        assert_eq!(red.text, "Call [Phone 1] or [Phone 1].");
    }
}
