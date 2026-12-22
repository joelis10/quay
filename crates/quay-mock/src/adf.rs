//! Atlassian Document Format helpers. Fixtures use both plain paragraphs and
//! richer nodes (code blocks, blockquotes, lists, links, mentions, hard breaks).

use serde_json::{Value, json};

/// A plain text node.
pub(crate) fn text_node(value: &str) -> Value {
    json!({ "type": "text", "text": value })
}

/// A paragraph containing a single text node.
pub(crate) fn paragraph(value: &str) -> Value {
    paragraph_nodes(vec![text_node(value)])
}

/// A paragraph built from arbitrary inline nodes.
pub(crate) fn paragraph_nodes(nodes: Vec<Value>) -> Value {
    json!({ "type": "paragraph", "content": nodes })
}

/// A document built from top-level block nodes.
pub(crate) fn doc(nodes: Vec<Value>) -> Value {
    json!({ "type": "doc", "version": 1, "content": nodes })
}

/// Converts plain text into ADF with one paragraph per line.
pub(crate) fn doc_from_text(value: &str) -> Value {
    let blocks = value
        .split('\n')
        .map(|line| if line.is_empty() { paragraph_nodes(Vec::new()) } else { paragraph(line) })
        .collect();
    doc(blocks)
}

/// A text node carrying a link mark.
pub(crate) fn link_text(value: &str, href: &str) -> Value {
    json!({
        "type": "text",
        "text": value,
        "marks": [{ "type": "link", "attrs": { "href": href } }]
    })
}

/// A user mention node.
pub(crate) fn mention(account_id: &str, display_name: &str) -> Value {
    json!({
        "type": "mention",
        "attrs": {
            "id": account_id,
            "text": format!("@{display_name}"),
            "accessLevel": ""
        }
    })
}

/// A hard line break inside a paragraph.
pub(crate) fn hard_break() -> Value {
    json!({ "type": "hardBreak" })
}

/// A fenced code block, such as a stack trace.
pub(crate) fn code_block(language: &str, code: &str) -> Value {
    json!({
        "type": "codeBlock",
        "attrs": { "language": language },
        "content": [{ "type": "text", "text": code }]
    })
}

/// A blockquote containing the given paragraphs.
pub(crate) fn blockquote(paragraphs: Vec<Value>) -> Value {
    json!({ "type": "blockquote", "content": paragraphs })
}

/// A bullet list with one item per string.
pub(crate) fn bullet_list(items: &[&str]) -> Value {
    let content: Vec<Value> =
        items.iter().map(|item| json!({ "type": "listItem", "content": [paragraph(item)] })).collect();
    json!({ "type": "bulletList", "content": content })
}

/// Flattens an ADF document to plain text for substring search.
pub(crate) fn plain_text(node: &Value) -> String {
    let mut out = String::new();
    collect(node, &mut out);
    out.trim().to_string()
}

fn collect(node: &Value, out: &mut String) {
    match node.get("type").and_then(Value::as_str) {
        Some("text") => {
            if let Some(value) = node.get("text").and_then(Value::as_str) {
                out.push_str(value);
            }
        }
        Some("mention") => {
            if let Some(value) = node.pointer("/attrs/text").and_then(Value::as_str) {
                out.push_str(value);
            }
        }
        Some("hardBreak") => out.push('\n'),
        Some("paragraph" | "heading" | "listItem" | "blockquote" | "codeBlock") => {
            collect_children(node, out);
            out.push('\n');
        }
        _ => collect_children(node, out),
    }
}

fn collect_children(node: &Value, out: &mut String) {
    if let Some(children) = node.get("content").and_then(Value::as_array) {
        for child in children {
            collect(child, out);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doc_from_text_makes_one_paragraph_per_line() {
        let value = doc_from_text("first line\n\nthird line");
        let content = value["content"].as_array().unwrap();
        assert_eq!(content.len(), 3);
        assert_eq!(content[0]["content"][0]["text"], "first line");
        assert_eq!(content[1]["content"].as_array().unwrap().len(), 0);
        assert_eq!(content[2]["content"][0]["text"], "third line");
    }

    #[test]
    fn plain_text_covers_rich_nodes() {
        let document = doc(vec![
            paragraph_nodes(vec![
                text_node("Hello "),
                mention("me-0001", "Alex Morgan"),
                hard_break(),
                link_text("docs", "https://example.invalid/docs"),
            ]),
            blockquote(vec![paragraph("quoted words")]),
            bullet_list(&["one", "two"]),
            code_block("text", "line one\nline two"),
        ]);
        let plain = plain_text(&document);
        assert!(plain.contains("Hello @Alex Morgan"));
        assert!(plain.contains("docs"));
        assert!(plain.contains("quoted words"));
        assert!(plain.contains("two"));
        assert!(plain.contains("line one\nline two"));
    }
}
