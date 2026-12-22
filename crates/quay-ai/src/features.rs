//! Prompts and response parsing for the four AI features.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use specta::Type;

use crate::error::AiError;
use crate::provider::ChatMessage;
use crate::settings::TidyTone;

/// Bumped whenever a prompt changes, so cached results are not reused.
pub const PROMPT_VERSION: &str = "2";

/// Most highlights a similar match may show.
pub const MAX_HIGHLIGHTS: usize = 3;
/// Longest highlight, in characters.
pub const MAX_HIGHLIGHT_CHARS: usize = 80;

pub const SUMMARY_SYSTEM: &str = "You are an AI assistant inside Quay, a support desk app. Follow the user's instructions exactly. Use British English.";
pub const TIDY_SYSTEM_END: &str = "Output only the rewritten reply, with no preamble or quotation marks.";

/// One open action from a thread summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SummaryAction {
    /// `us` or `client`.
    pub side: String,
    pub text: String,
}

/// The structured thread summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SummaryContent {
    pub happened: Vec<String>,
    pub actions: Vec<SummaryAction>,
}

/// Which side a [similar] match's strength is shown as.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SimilarStrength {
    Strong,
    Related,
}

/// A candidate comment for the ranking prompt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptComment {
    pub id: String,
    pub author: String,
    pub when: String,
    pub text: String,
}

/// A candidate ticket for the ranking prompt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptCandidate {
    pub key: String,
    pub summary: String,
    pub comments: Vec<PromptComment>,
}

/// One row the model picked from the candidates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RankChoice {
    pub key: String,
    pub comment_id: Option<String>,
    pub strength: SimilarStrength,
    pub quote: Option<String>,
    pub highlights: Vec<String>,
}

/// A timesheet card before its ticket summary is filled in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftCard {
    pub ticket_key: String,
    pub duration_seconds: u32,
    pub description: String,
}

/// Builds the raw (unredacted) user prompt for a thread summary.
#[must_use]
pub fn summary_user_prompt(ticket: &str) -> String {
    format!(
        "Summarise this support ticket thread for the agent. Be brief.\n\n\
Use exactly this format:\n\
What's happened:\n\
- one short line per point\n\
Open actions:\n\
- Us: something the team needs to do\n\
- Client: something the client needs to do\n\n\
What's happened: at most 4 points, each under 15 words. Leave out greetings and thanks.\n\
Open actions: only list an action when the ticket can't be resolved without it and nobody has done it yet. \
Most threads have none or one. If there are none, write nothing under Open actions.\n\
Use British English.\n\n\
{ticket}"
    )
}

#[must_use]
pub fn summary_messages(redacted_user_prompt: &str) -> Vec<ChatMessage> {
    vec![ChatMessage::system(SUMMARY_SYSTEM), ChatMessage::user(redacted_user_prompt)]
}

/// Builds the raw user prompt for Tidy up.
#[must_use]
pub fn tidy_user_prompt(tone: TidyTone, draft: &str, last_message: &str, examples: &[String]) -> String {
    let mut out = String::new();
    match tone {
        TidyTone::LikeMe => {
            out.push_str("Rewrite this support reply in the style of the examples.\n\nExamples:\n");
            for (index, example) in examples.iter().enumerate() {
                out.push_str(&format!("{}. \"{}\"\n", index + 1, example));
            }
        }
        TidyTone::Friendly => {
            out.push_str("Rewrite this support reply in a warm, friendly tone.\n\n");
        }
        TidyTone::Formal => {
            out.push_str("Rewrite this support reply in a formal, professional tone.\n\n");
        }
        TidyTone::Brief => {
            out.push_str("Rewrite this support reply to be as short and clear as possible.\n\n");
        }
    }
    if !last_message.trim().is_empty() {
        out.push_str(&format!("Their last message:\n\"{}\"\n\n", last_message.trim()));
    }
    out.push_str(&format!("Draft:\n\"{}\"", draft.trim()));
    out
}

#[must_use]
pub fn tidy_messages(redacted_user_prompt: &str) -> Vec<ChatMessage> {
    let system = format!(
        "You are an AI assistant inside Quay, a support desk app. {TIDY_SYSTEM_END} Use British English."
    );
    vec![ChatMessage::system(system), ChatMessage::user(redacted_user_prompt)]
}

