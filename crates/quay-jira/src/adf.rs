//! Plain text from Atlassian Document Format, for search and AI. The
//! interface renders ADF itself; this is only for text.

use std::collections::{BTreeMap, HashSet};

use serde_json::{Value, json};
use url::Url;

use crate::media::is_uuid;

/// Hard cap on output, so a pathological document can't balloon memory.
const MAX_CHARS: usize = 200_000;
/// ADF can nest; stop descending past this depth.
const MAX_DEPTH: usize = 64;

/// Largest ADF JSON reply accepted from the interface, in bytes.
pub const MAX_DOCUMENT_BYTES: usize = 256 * 1024;
/// Most nodes a reply document may contain, counting the doc node.
pub const MAX_DOCUMENT_NODES: usize = 10_000;
/// Deepest nesting allowed in a reply document.
pub const MAX_DOCUMENT_DEPTH: usize = 32;
const MAX_HREF_LEN: usize = 2048;
const MAX_MEDIA_PIXEL_WIDTH: u64 = 10_000;

const NODE_TYPES: &[&str] = &[
    "doc",
    "paragraph",
    "text",
    "hardBreak",
    "heading",
    "bulletList",
    "orderedList",
    "listItem",
    "blockquote",
    "codeBlock",
    "rule",
    "emoji",
    "inlineCard",
    "mediaSingle",
    "media",
];

const MARK_TYPES: &[&str] = &["strong", "em", "underline", "strike", "code", "link"];

/// Parses and checks an ADF reply from the interface. Only the node and mark
/// types the composer can produce are accepted, with bounded size, node count
/// and depth, and links limited to http(s) and mailto.
pub fn parse_document(raw: &str) -> Result<Value, String> {
    parse_document_allowing(raw, &HashSet::new())
}

/// Like [`parse_document`], but also accepts `local-image:<key>` media ids for
/// the supplied upload placeholder keys. Used to validate an outgoing reply
/// before uploading and substituting the real media UUIDs.
pub fn parse_document_with_placeholders(raw: &str, keys: &[&str]) -> Result<Value, String> {
    let placeholders: HashSet<String> = keys.iter().map(|key| (*key).to_owned()).collect();
    parse_document_allowing(raw, &placeholders)
}

fn parse_document_allowing(raw: &str, placeholders: &HashSet<String>) -> Result<Value, String> {
    if raw.len() > MAX_DOCUMENT_BYTES {
        return Err("That reply is too large to send".into());
    }
    let value: Value =
        serde_json::from_str(raw).map_err(|_| "The reply isn't a valid document".to_owned())?;
    let Some(obj) = value.as_object() else {
        return Err("The reply isn't a valid document".into());
    };
    for key in obj.keys() {
        if !matches!(key.as_str(), "type" | "version" | "content") {
            return Err("The reply isn't a valid document".into());
        }
    }
    if obj.get("type").and_then(Value::as_str) != Some("doc") {
        return Err("The reply must be an ADF document".into());
    }
    if obj.get("version").and_then(Value::as_u64) != Some(1) {
        return Err("The reply must be an ADF version 1 document".into());
    }
    if let Some(content) = obj.get("content")
        && !content.is_array()
    {
        return Err("The reply isn't a valid document".into());
    }
    let mut checker = DocumentChecker { nodes: 0, placeholders };
    checker.node(&value, 0, None)?;
    Ok(value)
}

struct DocumentChecker<'a> {
    nodes: usize,
    placeholders: &'a HashSet<String>,
}