/// Builds the raw user prompt that asks the model for Jira search terms.
#[must_use]
pub fn similar_terms_user_prompt(ticket: &str, extra_context: &str) -> String {
    let mut out = String::from(
        "Suggest Jira search terms to find tickets similar to this ticket.\n\
Return only JSON in this shape: {\"terms\": [\"term\", \"term\"]}.\n\
Use 2 to 5 short terms. Do not use Jira operators.\n\n",
    );
    out.push_str(ticket);
    let extra = extra_context.trim();
    if !extra.is_empty() {
        out.push_str(&format!("\n\nExtra context from the agent:\n\"{extra}\""));
    }
    out
}

/// Builds the raw user prompt that ranks candidate tickets.
#[must_use]
pub fn similar_rank_user_prompt(ticket: &str, extra_context: &str, candidates: &[PromptCandidate]) -> String {
    let mut out = String::from(
        "Rank these candidate tickets by how similar they are to the ticket.\n\
Return only JSON in this shape: {\"results\": [{\"key\": \"HAL-317\", \"commentId\": \"123\", \"strength\": \"strong\", \"quote\": \"exact quote\", \"highlights\": [\"short matching phrase\"]}]}.\n\
Use strength \"strong\" or \"related\". Only include relevant candidates, strongest first, at most 5.\n\
Quote the exact comment that helps most, using its commentId.\n\
In highlights, give 1 to 3 short phrases copied exactly from that quote that show why it matches.\n\n",
    );
    out.push_str(ticket);
    let extra = extra_context.trim();
    if !extra.is_empty() {
        out.push_str(&format!("\n\nExtra context from the agent:\n\"{extra}\""));
    }
    out.push_str("\n\nCandidates:\n");
    for (index, candidate) in candidates.iter().enumerate() {
        out.push_str(&format!("{}. {}: {}\n", index + 1, candidate.key, candidate.summary));
        for comment in &candidate.comments {
            out.push_str(&format!(
                "   Comment {} by {} ({}): {}\n",
                comment.id, comment.author, comment.when, comment.text
            ));
        }
    }
    out
}

/// Builds the raw user prompt for timesheet suggestions.
#[must_use]
pub fn timesheet_user_prompt(
    day: &str,
    tracked: &[String],
    calendar: &[String],
    github: &[String],
    recent_tickets: &[String],
) -> String {
    let mut out = format!(
        "Suggest timesheet entries for {day} from the activity and recent tickets below.\n\
Return only JSON in this shape: {{\"cards\": [{{\"ticketKey\": \"HAL-482\", \"durationSeconds\": 1800, \"description\": \"one short line\"}}]}}.\n\
Use only ticket keys from the recent tickets list. Keep each description to one short line. Use British English.\n\n"
    );
    let section = |title: &str, items: &[String]| -> String {
        if items.is_empty() {
            return format!("{title}:\n- none\n");
        }
        let mut block = format!("{title}:\n");
        for item in items {
            block.push_str(&format!("- {item}\n"));
        }
        block
    };
    out.push_str(&section("Tracked activity", tracked));
    out.push('\n');
    out.push_str(&section("Calendar", calendar));
    out.push('\n');
    out.push_str(&section("GitHub", github));
    out.push('\n');
    out.push_str(&section("Recent tickets", recent_tickets));
    out
}

/// Extracts the first JSON object or array from a model reply, tolerating
/// markdown code fences and text around it.
#[must_use]
pub fn extract_json(text: &str) -> Option<Value> {
    let trimmed = text.trim();
    let cleaned = trimmed.strip_prefix("```json").or_else(|| trimmed.strip_prefix("```")).unwrap_or(trimmed);
    let cleaned = cleaned.strip_suffix("```").unwrap_or(cleaned).trim();
    if let Ok(value) = serde_json::from_str::<Value>(cleaned) {
        return Some(value);
    }
    let bytes = cleaned.as_bytes();
    let mut start = None;
    let mut depth = 0i32;
    let mut in_string = false;
    let mut escape = false;
    for (index, &byte) in bytes.iter().enumerate() {
        if in_string {
            if escape {
                escape = false;
            } else if byte == b'\\' {
                escape = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' | b'[' => {
                if start.is_none() {
                    start = Some(index);
                }
                depth += 1;
            }
            b'}' | b']' if start.is_some() => {
                depth -= 1;
                if depth == 0 {
                    let slice = &cleaned[start?..=index];
                    if let Ok(value) = serde_json::from_str::<Value>(slice) {
                        return Some(value);
                    }
                    start = None;
                }
            }
            _ => {}
        }
    }
    None
}

/// Parses a thread summary from either the plain-text format or JSON.
/// "None", "Us: none", "No open actions" and the like, which some models
/// write instead of leaving the section empty.
fn is_no_action(item: &str) -> bool {
    let lower = item.to_lowercase();
    let lower = lower.trim().trim_end_matches('.');
    let rest = ["us:", "client:", "them:"]
        .iter()
        .find_map(|prefix| lower.strip_prefix(prefix))
        .map_or(lower, str::trim);
    matches!(rest, "none" | "n/a" | "nothing" | "no actions" | "no open actions" | "none outstanding")
}

pub fn parse_summary(text: &str) -> Result<SummaryContent, AiError> {
    let trimmed = text.trim();
    if (trimmed.starts_with('{') || trimmed.starts_with("```"))
        && let Some(value) = extract_json(trimmed)
        && let Some(content) = summary_from_json(&value)
    {
        return Ok(content);
    }
    let mut happened: Vec<String> = Vec::new();
    let mut actions: Vec<SummaryAction> = Vec::new();
    let mut section = "";
    for raw_line in trimmed.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let lower = line.to_lowercase();
        let heading = lower.trim_end_matches(':').trim();
        if heading == "what's happened" || heading == "what has happened" || heading == "what happened" {
            section = "happened";
            continue;
        }
        if heading == "open actions" || heading == "actions" || heading == "next steps" {
            section = "actions";
            continue;
        }
        let item = line.trim_start_matches(['-', '*', '•']).trim();
        if item.is_empty() || item == line && section.is_empty() {
            continue;
        }
        match section {
            "actions" if is_no_action(item) => {}
            "actions" => {
                let lower_item = item.to_lowercase();
                if let Some(rest) = lower_item.strip_prefix("us:") {
                    let text = item[item.len() - rest.len()..].trim();
                    if !text.is_empty() {
                        actions.push(SummaryAction { side: "us".into(), text: text.to_owned() });
                    }
                } else if let Some(rest) = lower_item.strip_prefix("client:") {
                    let text = item[item.len() - rest.len()..].trim();
                    if !text.is_empty() {
                        actions.push(SummaryAction { side: "client".into(), text: text.to_owned() });
                    }
                } else if let Some(text) = item.strip_prefix("Them:").or_else(|| item.strip_prefix("them:")) {
                    let text = text.trim();
                    if !text.is_empty() {
                        actions.push(SummaryAction { side: "client".into(), text: text.to_owned() });
                    }
                } else if !item.is_empty() {
                    actions.push(SummaryAction { side: "us".into(), text: item.to_owned() });
                }
            }
            _ => {
                happened.push(item.to_owned());
            }
        }
    }
    if happened.is_empty() && actions.is_empty() {
        return Err(AiError::InvalidResponse("The summary was empty".into()));
    }
    if happened.is_empty() {
        happened.push(trimmed.to_owned());
    }
    Ok(SummaryContent { happened, actions })
}

fn summary_from_json(value: &Value) -> Option<SummaryContent> {
    let object = value.as_object()?;
    let happened: Vec<String> = object
        .get("happened")
        .or_else(|| object.get("whatsHappened"))
        .or_else(|| object.get("whatHappened"))
        .and_then(Value::as_array)?
        .iter()
        .filter_map(Value::as_str)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    let actions: Vec<SummaryAction> = object
        .get("actions")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let side = item.get("side").and_then(Value::as_str).unwrap_or("us");
                    let side = if side.eq_ignore_ascii_case("client") || side.eq_ignore_ascii_case("them") {
                        "client"
                    } else {
                        "us"
                    };
                    let text = item.get("text").and_then(Value::as_str).unwrap_or("").trim();
                    (!text.is_empty() && !is_no_action(text))
                        .then(|| SummaryAction { side: side.into(), text: text.to_owned() })
                })
                .collect()
        })
        .unwrap_or_default();
    if happened.is_empty() && actions.is_empty() { None } else { Some(SummaryContent { happened, actions }) }
}