impl DocumentChecker<'_> {
    /// `parent` is the enclosing node's type, `None` for the document root.
    fn node(&mut self, value: &Value, depth: usize, parent: Option<&str>) -> Result<(), String> {
        let root = parent.is_none();
        if depth > MAX_DOCUMENT_DEPTH {
            return Err("The reply is nested too deeply".into());
        }
        let Some(obj) = value.as_object() else {
            return Err("The reply isn't a valid document".into());
        };
        self.nodes += 1;
        if self.nodes > MAX_DOCUMENT_NODES {
            return Err("The reply has too many parts".into());
        }
        for key in obj.keys() {
            let allowed = matches!(key.as_str(), "type" | "attrs" | "marks" | "text" | "content")
                || (root && key == "version");
            if !allowed {
                return Err("The reply isn't a valid document".into());
            }
        }
        let kind = obj
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| "The reply isn't a valid document".to_owned())?;
        if !NODE_TYPES.contains(&kind) {
            return Err("The reply uses an unsupported item".into());
        }
        if root && kind != "doc" {
            return Err("The reply must be an ADF document".into());
        }
        if !root && kind == "doc" {
            return Err("The reply isn't a valid document".into());
        }
        // Placement follows the ADF schema: `media` only inside `mediaSingle`,
        // and `mediaSingle` only where a block image may go.
        // https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/mediaSingle/
        if kind == "media" && parent != Some("mediaSingle") {
            return Err("The reply has an invalid image".into());
        }
        if kind == "mediaSingle" && !matches!(parent, Some("doc" | "listItem" | "blockquote")) {
            return Err("The reply has an invalid image".into());
        }
        check_attrs(kind, obj.get("attrs"), self.placeholders)?;
        if let Some(marks) = obj.get("marks") {
            if kind != "text" {
                return Err("The reply has marks on an unsupported item".into());
            }
            let marks = marks.as_array().ok_or_else(|| "The reply isn't a valid document".to_owned())?;
            for mark in marks {
                check_mark(mark)?;
            }
        }
        if kind == "text" {
            if !obj.get("text").is_some_and(Value::is_string) {
                return Err("The reply isn't a valid document".into());
            }
        } else if obj.contains_key("text") {
            return Err("The reply isn't a valid document".into());
        }
        let leaf = matches!(kind, "text" | "hardBreak" | "rule" | "emoji" | "inlineCard" | "media");
        match obj.get("content") {
            None => {
                if kind == "mediaSingle" {
                    return Err("The reply has an invalid image".into());
                }
                if kind == "codeBlock" {
                    return Err("The reply has an invalid code block".into());
                }
                Ok(())
            }
            Some(_) if leaf => Err("The reply isn't a valid document".into()),
            Some(content) => {
                let content =
                    content.as_array().ok_or_else(|| "The reply isn't a valid document".to_owned())?;
                if kind == "mediaSingle"
                    && (content.len() != 1 || content[0].get("type").and_then(Value::as_str) != Some("media"))
                {
                    return Err("The reply has an invalid image".into());
                }
                if kind == "codeBlock" {
                    // Atlassian's codeBlock schema requires one or more text
                    // nodes without marks; an empty block is not valid ADF.
                    // https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/codeBlock/
                    if content.is_empty()
                        || content
                            .iter()
                            .any(|child| child.get("type").and_then(Value::as_str) != Some("text"))
                    {
                        return Err("The reply has an invalid code block".into());
                    }
                }
                for child in content {
                    self.node(child, depth + 1, Some(kind))?;
                }
                Ok(())
            }
        }
    }
}

fn check_attrs(kind: &str, attrs: Option<&Value>, placeholders: &HashSet<String>) -> Result<(), String> {
    let node_attrs = match attrs {
        None => None,
        Some(Value::Object(map)) => Some(map),
        Some(_) => return Err("The reply isn't a valid document".into()),
    };
    match kind {
        "heading" => {
            let attrs = require_attrs(node_attrs)?;
            only_keys(attrs, &["level"])?;
            let level = attrs.get("level").and_then(Value::as_u64);
            if !matches!(level, Some(1..=6)) {
                return Err("The reply has an invalid heading".into());
            }
            Ok(())
        }
        "orderedList" => {
            if let Some(attrs) = node_attrs {
                only_keys(attrs, &["order"])?;
                if let Some(order) = attrs.get("order")
                    && order.as_u64().is_none_or(|value| value > 1_000_000)
                {
                    return Err("The reply isn't a valid document".into());
                }
            }
            Ok(())
        }
        "codeBlock" => {
            if let Some(attrs) = node_attrs {
                // ADF codeBlock attrs: language, optional wrap (tri-state
                // null/true/false) and optional hideLineNumbers (boolean).
                // https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/codeBlock/
                only_keys(attrs, &["language", "wrap", "hideLineNumbers"])?;
                if let Some(language) = attrs.get("language")
                    && !language.is_string()
                {
                    return Err("The reply isn't a valid document".into());
                }
                if let Some(wrap) = attrs.get("wrap")
                    && !(wrap.is_boolean() || wrap.is_null())
                {
                    return Err("The reply isn't a valid document".into());
                }
                if let Some(hide) = attrs.get("hideLineNumbers")
                    && !hide.is_boolean()
                {
                    return Err("The reply isn't a valid document".into());
                }
            }
            Ok(())
        }
        "emoji" => {
            let attrs = require_attrs(node_attrs)?;
            only_keys(attrs, &["shortName", "id", "text"])?;
            let short_name = attrs
                .get("shortName")
                .and_then(Value::as_str)
                .ok_or_else(|| "The reply has an invalid emoji".to_owned())?;
            let inner = short_name.strip_prefix(':').and_then(|s| s.strip_suffix(':'));
            let valid_short_name = inner.is_some_and(|name| {
                !name.is_empty()
                    && name.len() <= 128
                    && !name.contains(':')
                    && !name.chars().any(char::is_whitespace)
            }) && !short_name.chars().any(char::is_control);
            if !valid_short_name {
                return Err("The reply has an invalid emoji".into());
            }
            for key in ["id", "text"] {
                if let Some(value) = attrs.get(key)
                    && !value.is_string()
                {
                    return Err("The reply has an invalid emoji".into());
                }
            }
            Ok(())
        }
        "inlineCard" => {
            let attrs = require_attrs(node_attrs)?;
            only_keys(attrs, &["url"])?;
            let url = attrs
                .get("url")
                .and_then(Value::as_str)
                .ok_or_else(|| "The reply contains an unsafe link".to_owned())?;
            if valid_card_url(url) { Ok(()) } else { Err("The reply contains an unsafe link".into()) }
        }
        "mediaSingle" => {
            let attrs = require_attrs(node_attrs)?;
            // ADF mediaSingle width is a percentage (0..100) of the text width
            // by default; widthType is "percentage" or "pixel". wide and
            // full-width ignore width.
            // https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/mediaSingle/
            only_keys(attrs, &["layout", "width", "widthType"])?;
            let layout = attrs
                .get("layout")
                .and_then(Value::as_str)
                .ok_or_else(|| "The reply has an invalid image layout".to_owned())?;
            if !matches!(
                layout,
                "align-start" | "align-end" | "center" | "wrap-left" | "wrap-right" | "wide" | "full-width"
            ) {
                return Err("The reply has an invalid image layout".into());
            }
            let width_type = match attrs.get("widthType") {
                None => "percentage",
                Some(value) => match value.as_str() {
                    Some("percentage") => "percentage",
                    Some("pixel") => "pixel",
                    _ => return Err("The reply has an invalid image width type".into()),
                },
            };
            if let Some(width) = attrs.get("width") {
                let valid = match width_type {
                    "percentage" => width
                        .as_f64()
                        .is_some_and(|value| value.is_finite() && (0.0..=100.0).contains(&value)),
                    "pixel" => {
                        width.as_u64().is_some_and(|value| (1..=MAX_MEDIA_PIXEL_WIDTH).contains(&value))
                    }
                    _ => false,
                };
                if !valid {
                    return Err("The reply has an invalid image width".into());
                }
            }
            Ok(())
        }
        "media" => {
            let attrs = require_attrs(node_attrs)?;
            only_keys(attrs, &["type", "id", "collection", "alt", "width", "height"])?;
            if attrs.get("type").and_then(Value::as_str) != Some("file") {
                return Err("The reply has an invalid image type".into());
            }
            let id = attrs
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| "The reply has an invalid image id".to_owned())?;
            let placeholder = id.strip_prefix("local-image:").is_some_and(|key| placeholders.contains(key));
            if !is_uuid(id) && !placeholder {
                return Err("The reply has an invalid image id".into());
            }
            if !attrs.get("collection").is_some_and(Value::is_string) {
                return Err("The reply has an invalid image collection".into());
            }
            if let Some(alt) = attrs.get("alt") {
                let valid = alt
                    .as_str()
                    .is_some_and(|text| text.len() <= 1024 && !text.chars().any(char::is_control));
                if !valid {
                    return Err("The reply has an invalid image filename".into());
                }
            }
            for key in ["width", "height"] {
                if let Some(value) = attrs.get(key)
                    && value.as_u64().is_none_or(|number| number == 0 || number > 100_000)
                {
                    return Err("The reply has an invalid image size".into());
                }
            }
            Ok(())
        }
        _ => {
            if node_attrs.is_some_and(|map| !map.is_empty()) {
                return Err("The reply has unexpected attributes".into());
            }
            Ok(())
        }
    }
}

fn require_attrs(
    attrs: Option<&serde_json::Map<String, Value>>,
) -> Result<&serde_json::Map<String, Value>, String> {
    attrs.ok_or_else(|| "The reply isn't a valid document".to_owned())
}

fn only_keys(attrs: &serde_json::Map<String, Value>, allowed: &[&str]) -> Result<(), String> {
    if attrs.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err("The reply has unexpected attributes".into());
    }
    Ok(())
}

fn check_mark(value: &Value) -> Result<(), String> {
    let obj = value.as_object().ok_or_else(|| "The reply isn't a valid document".to_owned())?;
    for key in obj.keys() {
        if key != "type" && key != "attrs" {
            return Err("The reply isn't a valid document".into());
        }
    }
    let kind = obj
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| "The reply isn't a valid document".to_owned())?;
    if !MARK_TYPES.contains(&kind) {
        return Err("The reply uses an unsupported mark".into());
    }
    match obj.get("attrs") {
        None => Ok(()),
        Some(Value::Object(attrs)) if kind == "link" => {
            if attrs.keys().any(|key| key != "href") {
                return Err("The reply has an unsafe link".into());
            }
            let href = attrs
                .get("href")
                .and_then(Value::as_str)
                .ok_or_else(|| "The reply has an unsafe link".to_owned())?;
            if valid_link_href(href) { Ok(()) } else { Err("The reply has an unsafe link".into()) }
        }
        Some(_) => Err("The reply has unexpected mark attributes".into()),
    }
}

/// Replacement values for one uploaded image placeholder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaReplacement {
    pub media_id: String,
    pub alt: String,
    pub width: u32,
    pub height: u32,
}

/// Replaces `local-image:<key>` media nodes in `doc` with resolved media
/// nodes. Every supplied replacement must be used exactly once.
pub fn substitute_media_placeholders(
    doc: &mut Value,
    replacements: &BTreeMap<String, MediaReplacement>,
) -> Result<(), String> {
    let mut used: BTreeMap<String, usize> = BTreeMap::new();
    substitute_walk(doc, replacements, &mut used)?;
    for key in replacements.keys() {
        match used.get(key).copied().unwrap_or(0) {
            0 => return Err("The reply is missing an uploaded image".into()),
            1 => {}
            _ => return Err("The reply uses an uploaded image more than once".into()),
        }
    }
    Ok(())
}