/// Cleans a Tidy up reply: trims whitespace and removes wrapping quotes.
#[must_use]
pub fn clean_tidy_reply(text: &str) -> String {
    let trimmed = text.trim();
    let stripped = trimmed
        .strip_prefix("```")
        .and_then(|rest| rest.split_once('\n').map(|(_, body)| body))
        .unwrap_or(trimmed);
    let stripped = stripped.strip_suffix("```").unwrap_or(stripped).trim();
    stripped.to_owned()
}

/// Parses Jira search terms from a model reply.
pub fn parse_search_terms(text: &str) -> Result<Vec<String>, AiError> {
    let value = extract_json(text)
        .ok_or_else(|| AiError::InvalidResponse("The search terms were not JSON".into()))?;
    let terms = value
        .get("terms")
        .and_then(Value::as_array)
        .ok_or_else(|| AiError::InvalidResponse("The search terms were missing".into()))?;
    let mut out: Vec<String> = Vec::new();
    for term in terms {
        let Some(raw) = term.as_str() else { continue };
        let cleaned: String = raw
            .chars()
            .filter(|c| {
                !matches!(
                    c,
                    '+' | '&'
                        | '|'
                        | '!'
                        | '('
                        | ')'
                        | '{'
                        | '}'
                        | '['
                        | ']'
                        | '^'
                        | '~'
                        | '*'
                        | '?'
                        | ':'
                        | '\\'
                        | '/'
                        | '"'
                )
            })
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let cleaned = cleaned.trim().trim_start_matches('-').trim();
        if cleaned.is_empty() || cleaned.chars().count() > 80 {
            continue;
        }
        let lower = cleaned.to_lowercase();
        if !out.iter().any(|existing| existing.to_lowercase() == lower) {
            out.push(cleaned.to_owned());
        }
        if out.len() >= 5 {
            break;
        }
    }
    if out.is_empty() {
        return Err(AiError::InvalidResponse("The model gave no search terms".into()));
    }
    Ok(out)
}