fn substitute_walk(
    value: &mut Value,
    replacements: &BTreeMap<String, MediaReplacement>,
    used: &mut BTreeMap<String, usize>,
) -> Result<(), String> {
    let Some(obj) = value.as_object_mut() else {
        return Ok(());
    };
    if obj.get("type").and_then(Value::as_str) == Some("media") {
        let placeholder = obj
            .get("attrs")
            .and_then(Value::as_object)
            .and_then(|attrs| attrs.get("id"))
            .and_then(Value::as_str)
            .and_then(|id| id.strip_prefix("local-image:"))
            .map(str::to_owned);
        if let Some(key) = placeholder {
            let Some(replacement) = replacements.get(&key) else {
                return Err("The reply has an image with no upload".into());
            };
            *used.entry(key).or_insert(0) += 1;
            let attrs = obj
                .get_mut("attrs")
                .and_then(Value::as_object_mut)
                .ok_or_else(|| "The reply has an invalid image".to_owned())?;
            attrs.clear();
            attrs.insert("type".into(), json!("file"));
            attrs.insert("id".into(), json!(replacement.media_id));
            attrs.insert("collection".into(), json!(""));
            attrs.insert("alt".into(), json!(replacement.alt));
            attrs.insert("width".into(), json!(replacement.width));
            attrs.insert("height".into(), json!(replacement.height));
        }
    }
    if let Some(content) = obj.get_mut("content").and_then(Value::as_array_mut) {
        for child in content {
            substitute_walk(child, replacements, used)?;
        }
    }
    Ok(())
}

/// Whether the document contains an image (`mediaSingle`) node.
#[must_use]
pub fn contains_media(value: &Value) -> bool {
    fn walk(node: &Value, depth: usize) -> bool {
        if depth > MAX_DEPTH {
            return false;
        }
        if node.get("type").and_then(Value::as_str) == Some("mediaSingle") {
            return true;
        }
        node.get("content")
            .and_then(Value::as_array)
            .is_some_and(|children| children.iter().any(|child| walk(child, depth + 1)))
    }
    walk(value, 0)
}

fn valid_card_url(raw: &str) -> bool {
    if raw.len() > MAX_HREF_LEN || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    match Url::parse(raw) {
        Ok(url) => matches!(url.scheme(), "http" | "https") && url.host_str().is_some(),
        Err(_) => false,
    }
}

fn valid_link_href(raw: &str) -> bool {
    if raw.len() > MAX_HREF_LEN || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    match Url::parse(raw) {
        Ok(url) if matches!(url.scheme(), "http" | "https") => url.host_str().is_some(),
        Ok(url) if url.scheme() == "mailto" => !url.path().is_empty() && url.path().contains('@'),
        _ => false,
    }
}

/// Converts plain text into an ADF document. Blank lines split paragraphs and
/// single newlines become hard breaks inside a paragraph. Runs of blank lines
/// collapse, and leading and trailing blank lines are dropped.
#[must_use]
pub fn from_plain_text(text: &str) -> Value {
    let normalised = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut paragraphs: Vec<Value> = Vec::new();
    let mut lines: Vec<Value> = Vec::new();
    for line in normalised.split('\n') {
        if line.trim().is_empty() {
            if !lines.is_empty() {
                paragraphs.push(json!({ "type": "paragraph", "content": std::mem::take(&mut lines) }));
            }
        } else {
            if !lines.is_empty() {
                lines.push(json!({ "type": "hardBreak" }));
            }
            lines.push(json!({ "type": "text", "text": line }));
        }
    }
    if !lines.is_empty() {
        paragraphs.push(json!({ "type": "paragraph", "content": lines }));
    }
    if paragraphs.is_empty() {
        paragraphs.push(json!({ "type": "paragraph", "content": [] }));
    }
    json!({ "type": "doc", "version": 1, "content": paragraphs })
}

#[must_use]
pub fn to_text(doc: &Value) -> String {
    let mut out = String::new();
    walk(doc, &mut out, 0);
    let trimmed = out.trim_end();
    trimmed.to_owned()
}

fn walk(node: &Value, out: &mut String, depth: usize) {
    if depth > MAX_DEPTH || out.len() >= MAX_CHARS {
        return;
    }
    let kind = node.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "text" => {
            if let Some(t) = node.get("text").and_then(Value::as_str) {
                push(out, t);
            }
        }
        "hardBreak" => push(out, "\n"),
        "mention" => {
            let label = node.pointer("/attrs/text").and_then(Value::as_str).unwrap_or("@someone");
            push(out, label);
        }
        "emoji" => {
            let s = node
                .pointer("/attrs/text")
                .or_else(|| node.pointer("/attrs/shortName"))
                .and_then(Value::as_str)
                .unwrap_or("");
            push(out, s);
        }
        "inlineCard" | "blockCard" | "embedCard" => {
            if let Some(u) = node.pointer("/attrs/url").and_then(Value::as_str) {
                push(out, u);
            }
        }
        "date" => {
            if let Some(ts) = node.pointer("/attrs/timestamp").and_then(Value::as_str) {
                push(out, ts);
            }
        }
        "status" => {
            if let Some(t) = node.pointer("/attrs/text").and_then(Value::as_str) {
                push(out, t);
            }
        }
        _ => {}
    }
    if let Some(children) = node.get("content").and_then(Value::as_array) {
        let is_list = matches!(kind, "bulletList" | "orderedList");
        for child in children {
            if is_list {
                ensure_newline(out);
                push(out, "- ");
            }
            walk(child, out, depth + 1);
        }
    }
    if matches!(
        kind,
        "paragraph" | "heading" | "codeBlock" | "blockquote" | "rule" | "panel" | "tableRow" | "mediaSingle"
    ) {
        ensure_newline(out);
    }
}

fn push(out: &mut String, s: &str) {
    let room = MAX_CHARS.saturating_sub(out.len());
    if s.len() <= room {
        out.push_str(s);
    } else {
        let mut end = room;
        while end > 0 && !s.is_char_boundary(end) {
            end -= 1;
        }
        out.push_str(&s[..end]);
    }
}

fn ensure_newline(out: &mut String) {
    if !out.is_empty() && !out.ends_with('\n') {
        push(out, "\n");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn paragraphs_lists_and_marks() {
        let doc = json!({"type":"doc","version":1,"content":[
            {"type":"paragraph","content":[{"type":"text","text":"Hi "},{"type":"mention","attrs":{"id":"x","text":"@Priya"}},{"type":"text","text":" see","marks":[{"type":"strong"}]}]},
            {"type":"bulletList","content":[
                {"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"one"}]}]},
                {"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"two"}]}]}
            ]},
            {"type":"codeBlock","content":[{"type":"text","text":"at Foo.bar(Foo.java:1)"}]},
            {"type":"paragraph","content":[{"type":"text","text":"line"},{"type":"hardBreak"},{"type":"text","text":"next"}]}
        ]});
        assert_eq!(to_text(&doc), "Hi @Priya see\n- one\n- two\nat Foo.bar(Foo.java:1)\nline\nnext");
    }

    #[test]
    fn empty_and_unknown_nodes() {
        assert_eq!(to_text(&json!({})), "");
        assert_eq!(to_text(&json!({"type":"doc","content":[{"type":"mysteryNode"}]})), "");
    }

    #[test]
    fn deep_nesting_is_bounded() {
        let mut node = json!({"type":"text","text":"deep"});
        for _ in 0..500 {
            node = json!({"type":"blockquote","content":[node]});
        }
        assert_eq!(to_text(&node), "");
    }

    #[test]
    fn output_is_capped_on_a_char_boundary() {
        let big = "é".repeat(MAX_CHARS);
        let doc = json!({"type":"paragraph","content":[{"type":"text","text":big}]});
        let t = to_text(&doc);
        assert!(t.len() <= MAX_CHARS);
    }

    #[test]
    fn from_plain_text_splits_paragraphs_and_hard_breaks() {
        let doc = from_plain_text("First line\nsecond line\n\nNext paragraph\n\n\nLast");
        assert_eq!(doc["type"], "doc");
        assert_eq!(doc["version"], 1);
        let content = doc["content"].as_array().unwrap();
        assert_eq!(content.len(), 3);
        assert_eq!(content[0]["type"], "paragraph");
        assert_eq!(
            content[0]["content"],
            json!([
                {"type": "text", "text": "First line"},
                {"type": "hardBreak"},
                {"type": "text", "text": "second line"}
            ])
        );
        assert_eq!(content[1]["content"], json!([{"type": "text", "text": "Next paragraph"}]));
        assert_eq!(content[2]["content"], json!([{"type": "text", "text": "Last"}]));
    }

    #[test]
    fn from_plain_text_normalises_crlf_and_empty_input() {
        let doc = from_plain_text("one\r\ntwo");
        assert_eq!(
            doc["content"][0]["content"],
            json!([
                {"type": "text", "text": "one"},
                {"type": "hardBreak"},
                {"type": "text", "text": "two"}
            ])
        );
        let empty = from_plain_text(" \n\n ");
        let content = empty["content"].as_array().unwrap();
        assert_eq!(content.len(), 1);
        assert_eq!(content[0]["type"], "paragraph");
        assert_eq!(content[0]["content"], json!([]));
    }

    fn rich_document() -> Value {
        json!({
            "type": "doc",
            "version": 1,
            "content": [
                {
                    "type": "heading",
                    "attrs": { "level": 2 },
                    "content": [{
                        "type": "text",
                        "text": "Hello",
                        "marks": [
                            { "type": "strong" },
                            { "type": "em" },
                            { "type": "underline" },
                            { "type": "strike" },
                            { "type": "code" },
                            { "type": "link", "attrs": { "href": "https://example.test/runbook" } }
                        ]
                    }]
                },
                {
                    "type": "paragraph",
                    "content": [
                        { "type": "text", "text": "Mail", "marks": [{ "type": "link", "attrs": { "href": "mailto:alex@example.test" } }] },
                        { "type": "hardBreak" },
                        { "type": "emoji", "attrs": { "shortName": ":thumbsup_tone1:", "id": "1f44d-1f3fb", "text": "👍🏻" } },
                        { "type": "inlineCard", "attrs": { "url": "https://example.atlassian.net/browse/HAL-1" } }
                    ]
                },
                {
                    "type": "bulletList",
                    "content": [{ "type": "listItem", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "one" }] }] }]
                },
                {
                    "type": "orderedList",
                    "attrs": { "order": 3 },
                    "content": [{ "type": "listItem", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "three" }] }] }]
                },
                {
                    "type": "blockquote",
                    "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "quoted" }] }]
                },
                {
                    "type": "codeBlock",
                    "attrs": { "language": "rust" },
                    "content": [{ "type": "text", "text": "fn main() {}" }]
                },
                { "type": "rule" }
            ]
        })
    }

    #[test]
    fn parse_document_accepts_the_supported_composer_document() {
        let doc = parse_document(&rich_document().to_string()).unwrap();
        assert_eq!(doc["type"], "doc");
        assert_eq!(doc["version"], 1);
        assert!(to_text(&doc).contains("Hello"));
        assert!(to_text(&doc).contains("- one"));
    }

    #[test]
    fn parse_document_rejects_bad_shapes_and_unknown_types() {
        let bad_json = ["not json", "[]", "{\"type\":\"paragraph\"}"];
        for raw in bad_json {
            assert!(parse_document(raw).is_err(), "accepted {raw}");
        }
        let wrong_version = json!({
            "type": "doc",
            "version": 402,
            "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "Hi" }] }]
        });
        assert!(parse_document(&wrong_version.to_string()).is_err());

        let mut unknown_node = rich_document();
        unknown_node["content"][0] = json!({ "type": "panel", "content": [] });
        assert!(parse_document(&unknown_node.to_string()).unwrap_err().contains("unsupported"));

        let mut unknown_mark = rich_document();
        unknown_mark["content"][0]["content"][0]["marks"] =
            json!([{ "type": "textColor", "attrs": { "color": "#ff0000" } }]);
        assert!(parse_document(&unknown_mark.to_string()).unwrap_err().contains("unsupported mark"));

        let mut bad_heading = rich_document();
        bad_heading["content"][0]["attrs"]["level"] = json!(7);
        assert!(parse_document(&bad_heading.to_string()).is_err());

        let mut bad_emoji = rich_document();
        bad_emoji["content"][1]["content"][2]["attrs"]["shortName"] = json!("smile");
        assert!(parse_document(&bad_emoji.to_string()).is_err());

        let mut nested_doc = rich_document();
        nested_doc["content"] = json!([{ "type": "doc", "version": 1, "content": [] }]);
        assert!(parse_document(&nested_doc.to_string()).is_err());

        let mut extra_top_level = rich_document();
        extra_top_level["extra"] = json!(true);
        assert!(parse_document(&extra_top_level.to_string()).is_err());
    }

    #[test]
    fn parse_document_checks_code_block_content_and_attrs() {
        let mut empty = rich_document();
        empty["content"].as_array_mut().unwrap().push(json!({ "type": "codeBlock", "content": [] }));
        assert!(parse_document(&empty.to_string()).unwrap_err().contains("code block"));

        let mut no_content = rich_document();
        no_content["content"].as_array_mut().unwrap().push(json!({ "type": "codeBlock" }));
        assert!(parse_document(&no_content.to_string()).is_err());

        let mut non_text = rich_document();
        non_text["content"].as_array_mut().unwrap().push(json!({
            "type": "codeBlock",
            "content": [{ "type": "paragraph", "content": [] }]
        }));
        assert!(parse_document(&non_text.to_string()).is_err());

        let mut with_attrs = rich_document();
        with_attrs["content"].as_array_mut().unwrap().push(json!({
            "type": "codeBlock",
            "attrs": { "language": "python", "wrap": true, "hideLineNumbers": false },
            "content": [{ "type": "text", "text": "print(1)" }]
        }));
        assert!(parse_document(&with_attrs.to_string()).is_ok());

        let mut wrap_null = rich_document();
        wrap_null["content"].as_array_mut().unwrap().push(json!({
            "type": "codeBlock",
            "attrs": { "wrap": null },
            "content": [{ "type": "text", "text": "x" }]
        }));
        assert!(parse_document(&wrap_null.to_string()).is_ok());

        let mut bad_wrap = rich_document();
        bad_wrap["content"].as_array_mut().unwrap().push(json!({
            "type": "codeBlock",
            "attrs": { "wrap": "yes" },
            "content": [{ "type": "text", "text": "x" }]
        }));
        assert!(parse_document(&bad_wrap.to_string()).is_err());

        let mut bad_hide = rich_document();
        bad_hide["content"].as_array_mut().unwrap().push(json!({
            "type": "codeBlock",
            "attrs": { "hideLineNumbers": 1 },
            "content": [{ "type": "text", "text": "x" }]
        }));
        assert!(parse_document(&bad_hide.to_string()).is_err());

        let mut extra = rich_document();
        extra["content"].as_array_mut().unwrap().push(json!({
            "type": "codeBlock",
            "attrs": { "extra": true },
            "content": [{ "type": "text", "text": "x" }]
        }));
        assert!(parse_document(&extra.to_string()).is_err());
    }

    #[test]
    fn parse_document_rejects_unsafe_links_and_card_urls() {
        for href in [
            "javascript:alert(1)",
            "data:text/html,hi",
            "ftp://example.test/file",
            "//example.test/path",
            "/relative",
            "file:///etc/passwd",
            "https://",
            "mailto:",
            "https://example.test/a b",
        ] {
            let mut doc = rich_document();
            doc["content"][0]["content"][0]["marks"][5] =
                json!({ "type": "link", "attrs": { "href": href } });
            assert!(parse_document(&doc.to_string()).is_err(), "accepted link {href}");
        }
        for url in ["javascript:alert(1)", "mailto:alex@example.test", "ftp://example.test"] {
            let mut doc = rich_document();
            doc["content"][1]["content"][3] = json!({ "type": "inlineCard", "attrs": { "url": url } });
            assert!(parse_document(&doc.to_string()).is_err(), "accepted card {url}");
        }
    }

    fn media_doc(id: &str, layout: &str, width: Option<u32>) -> Value {
        let mut layout_attrs = serde_json::Map::new();
        layout_attrs.insert("layout".into(), json!(layout));
        if let Some(width) = width {
            layout_attrs.insert("width".into(), json!(width));
        }
        json!({
            "type": "doc",
            "version": 1,
            "content": [{
                "type": "mediaSingle",
                "attrs": layout_attrs,
                "content": [{
                    "type": "media",
                    "attrs": {
                        "type": "file",
                        "id": id,
                        "collection": "",
                        "alt": "depot-scan.png",
                        "width": 720,
                        "height": 420
                    }
                }]
            }]
        })
    }

    #[test]
    fn parse_document_accepts_valid_media_and_rejects_unsafe_media_attrs() {
        let uuid = "6f1c2a9e-3d4b-4f5a-8c7d-9e0f1a2b3c4d";
        assert!(parse_document(&media_doc(uuid, "align-start", None).to_string()).is_ok());
        assert!(parse_document(&media_doc(uuid, "center", Some(60)).to_string()).is_ok());
        let mut percentage = media_doc(uuid, "align-start", Some(50));
        percentage["content"][0]["attrs"]["width"] = json!(50.0);
        percentage["content"][0]["attrs"]["widthType"] = json!("percentage");
        assert!(parse_document(&percentage.to_string()).is_ok());
        let mut pixel = media_doc(uuid, "align-start", Some(720));
        pixel["content"][0]["attrs"]["widthType"] = json!("pixel");
        assert!(parse_document(&pixel.to_string()).is_ok());
        let mut wide = media_doc(uuid, "wide", Some(50));
        wide["content"][0]["attrs"]["widthType"] = json!("percentage");
        assert!(parse_document(&wide.to_string()).is_ok());

        // Invalid media type, id, collection, layout, width and height.
        let mut bad_type = media_doc(uuid, "align-start", None);
        bad_type["content"][0]["content"][0]["attrs"]["type"] = json!("link");
        assert!(parse_document(&bad_type.to_string()).is_err());

        let mut bad_id = media_doc("not-a-uuid", "align-start", None);
        bad_id["content"][0]["content"][0]["attrs"]["id"] = json!("media-1");
        assert!(parse_document(&bad_id.to_string()).is_err());

        let mut missing_collection = media_doc(uuid, "align-start", None);
        missing_collection["content"][0]["content"][0]["attrs"].as_object_mut().unwrap().remove("collection");
        assert!(parse_document(&missing_collection.to_string()).is_err());

        let mut bad_layout = media_doc(uuid, "sideways", None);
        bad_layout["content"][0]["attrs"]["layout"] = json!("sideways");
        assert!(parse_document(&bad_layout.to_string()).is_err());

        let mut bad_width = media_doc(uuid, "align-start", Some(101));
        bad_width["content"][0]["attrs"]["width"] = json!(101);
        assert!(parse_document(&bad_width.to_string()).is_err());

        let mut bad_percentage = media_doc(uuid, "align-start", Some(101));
        bad_percentage["content"][0]["attrs"]["widthType"] = json!("percentage");
        assert!(parse_document(&bad_percentage.to_string()).is_err());

        let mut bad_width_type = media_doc(uuid, "align-start", Some(50));
        bad_width_type["content"][0]["attrs"]["widthType"] = json!("percent");
        assert!(parse_document(&bad_width_type.to_string()).is_err());

        let mut pixel_fraction = media_doc(uuid, "align-start", Some(50));
        pixel_fraction["content"][0]["attrs"]["width"] = json!(50.5);
        pixel_fraction["content"][0]["attrs"]["widthType"] = json!("pixel");
        assert!(parse_document(&pixel_fraction.to_string()).is_err());

        let mut pixel_negative = media_doc(uuid, "align-start", Some(50));
        pixel_negative["content"][0]["attrs"]["width"] = json!(-1);
        pixel_negative["content"][0]["attrs"]["widthType"] = json!("pixel");
        assert!(parse_document(&pixel_negative.to_string()).is_err());

        let mut pixel_zero = media_doc(uuid, "align-start", Some(0));
        pixel_zero["content"][0]["attrs"]["widthType"] = json!("pixel");
        assert!(parse_document(&pixel_zero.to_string()).is_err());

        let mut pixel_max = media_doc(uuid, "align-start", Some(10_000));
        pixel_max["content"][0]["attrs"]["widthType"] = json!("pixel");
        assert!(parse_document(&pixel_max.to_string()).is_ok());

        let mut pixel_over = media_doc(uuid, "align-start", Some(10_001));
        pixel_over["content"][0]["attrs"]["widthType"] = json!("pixel");
        assert!(parse_document(&pixel_over.to_string()).is_err());

        let mut bad_img_width = media_doc(uuid, "align-start", None);
        bad_img_width["content"][0]["content"][0]["attrs"]["width"] = json!(0);
        assert!(parse_document(&bad_img_width.to_string()).is_err());

        let mut bad_height = media_doc(uuid, "align-start", None);
        bad_height["content"][0]["content"][0]["attrs"]["height"] = json!("tall");
        assert!(parse_document(&bad_height.to_string()).is_err());

        let mut extra_attr = media_doc(uuid, "align-start", None);
        extra_attr["content"][0]["content"][0]["attrs"]["url"] = json!("https://example.test/x");
        assert!(parse_document(&extra_attr.to_string()).is_err());

        let mut two_children = media_doc(uuid, "align-start", None);
        let media = two_children["content"][0]["content"][0].clone();
        two_children["content"][0]["content"] = json!([media, media]);
        assert!(parse_document(&two_children.to_string()).is_err());

        // Placement: media only inside mediaSingle; mediaSingle only at block level.
        let single = media_doc(uuid, "align-start", None)["content"][0].clone();
        let bare_media = single["content"][0].clone();
        let at_root = json!({ "type": "doc", "version": 1, "content": [bare_media.clone()] });
        assert!(parse_document(&at_root.to_string()).is_err());
        let in_paragraph = json!({ "type": "doc", "version": 1, "content": [
            { "type": "paragraph", "content": [single.clone()] }
        ]});
        assert!(parse_document(&in_paragraph.to_string()).is_err());
        let media_in_paragraph = json!({ "type": "doc", "version": 1, "content": [
            { "type": "paragraph", "content": [bare_media] }
        ]});
        assert!(parse_document(&media_in_paragraph.to_string()).is_err());
        let in_list = json!({ "type": "doc", "version": 1, "content": [{ "type": "bulletList", "content": [
            { "type": "listItem", "content": [
                { "type": "paragraph", "content": [{ "type": "text", "text": "see" }] },
                single.clone()
            ]}
        ]}]});
        assert!(parse_document(&in_list.to_string()).is_ok());
        let in_quote = json!({ "type": "doc", "version": 1, "content": [
            { "type": "blockquote", "content": [single] }
        ]});
        assert!(parse_document(&in_quote.to_string()).is_ok());

        // Placeholders only parse when explicitly allowed.
        let placeholder = media_doc("local-image:img-1", "align-start", None);
        assert!(parse_document(&placeholder.to_string()).is_err());
        assert!(parse_document_with_placeholders(&placeholder.to_string(), &["img-1"]).is_ok());
        assert!(parse_document_with_placeholders(&placeholder.to_string(), &["other"]).is_err());
    }

    #[test]
    fn substitutes_media_placeholders_and_requires_each_once() {
        let uuid = "6f1c2a9e-3d4b-4f5a-8c7d-9e0f1a2b3c4d";
        let mut doc = media_doc("local-image:img-1", "align-start", None);
        let mut replacements = BTreeMap::new();
        replacements.insert(
            "img-1".to_owned(),
            MediaReplacement {
                media_id: uuid.to_owned(),
                alt: "depot-scan.png".into(),
                width: 720,
                height: 420,
            },
        );
        substitute_media_placeholders(&mut doc, &replacements).unwrap();
        let media = &doc["content"][0]["content"][0]["attrs"];
        assert_eq!(media["id"], json!(uuid));
        assert_eq!(media["type"], json!("file"));
        assert_eq!(media["collection"], json!(""));
        assert_eq!(media["alt"], json!("depot-scan.png"));
        assert_eq!(media["width"], json!(720));
        assert_eq!(media["height"], json!(420));
        assert!(parse_document(&doc.to_string()).is_ok());

        let mut duplicate = media_doc("local-image:img-1", "align-start", None);
        let media = duplicate["content"][0]["content"][0].clone();
        duplicate["content"][0]["content"] = json!([media, media]);
        assert!(substitute_media_placeholders(&mut duplicate, &replacements).is_err());

        let mut missing = media_doc(uuid, "align-start", None);
        assert!(substitute_media_placeholders(&mut missing, &replacements).is_err());
    }

    #[test]
    fn parse_document_enforces_size_node_and_depth_caps() {
        let huge = json!({
            "type": "doc",
            "version": 1,
            "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "a".repeat(MAX_DOCUMENT_BYTES) }] }]
        });
        assert!(parse_document(&huge.to_string()).unwrap_err().contains("too large"));

        let many: Vec<Value> = (0..=MAX_DOCUMENT_NODES).map(|_| json!({ "type": "rule" })).collect();
        let many_doc = json!({ "type": "doc", "version": 1, "content": many });
        let raw = many_doc.to_string();
        assert!(raw.len() < MAX_DOCUMENT_BYTES, "fixture must hit the node cap, not the size cap");
        assert!(parse_document(&raw).unwrap_err().contains("too many"));

        let mut deep = json!({ "type": "text", "text": "deep" });
        for _ in 0..=MAX_DOCUMENT_DEPTH {
            deep = json!({ "type": "blockquote", "content": [deep] });
        }
        let deep_doc = json!({ "type": "doc", "version": 1, "content": [deep] });
        let deep_err = parse_document(&deep_doc.to_string()).unwrap_err();
        assert!(deep_err.contains("deeply"), "{deep_err}");
    }
}