/// Parses ranked matches from a model reply, dropping malformed rows.
pub fn parse_rank_choices(text: &str) -> Result<Vec<RankChoice>, AiError> {
    let value =
        extract_json(text).ok_or_else(|| AiError::InvalidResponse("The ranking was not JSON".into()))?;
    let results = value
        .get("results")
        .and_then(Value::as_array)
        .ok_or_else(|| AiError::InvalidResponse("The ranking had no results".into()))?;
    let mut out = Vec::new();
    for item in results {
        let Some(key) = item.get("key").and_then(Value::as_str).map(str::trim).filter(|k| !k.is_empty())
        else {
            continue;
        };
        let strength = match item.get("strength").and_then(Value::as_str).unwrap_or("") {
            s if s.eq_ignore_ascii_case("strong") || s.eq_ignore_ascii_case("strong match") => {
                SimilarStrength::Strong
            }
            _ => SimilarStrength::Related,
        };
        let comment_id = item
            .get("commentId")
            .or_else(|| item.get("comment_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let quote = item
            .get("quote")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let highlights = item
            .get("highlights")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        out.push(RankChoice { key: key.to_ascii_uppercase(), comment_id, strength, quote, highlights });
    }
    Ok(out)
}

/// Finds `needle` in `haystack` ignoring case, returning its byte range in `haystack`.
fn find_case_insensitive(haystack: &str, needle: &str) -> Option<(usize, usize)> {
    let needle_lower: Vec<char> = needle.chars().flat_map(char::to_lowercase).collect();
    if needle_lower.is_empty() {
        return None;
    }
    let lowered: Vec<(char, usize)> = haystack
        .char_indices()
        .flat_map(|(index, ch)| ch.to_lowercase().map(move |lower| (lower, index)))
        .collect();
    let start_lower = lowered
        .windows(needle_lower.len())
        .position(|window| window.iter().map(|(ch, _)| *ch).eq(needle_lower.iter().copied()))?;
    let start = lowered[start_lower].1;
    let last_original = lowered[start_lower + needle_lower.len() - 1].1;
    let end = last_original + haystack[last_original..].chars().next()?.len_utf8();
    Some((start, end))
}

/// Keeps highlights that occur in the quote, using the quote's own text.
/// Caps the count and length, and drops overlapping phrases.
#[must_use]
pub fn validate_highlights(quote: &str, raw: &[String]) -> Vec<String> {
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    let mut out: Vec<String> = Vec::new();
    for item in raw {
        if out.len() >= MAX_HIGHLIGHTS {
            break;
        }
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        let capped: String = trimmed.chars().take(MAX_HIGHLIGHT_CHARS).collect();
        let capped = capped.trim_end();
        if capped.is_empty() {
            continue;
        }
        let Some((start, end)) = find_case_insensitive(quote, capped) else {
            continue;
        };
        if ranges.iter().any(|&(existing_start, existing_end)| start < existing_end && existing_start < end) {
            continue;
        }
        ranges.push((start, end));
        out.push(quote[start..end].to_owned());
    }
    out
}

/// Highlights search terms, or their longer words, when the model gave none.
fn fallback_highlights(quote: &str, terms: &[String]) -> Vec<String> {
    let direct = validate_highlights(quote, terms);
    if !direct.is_empty() {
        return direct;
    }
    let words: Vec<String> = terms
        .iter()
        .flat_map(|term| term.split_whitespace())
        .map(|word| word.trim_matches(|c: char| !c.is_alphanumeric() && c != '_').to_owned())
        .filter(|word| word.chars().count() >= 3)
        .collect();
    validate_highlights(quote, &words)
}

/// Resolves the highlights to show for a match, falling back to search terms.
#[must_use]
pub fn resolve_highlights(quote: &str, raw: &[String], terms: &[String]) -> Vec<String> {
    let valid = validate_highlights(quote, raw);
    if valid.is_empty() { fallback_highlights(quote, terms) } else { valid }
}

/// Parses timesheet cards from a model reply.
pub fn parse_timesheet_cards(text: &str) -> Result<Vec<DraftCard>, AiError> {
    let value =
        extract_json(text).ok_or_else(|| AiError::InvalidResponse("The suggestions were not JSON".into()))?;
    let cards = value
        .get("cards")
        .and_then(Value::as_array)
        .ok_or_else(|| AiError::InvalidResponse("The suggestions had no cards".into()))?;
    let mut out = Vec::new();
    for card in cards {
        let Some(key) = card
            .get("ticketKey")
            .or_else(|| card.get("ticket_key"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|k| !k.is_empty())
        else {
            continue;
        };
        let seconds = card
            .get("durationSeconds")
            .or_else(|| card.get("duration_seconds"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let seconds = u32::try_from(seconds).unwrap_or(u32::MAX).min(86_400);
        if seconds == 0 {
            continue;
        }
        let description = card
            .get("description")
            .and_then(Value::as_str)
            .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Work on ticket".to_owned());
        out.push(DraftCard { ticket_key: key.to_ascii_uppercase(), duration_seconds: seconds, description });
        if out.len() >= 12 {
            break;
        }
    }
    if out.is_empty() {
        return Err(AiError::InvalidResponse("The model gave no suggestions".into()));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn summary_prompt_has_format_and_messages_are_full() {
        let prompt = summary_user_prompt("Title: Test");
        assert!(prompt.contains("What's happened:"));
        assert!(prompt.contains("Open actions:"));
        let messages = summary_messages(&prompt);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].role, crate::provider::Role::System);
        assert_eq!(messages[1].content, prompt);
    }

    #[test]
    fn summary_prompt_asks_for_brevity_and_few_actions() {
        let prompt = summary_user_prompt("Title: Test");
        assert!(prompt.contains("Be brief"));
        assert!(prompt.contains("at most 4 points"));
        assert!(prompt.contains("If there are none, write nothing under Open actions"));
    }

    #[test]
    fn summary_ignores_none_written_as_an_action() {
        let text = "What's happened:\n- Fixed.\nOpen actions:\n- None\n- Us: none.\nNo open actions\n";
        let content = parse_summary(text).unwrap();
        assert_eq!(content.happened, vec!["Fixed.".to_owned()]);
        assert!(content.actions.is_empty());
        let json = r#"{"happened":["Fixed."],"actions":[{"side":"us","text":"None"},{"side":"client","text":"Restart"}]}"#;
        let content = parse_summary(json).unwrap();
        assert_eq!(content.actions, vec![SummaryAction { side: "client".into(), text: "Restart".into() }]);
    }

    #[test]
    fn summary_parses_plain_text_format() {
        let text = "What's happened:\n- Leeds scanners stopped syncing.\n- Firmware was ruled out.\n\nOpen actions:\n- Us: Confirm the fix\n- Client: Restart the scanners\n";
        let summary = parse_summary(text).unwrap();
        assert_eq!(summary.happened.len(), 2);
        assert_eq!(summary.happened[0], "Leeds scanners stopped syncing.");
        assert_eq!(summary.actions.len(), 2);
        assert_eq!(summary.actions[0].side, "us");
        assert_eq!(summary.actions[0].text, "Confirm the fix");
        assert_eq!(summary.actions[1].side, "client");
        assert_eq!(summary.actions[1].text, "Restart the scanners");
    }

    #[test]
    fn summary_parses_json_in_fences_as_a_fallback() {
        let text = "```json\n{\"happened\":[\"A\"],\"actions\":[{\"side\":\"client\",\"text\":\"B\"}]}\n```";
        let summary = parse_summary(text).unwrap();
        assert_eq!(summary.happened, ["A"]);
        assert_eq!(summary.actions[0].side, "client");
        assert_eq!(summary.actions[0].text, "B");
        assert!(parse_summary("   ").is_err());
    }

    #[test]
    fn tidy_prompts_differ_by_tone() {
        let examples = vec!["Thanks, sorted now.".to_owned(), "Found it and fixed it.".to_owned()];
        let like_me = tidy_user_prompt(TidyTone::LikeMe, "hi mark fixed it", "Any news?", &examples);
        assert!(like_me.starts_with("Rewrite this support reply in the style of the examples."));
        assert!(like_me.contains("1. \"Thanks, sorted now.\""));
        assert!(like_me.contains("Their last message:\n\"Any news?\""));
        assert!(like_me.contains("Draft:\n\"hi mark fixed it\""));

        assert!(tidy_user_prompt(TidyTone::Friendly, "draft", "", &[]).contains("warm, friendly"));
        assert!(tidy_user_prompt(TidyTone::Formal, "draft", "", &[]).contains("formal, professional"));
        assert!(tidy_user_prompt(TidyTone::Brief, "draft", "", &[]).contains("as short"));
        assert!(!tidy_user_prompt(TidyTone::Brief, "draft", "", &examples).contains("Examples"));
    }

    #[test]
    fn tidy_reply_is_cleaned() {
        assert_eq!(clean_tidy_reply("  Hello there. \n"), "Hello there.");
        assert_eq!(clean_tidy_reply("```\nHello.\n```"), "Hello.");
    }

    #[test]
    fn search_terms_parse_and_strip_jira_syntax() {
        let terms = parse_search_terms(
            r#"{"terms":["depot_code trailing space","HAL-317","*bad*","depot_code trailing space"]}"#,
        )
        .unwrap();
        assert_eq!(terms, ["depot_code trailing space", "HAL-317", "bad"]);
        assert!(parse_search_terms("no json").is_err());
        assert!(parse_search_terms(r#"{"terms":["***"]}"#).is_err());
        let many = parse_search_terms(r#"{"terms":["a","b","c","d","e","f","g"]}"#).unwrap();
        assert_eq!(many.len(), 5);
    }

    #[test]
    fn rank_choices_parse_with_fences_and_defaults() {
        let text = "Here you go:\n```json\n{\"results\":[{\"key\":\"hal-317\",\"commentId\":\"c1\",\"strength\":\"Strong\",\"quote\":\"Trimmed it\",\"highlights\":[\"Trimmed it\",\" \"]},{\"key\":\"BRT-988\"}]}\n```";
        let choices = parse_rank_choices(text).unwrap();
        assert_eq!(choices.len(), 2);
        assert_eq!(choices[0].key, "HAL-317");
        assert_eq!(choices[0].strength, SimilarStrength::Strong);
        assert_eq!(choices[0].comment_id.as_deref(), Some("c1"));
        assert_eq!(choices[0].highlights, ["Trimmed it"]);
        assert_eq!(choices[1].key, "BRT-988");
        assert_eq!(choices[1].strength, SimilarStrength::Related);
        assert!(choices[1].highlights.is_empty());
        assert!(parse_rank_choices("[]").is_err());
    }

    #[test]
    fn rank_prompt_asks_for_highlights() {
        let prompt = similar_rank_user_prompt(
            "Ticket key: HAL-1",
            "",
            &[PromptCandidate {
                key: "HAL-3".into(),
                summary: "Sync failing".into(),
                comments: vec![PromptComment {
                    id: "c1".into(),
                    author: "Person 1".into(),
                    when: "1 Jan".into(),
                    text: "Depot code has a trailing space".into(),
                }],
            }],
        );
        assert!(prompt.contains("\"highlights\""));
        assert!(prompt.contains("1 to 3 short phrases"));
    }

    #[test]
    fn highlights_are_validated_against_the_quote() {
        let quote = "Sync rejects the batch when depot_code has a trailing space. Trimmed it in config.";
        let raw = vec![
            "DEPOT_CODE HAS A TRAILING SPACE".to_owned(),
            "not in the quote".to_owned(),
            " ".to_owned(),
            "trailing space".to_owned(),
            "Trimmed it".to_owned(),
            "Sync rejects".to_owned(),
        ];
        let highlights = validate_highlights(quote, &raw);
        assert_eq!(highlights, ["depot_code has a trailing space", "Trimmed it", "Sync rejects"]);
        assert!(validate_highlights(quote, &["nothing here".to_owned()]).is_empty());
    }

    #[test]
    fn highlights_are_capped_in_length() {
        let long = "a".repeat(120);
        let quote = format!("Start {long} end");
        let highlights = validate_highlights(&quote, &[long]);
        assert_eq!(highlights.len(), 1);
        assert_eq!(highlights[0].chars().count(), MAX_HIGHLIGHT_CHARS);
        assert!(quote.contains(&highlights[0]));
    }

    #[test]
    fn highlights_fall_back_to_search_terms() {
        let quote = "Sync rejects the batch when depot_code has a trailing space. Trimmed it in config.";
        assert_eq!(
            resolve_highlights(quote, &[], &["depot_code trailing space".to_owned()]),
            ["depot_code", "trailing", "space"]
        );
        assert_eq!(
            resolve_highlights("Pallet scanner sync fixed", &[], &["pallet scanner".to_owned()]),
            ["Pallet scanner"]
        );
        assert_eq!(
            resolve_highlights(quote, &["Trimmed it".to_owned()], &["pallet scanner".to_owned()]),
            ["Trimmed it"]
        );
    }

    #[test]
    fn timesheet_cards_parse_and_drop_invalid_rows() {
        let text = r#"{"cards":[
            {"ticketKey":"hal-482","durationSeconds":1800,"description":"Fixed  scanner   sync"},
            {"ticketKey":"HAL-100","durationSeconds":0,"description":"no time"},
            {"ticketKey":"HAL-101","durationSeconds":90000,"description":"long"},
            {"ticketKey":"","durationSeconds":600,"description":"no key"}
        ]}"#;
        let cards = parse_timesheet_cards(text).unwrap();
        assert_eq!(cards.len(), 2);
        assert_eq!(cards[0].ticket_key, "HAL-482");
        assert_eq!(cards[0].duration_seconds, 1800);
        assert_eq!(cards[0].description, "Fixed scanner sync");
        assert_eq!(cards[1].duration_seconds, 86_400);
        assert!(parse_timesheet_cards("{}").is_err());
    }

    #[test]
    fn extract_json_finds_balanced_object_in_text() {
        let value = extract_json("Sure! {\"a\":{\"b\":\"}\"}} done").unwrap();
        assert_eq!(value, json!({"a":{"b":"}"}}));
        assert!(extract_json("nothing").is_none());
    }
}
