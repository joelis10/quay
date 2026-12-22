//! A small hand-written JQL subset: tokenizer, clause parser, matcher and
//! sorter. Anything outside the supported grammar is rejected with the clause
//! text so callers can surface Jira's 400 response.

use std::cmp::Ordering;

use crate::model::{Issue, ME_ID};
use crate::state::Inner;
use crate::time::parse_jql_datetime;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct JqlError {
    pub clause: String,
}

impl JqlError {
    fn new(clause: impl Into<String>) -> Self {
        Self { clause: clause.into() }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Query {
    pub clauses: Vec<Clause>,
    pub order: Vec<OrderBy>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OrderBy {
    pub field: OrderField,
    pub descending: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OrderField {
    Updated,
    Created,
    Key,
    Priority,
    Summary,
    Status,
    Assignee,
    Type,
    Rank,
    LastViewed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DateField {
    Updated,
    Created,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CmpOp {
    Ge,
    Gt,
    Le,
    Lt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UserField {
    Assignee,
    Reporter,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum UserValue {
    CurrentUser,
    Account(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum UserOp {
    Equals { negated: bool, values: Vec<UserValue> },
    IsEmpty,
    IsNotEmpty,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Clause {
    Project { negated: bool, values: Vec<String> },
    Key { negated: bool, values: Vec<String> },
    Date { field: DateField, op: CmpOp, millis: i64 },
    User { field: UserField, op: UserOp },
    StatusCategory { negated: bool, category: String },
    Status { negated: bool, values: Vec<String> },
    Labels { negated: bool, value: String },
    Priority { negated: bool, values: Vec<String> },
    IssueType { negated: bool, values: Vec<String> },
    Parent { negated: bool, values: Vec<String> },
    Text { value: String },
    SummaryText { value: String },
    And(Vec<Clause>),
    Or(Vec<Clause>),
    Not(Box<Clause>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Tok {
    Word(String),
    Quoted(String),
    Op(String),
    LParen,
    RParen,
    Comma,
}

impl Tok {
    fn display(&self) -> String {
        match self {
            Self::Word(w) => w.clone(),
            Self::Quoted(q) => format!("\"{q}\""),
            Self::Op(o) => o.clone(),
            Self::LParen => "(".into(),
            Self::RParen => ")".into(),
            Self::Comma => ",".into(),
        }
    }
}

fn tokenize(input: &str) -> Result<Vec<Tok>, JqlError> {
    let mut chars = input.chars().peekable();
    let mut tokens = Vec::new();
    while let Some(&c) = chars.peek() {
        if c.is_whitespace() {
            chars.next();
            continue;
        }
        match c {
            '(' => {
                chars.next();
                tokens.push(Tok::LParen);
            }
            ')' => {
                chars.next();
                tokens.push(Tok::RParen);
            }
            ',' => {
                chars.next();
                tokens.push(Tok::Comma);
            }
            '=' | '~' => {
                chars.next();
                tokens.push(Tok::Op(c.to_string()));
            }
            '!' => {
                chars.next();
                if chars.peek() == Some(&'=') {
                    chars.next();
                    tokens.push(Tok::Op("!=".into()));
                } else {
                    return Err(JqlError::new("!"));
                }
            }
            '>' | '<' => {
                chars.next();
                if chars.peek() == Some(&'=') {
                    chars.next();
                    tokens.push(Tok::Op(format!("{c}=")));
                } else {
                    tokens.push(Tok::Op(c.to_string()));
                }
            }
            '"' | '\'' => {
                let quote = c;
                chars.next();
                let mut value = String::new();
                let mut closed = false;
                while let Some(ch) = chars.next() {
                    if ch == '\\' {
                        if let Some(escaped) = chars.next() {
                            value.push(escaped);
                        }
                    } else if ch == quote {
                        closed = true;
                        break;
                    } else {
                        value.push(ch);
                    }
                }
                if !closed {
                    return Err(JqlError::new(format!("{quote}{value}")));
                }
                tokens.push(Tok::Quoted(value));
            }
            _ => {
                let mut word = String::new();
                while let Some(&ch) = chars.peek() {
                    if ch.is_whitespace()
                        || matches!(ch, '(' | ')' | ',' | '=' | '!' | '~' | '<' | '>' | '"' | '\'')
                    {
                        break;
                    }
                    word.push(ch);
                    chars.next();
                }
                if word.is_empty() {
                    return Err(JqlError::new(c.to_string()));
                }
                tokens.push(Tok::Word(word));
            }
        }
    }
    Ok(tokens)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NamedList {
    Status,
    Priority,
    IssueType,
}

struct Parser {
    tokens: Vec<Tok>,
    pos: usize,
    now: i64,
}

impl Parser {
    fn peek(&self) -> Option<&Tok> {
        self.tokens.get(self.pos)
    }

    fn advance(&mut self) -> Option<Tok> {
        let token = self.tokens.get(self.pos).cloned();
        if token.is_some() {
            self.pos += 1;
        }
        token
    }

    fn is_kw(&self, keyword: &str) -> bool {
        matches!(self.peek(), Some(Tok::Word(word)) if word.eq_ignore_ascii_case(keyword))
    }

    fn take_kw(&mut self, keyword: &str) -> bool {
        if self.is_kw(keyword) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn peek_op(&self, op: &str) -> bool {
        matches!(self.peek(), Some(Tok::Op(actual)) if actual == op)
    }

    /// Builds an error containing the text of the clause starting at `start`,
    /// stopping at the next top-level AND or ORDER keyword.
    fn error_from(&self, start: usize) -> JqlError {
        let mut depth = 0i32;
        let mut parts: Vec<Tok> = Vec::new();
        for token in self.tokens.iter().skip(start) {
            match token {
                Tok::LParen => {
                    depth += 1;
                    parts.push(token.clone());
                }
                Tok::RParen => {
                    depth -= 1;
                    parts.push(token.clone());
                }
                Tok::Word(word)
                    if depth == 0
                        && !parts.is_empty()
                        && (word.eq_ignore_ascii_case("and") || word.eq_ignore_ascii_case("order")) =>
                {
                    break;
                }
                _ => parts.push(token.clone()),
            }
        }
        if parts.is_empty() {
            let text = self.tokens.get(start).map_or_else(|| "empty query".into(), Tok::display);
            return JqlError::new(text);
        }
        JqlError::new(join_tokens(&parts))
    }

    fn parse_query(&mut self) -> Result<Query, JqlError> {
        let mut clauses = Vec::new();
        if self.peek().is_some() && !self.is_kw("order") {
            match self.parse_or()? {
                Clause::And(parts) => clauses = parts,
                other => clauses.push(other),
            }
        }
        let mut order = Vec::new();
        if self.is_kw("order") {
            order = self.parse_order()?;
        }
        if self.peek().is_some() {
            return Err(self.error_from(self.pos));
        }
        if order.is_empty() {
            order.push(OrderBy { field: OrderField::Updated, descending: true });
        }
        Ok(Query { clauses, order })
    }

    /// `a OR b OR c`
    fn parse_or(&mut self) -> Result<Clause, JqlError> {
        let mut parts = vec![self.parse_and()?];
        while self.take_kw("or") {
            parts.push(self.parse_and()?);
        }
        Ok(if parts.len() == 1 { parts.remove(0) } else { Clause::Or(parts) })
    }

    /// `a AND b AND c`
    fn parse_and(&mut self) -> Result<Clause, JqlError> {
        let mut parts = vec![self.parse_unary()?];
        while self.take_kw("and") {
            parts.push(self.parse_unary()?);
        }
        Ok(if parts.len() == 1 { parts.remove(0) } else { Clause::And(parts) })
    }

    /// `NOT x`, `( expr )` or a single clause.
    fn parse_unary(&mut self) -> Result<Clause, JqlError> {
        let start = self.pos;
        if self.peek().is_none() || self.is_kw("order") {
            return Err(JqlError::new("AND"));
        }
        if self.take_kw("not") {
            return Ok(Clause::Not(Box::new(self.parse_unary()?)));
        }
        if matches!(self.peek(), Some(Tok::LParen)) {
            self.pos += 1;
            let inner = self.parse_or()?;
            if !matches!(self.advance(), Some(Tok::RParen)) {
                return Err(self.error_from(start));
            }
            return Ok(inner);
        }
        self.parse_clause(start)
    }

    fn parse_order(&mut self) -> Result<Vec<OrderBy>, JqlError> {
        let start = self.pos;
        if !self.take_kw("order") || !self.take_kw("by") {
            return Err(self.error_from(start));
        }
        let mut list = Vec::new();
        loop {
            let field = match self.advance() {
                Some(Tok::Word(word)) if word.eq_ignore_ascii_case("updated") => OrderField::Updated,
                Some(Tok::Word(word)) if word.eq_ignore_ascii_case("created") => OrderField::Created,
                Some(Tok::Word(word)) if word.eq_ignore_ascii_case("key") => OrderField::Key,
                Some(Tok::Word(word)) if word.eq_ignore_ascii_case("priority") => OrderField::Priority,
                Some(Tok::Word(word)) if word.eq_ignore_ascii_case("summary") => OrderField::Summary,
                Some(Tok::Word(word)) if word.eq_ignore_ascii_case("status") => OrderField::Status,
                Some(Tok::Word(word)) if word.eq_ignore_ascii_case("assignee") => OrderField::Assignee,
                Some(Tok::Word(word))
                    if word.eq_ignore_ascii_case("issuetype") || word.eq_ignore_ascii_case("type") =>
                {
                    OrderField::Type
                }
                // Jira's docs note Rank is case sensitive; accept it as written
                // or lower-cased in the mock's small grammar.
                Some(Tok::Word(word)) if word.eq_ignore_ascii_case("rank") => OrderField::Rank,
                Some(Tok::Word(word)) if word.eq_ignore_ascii_case("lastviewed") => OrderField::LastViewed,
                _ => return Err(self.error_from(start)),
            };
            let descending = if self.take_kw("desc") {
                true
            } else {
                self.take_kw("asc");
                false
            };
            list.push(OrderBy { field, descending });
            if self.peek() == Some(&Tok::Comma) {
                self.pos += 1;
                continue;
            }
            break;
        }
        Ok(list)
    }

    fn parse_clause(&mut self, start: usize) -> Result<Clause, JqlError> {
        let field = match self.advance() {
            Some(Tok::Word(word)) => word.to_ascii_lowercase(),
            _ => return Err(self.error_from(start)),
        };
        match field.as_str() {
            "project" => self.parse_key_clause(start, true),
            // Jira treats `key`, `id` and `issue` as one field matching either.
            "key" | "id" | "issue" | "issuekey" => self.parse_key_clause(start, false),
            "updated" => self.parse_date_clause(start, DateField::Updated),
            "created" => self.parse_date_clause(start, DateField::Created),
            "assignee" => self.parse_user_clause(start, UserField::Assignee),
            "reporter" => self.parse_user_clause(start, UserField::Reporter),
            "statuscategory" => self.parse_status_category(start),
            "status" => self.parse_named_list_clause(start, NamedList::Status),
            "priority" => self.parse_named_list_clause(start, NamedList::Priority),
            "issuetype" | "type" => self.parse_named_list_clause(start, NamedList::IssueType),
            "parent" => self.parse_parent_clause(start),
            "labels" => self.parse_labels(start),
            "text" => self.parse_text(start),
            "summary" => self.parse_summary_text(start),
            _ => Err(self.error_from(start)),
        }
    }

    /// Parses `= x`, `!= x`, `in (a, b)` or `not in (a, b)`.
    fn parse_multi_operator(&mut self, start: usize) -> Result<(bool, bool), JqlError> {
        if self.peek_op("=") {
            self.pos += 1;
            return Ok((false, false));
        }
        if self.peek_op("!=") {
            self.pos += 1;
            return Ok((true, false));
        }
        if self.take_kw("in") {
            return Ok((false, true));
        }
        if self.take_kw("not") {
            if self.take_kw("in") {
                return Ok((true, true));
            }
            return Err(self.error_from(start));
        }
        Err(self.error_from(start))
    }

    fn take_value(&mut self, start: usize) -> Result<String, JqlError> {
        match self.peek().cloned() {
            Some(Tok::Word(word)) => {
                self.pos += 1;
                Ok(word)
            }
            Some(Tok::Quoted(value)) => {
                self.pos += 1;
                Ok(value)
            }
            _ => Err(self.error_from(start)),
        }
    }

    fn parse_value_list(&mut self, start: usize) -> Result<Vec<String>, JqlError> {
        if self.peek() != Some(&Tok::LParen) {
            return Err(self.error_from(start));
        }
        self.pos += 1;
        let mut values = Vec::new();
        loop {
            if self.peek() == Some(&Tok::RParen) {
                self.pos += 1;
                break;
            }
            values.push(self.take_value(start)?);
            if self.peek() == Some(&Tok::Comma) {
                self.pos += 1;
                continue;
            }
            if self.peek() == Some(&Tok::RParen) {
                self.pos += 1;
                break;
            }
            return Err(self.error_from(start));
        }
        Ok(values)
    }

    fn parse_key_clause(&mut self, start: usize, is_project: bool) -> Result<Clause, JqlError> {
        let (negated, multi) = self.parse_multi_operator(start)?;
        let values = if multi { self.parse_value_list(start)? } else { vec![self.take_value(start)?] };
        if is_project { Ok(Clause::Project { negated, values }) } else { Ok(Clause::Key { negated, values }) }
    }

    fn parse_parent_clause(&mut self, start: usize) -> Result<Clause, JqlError> {
        let (negated, multi) = self.parse_multi_operator(start)?;
        let values = if multi { self.parse_value_list(start)? } else { vec![self.take_value(start)?] };
        Ok(Clause::Parent { negated, values })
    }

    fn parse_named_list_clause(&mut self, start: usize, field: NamedList) -> Result<Clause, JqlError> {
        let (negated, multi) = self.parse_multi_operator(start)?;
        let values = if multi { self.parse_value_list(start)? } else { vec![self.take_value(start)?] };
        Ok(match field {
            NamedList::Status => Clause::Status { negated, values },
            NamedList::Priority => Clause::Priority { negated, values },
            NamedList::IssueType => Clause::IssueType { negated, values },
        })
    }

    fn parse_date_clause(&mut self, start: usize, field: DateField) -> Result<Clause, JqlError> {
        let op = match self.advance() {
            Some(Tok::Op(op)) if op == ">=" => CmpOp::Ge,
            Some(Tok::Op(op)) if op == ">" => CmpOp::Gt,
            Some(Tok::Op(op)) if op == "<=" => CmpOp::Le,
            Some(Tok::Op(op)) if op == "<" => CmpOp::Lt,
            _ => return Err(self.error_from(start)),
        };
        let millis = self.parse_date_value(start)?;
        Ok(Clause::Date { field, op, millis })
    }

    fn parse_date_value(&mut self, start: usize) -> Result<i64, JqlError> {
        let mut raw = match self.peek().cloned() {
            Some(Tok::Quoted(value)) => {
                self.pos += 1;
                value
            }
            Some(Tok::Word(word)) => {
                self.pos += 1;
                word
            }
            _ => return Err(self.error_from(start)),
        };
        // Quotes are optional in the mock, so `2026-12-17 09:30` arrives as two words.
        if let Some(Tok::Word(next)) = self.peek().cloned()
            && looks_like_date(&raw)
            && looks_like_time(&next)
        {
            raw = format!("{raw} {next}");
            self.pos += 1;
        }
        if let Some(relative) = parse_relative(&raw, self.now) {
            return Ok(relative);
        }
        parse_jql_datetime(&raw).ok_or_else(|| self.error_from(start))
    }

    fn parse_user_clause(&mut self, start: usize, field: UserField) -> Result<Clause, JqlError> {
        let op = if self.take_kw("is") {
            let negated = self.take_kw("not");
            if !self.take_kw("empty") {
                return Err(self.error_from(start));
            }
            if negated { UserOp::IsNotEmpty } else { UserOp::IsEmpty }
        } else if self.peek_op("=") || self.peek_op("!=") {
            let negated = self.peek_op("!=");
            self.pos += 1;
            let value = self.parse_user_value(start)?;
            UserOp::Equals { negated, values: vec![value] }
        } else if self.take_kw("in") {
            let values = self.parse_user_list(start)?;
            UserOp::Equals { negated: false, values }
        } else if self.take_kw("not") {
            if !self.take_kw("in") {
                return Err(self.error_from(start));
            }
            let values = self.parse_user_list(start)?;
            UserOp::Equals { negated: true, values }
        } else {
            return Err(self.error_from(start));
        };
        Ok(Clause::User { field, op })
    }

    fn parse_user_value(&mut self, start: usize) -> Result<UserValue, JqlError> {
        match self.peek().cloned() {
            Some(Tok::Word(word)) if word.eq_ignore_ascii_case("currentuser") => {
                self.pos += 1;
                if self.peek() != Some(&Tok::LParen) {
                    return Err(self.error_from(start));
                }
                self.pos += 1;
                if self.peek() != Some(&Tok::RParen) {
                    return Err(self.error_from(start));
                }
                self.pos += 1;
                Ok(UserValue::CurrentUser)
            }
            Some(Tok::Word(word)) => {
                self.pos += 1;
                Ok(UserValue::Account(word))
            }
            Some(Tok::Quoted(value)) => {
                self.pos += 1;
                Ok(UserValue::Account(value))
            }
            _ => Err(self.error_from(start)),
        }
    }

    fn parse_user_list(&mut self, start: usize) -> Result<Vec<UserValue>, JqlError> {
        if self.peek() != Some(&Tok::LParen) {
            return Err(self.error_from(start));
        }
        self.pos += 1;
        let mut values = Vec::new();
        loop {
            if self.peek() == Some(&Tok::RParen) {
                self.pos += 1;
                break;
            }
            values.push(self.parse_user_value(start)?);
            if self.peek() == Some(&Tok::Comma) {
                self.pos += 1;
                continue;
            }
            if self.peek() == Some(&Tok::RParen) {
                self.pos += 1;
                break;
            }
            return Err(self.error_from(start));
        }
        Ok(values)
    }

    fn parse_status_category(&mut self, start: usize) -> Result<Clause, JqlError> {
        let negated = if self.peek_op("=") {
            false
        } else if self.peek_op("!=") {
            true
        } else {
            return Err(self.error_from(start));
        };
        self.pos += 1;
        let mut raw = self.take_value(start)?;
        if let Some(Tok::Word(next)) = self.peek().cloned() {
            let combined = format!("{raw} {next}");
            if normalize_category(&combined).is_some() {
                raw = combined;
                self.pos += 1;
            }
        }
        let Some(category) = normalize_category(&raw) else {
            return Err(self.error_from(start));
        };
        Ok(Clause::StatusCategory { negated, category: category.to_string() })
    }

    fn parse_labels(&mut self, start: usize) -> Result<Clause, JqlError> {
        let negated = if self.peek_op("=") {
            false
        } else if self.peek_op("!=") {
            true
        } else {
            return Err(self.error_from(start));
        };
        self.pos += 1;
        let value = self.take_value(start)?;
        Ok(Clause::Labels { negated, value })
    }

    fn parse_text(&mut self, start: usize) -> Result<Clause, JqlError> {
        if !self.peek_op("~") {
            return Err(self.error_from(start));
        }
        self.pos += 1;
        let value = self.take_value(start)?;
        Ok(Clause::Text { value })
    }

    fn parse_summary_text(&mut self, start: usize) -> Result<Clause, JqlError> {
        if !self.peek_op("~") {
            return Err(self.error_from(start));
        }
        self.pos += 1;
        let value = self.take_value(start)?;
        Ok(Clause::SummaryText { value })
    }
}

fn join_tokens(tokens: &[Tok]) -> String {
    let mut out = String::new();
    for (index, token) in tokens.iter().enumerate() {
        let previous = index.checked_sub(1).and_then(|i| tokens.get(i));
        let attached_call = matches!(token, Tok::LParen)
            && matches!(previous, Some(Tok::Word(word)) if word.eq_ignore_ascii_case("currentuser"));
        let needs_space = index > 0
            && !matches!(token, Tok::RParen | Tok::Comma)
            && !matches!(previous, Some(Tok::LParen))
            && !attached_call;
        if needs_space {
            out.push(' ');
        }
        out.push_str(&token.display());
    }
    out
}

fn looks_like_date(raw: &str) -> bool {
    raw.len() == 10
        && raw.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() })
}

fn looks_like_time(raw: &str) -> bool {
    raw.contains(':') && raw.bytes().all(|b| b.is_ascii_digit() || b == b':')
}

/// Parses relative dates such as `-14d`, `-3h`, `-30m` against the mock clock.
fn parse_relative(raw: &str, now: i64) -> Option<i64> {
    let rest = raw.strip_prefix('-')?;
    let split = rest.find(|c: char| !c.is_ascii_digit())?;
    let (digits, unit) = rest.split_at(split);
    if digits.is_empty() {
        return None;
    }
    let amount: i64 = digits.parse().ok()?;
    let unit_millis: i64 = match unit.to_ascii_lowercase().as_str() {
        "s" => 1_000,
        "m" => 60_000,
        "h" => 3_600_000,
        "d" => 86_400_000,
        "w" => 7 * 86_400_000,
        _ => return None,
    };
    let delta = amount.checked_mul(unit_millis)?;
    now.checked_sub(delta)
}

fn normalize_category(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "new" | "to do" | "todo" => Some("new"),
        "indeterminate" | "in progress" => Some("indeterminate"),
        "done" => Some("done"),
        _ => None,
    }
}

/// Parses a JQL string against the supplied mock clock.
pub(crate) fn parse_jql(input: &str, now_millis: i64) -> Result<Query, JqlError> {
    let tokens = tokenize(input)?;
    let mut parser = Parser { tokens, pos: 0, now: now_millis };
    parser.parse_query()
}

fn clause_matches(inner: &Inner, issue: &Issue, clause: &Clause) -> bool {
    match clause {
        Clause::And(parts) => parts.iter().all(|c| clause_matches(inner, issue, c)),
        Clause::Or(parts) => parts.iter().any(|c| clause_matches(inner, issue, c)),
        Clause::Not(c) => !clause_matches(inner, issue, c),
        Clause::Project { negated, values } => {
            let hit = values.iter().any(|value| value.eq_ignore_ascii_case(&issue.project_key));
            hit != *negated
        }
        Clause::Key { negated, values } => {
            let hit = values.iter().any(|value| value.eq_ignore_ascii_case(&issue.key) || *value == issue.id);
            hit != *negated
        }
        Clause::Date { field, op, millis } => {
            let actual = match field {
                DateField::Updated => issue.updated,
                DateField::Created => issue.created,
            };
            match op {
                CmpOp::Ge => actual >= *millis,
                CmpOp::Gt => actual > *millis,
                CmpOp::Le => actual <= *millis,
                CmpOp::Lt => actual < *millis,
            }
        }
        Clause::User { field, op } => {
            let actual = match field {
                UserField::Assignee => issue.assignee_id.as_deref(),
                UserField::Reporter => Some(issue.reporter_id.as_str()),
            };
            match op {
                UserOp::IsEmpty => actual.is_none(),
                UserOp::IsNotEmpty => actual.is_some(),
                UserOp::Equals { negated, values } => {
                    let hit = match actual {
                        Some(account_id) => values.iter().any(|value| match value {
                            UserValue::CurrentUser => account_id == ME_ID,
                            UserValue::Account(expected) => expected == account_id,
                        }),
                        None => false,
                    };
                    hit != *negated
                }
            }
        }
        Clause::StatusCategory { negated, category } => {
            let actual =
                inner.status_def(&issue.status_id).map(|status| status.category.as_str()).unwrap_or("new");
            (actual == category) != *negated
        }
        Clause::Status { negated, values } => {
            let hit = inner.status_def(&issue.status_id).is_some_and(|status| {
                values.iter().any(|value| {
                    value.eq_ignore_ascii_case(&status.name) || value.eq_ignore_ascii_case(&status.id)
                })
            });
            hit != *negated
        }
        Clause::Labels { negated, value } => {
            let hit = issue.labels.iter().any(|label| label.eq_ignore_ascii_case(value));
            hit != *negated
        }
        Clause::Priority { negated, values } => {
            let hit = issue.priority_id.as_deref().is_some_and(|priority_id| {
                inner.priority_def(priority_id).is_some_and(|priority| {
                    values.iter().any(|value| {
                        value.eq_ignore_ascii_case(&priority.name) || value.eq_ignore_ascii_case(&priority.id)
                    })
                })
            });
            hit != *negated
        }
        Clause::IssueType { negated, values } => {
            let (id, name, _) = inner.issue_type(issue);
            let hit =
                values.iter().any(|value| value.eq_ignore_ascii_case(name) || value.eq_ignore_ascii_case(id));
            hit != *negated
        }
        Clause::Parent { negated, values } => {
            let hit = issue.parent_key.as_deref().is_some_and(|parent_key| {
                values.iter().any(|value| {
                    value.eq_ignore_ascii_case(parent_key)
                        || inner.issue(parent_key).is_some_and(|parent| value == &parent.id)
                })
            });
            hit != *negated
        }
        Clause::Text { value } => {
            let needle = value.to_lowercase();
            if issue.summary.to_lowercase().contains(&needle) {
                return true;
            }
            if let Some(description) = &issue.description
                && crate::adf::plain_text(description).to_lowercase().contains(&needle)
            {
                return true;
            }
            inner.comments.get(&issue.key).is_some_and(|comments| {
                comments.iter().any(|comment| comment.plain.to_lowercase().contains(&needle))
            })
        }
        Clause::SummaryText { value } => summary_matches(&issue.summary, value),
    }
}

/// Matches one Jira text-search term against a summary. Lucene backslash
/// escapes are removed; a trailing unescaped `*` is a prefix wildcard. Every
/// whitespace-separated term must match, case-insensitively.
fn summary_term_matches(summary_lower: &str, token: &str) -> bool {
    let mut literal = String::new();
    let mut wildcard = false;
    let mut chars = token.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' => {
                if let Some(next) = chars.next() {
                    literal.push(next);
                } else {
                    literal.push('\\');
                }
            }
            '*' if chars.peek().is_none() => wildcard = true,
            other => literal.push(other),
        }
    }
    let literal = literal.to_lowercase();
    if literal.is_empty() {
        return false;
    }
    if wildcard {
        let word_literal = literal.chars().all(|ch| ch.is_alphanumeric() || ch == '_' || ch == '-');
        if word_literal {
            summary_lower
                .split(|ch: char| !(ch.is_alphanumeric() || ch == '_' || ch == '-'))
                .any(|word| !word.is_empty() && word.starts_with(&literal))
        } else {
            summary_lower.contains(&literal)
        }
    } else {
        summary_lower.contains(&literal)
    }
}

fn summary_matches(summary: &str, value: &str) -> bool {
    let summary_lower = summary.to_lowercase();
    value.split_whitespace().all(|term| summary_term_matches(&summary_lower, term))
}

/// The first unknown positive `key` / `id` / `issue` lookup value, which
/// Jira rejects with a 400 rather than returning an empty result.
pub(crate) fn unknown_key_lookup(inner: &Inner, clauses: &[Clause]) -> Option<String> {
    for clause in clauses {
        match clause {
            Clause::Key { negated: false, values } => {
                for value in values {
                    if inner.issue(value).is_none() {
                        return Some(value.clone());
                    }
                }
            }
            Clause::And(parts) | Clause::Or(parts) => {
                if let Some(value) = unknown_key_lookup(inner, parts) {
                    return Some(value);
                }
            }
            _ => {}
        }
    }
    None
}

/// True when the issue satisfies every clause.
pub(crate) fn matches(inner: &Inner, issue: &Issue, clauses: &[Clause]) -> bool {
    clauses.iter().all(|clause| clause_matches(inner, issue, clause))
}

fn priority_rank(inner: &Inner, priority_id: Option<&str>) -> u8 {
    priority_id.and_then(|id| inner.priority_def(id)).map(|priority| priority.rank).unwrap_or(0)
}

fn status_name(inner: &Inner, issue: &Issue) -> String {
    inner.status_def(&issue.status_id).map(|status| status.name.to_lowercase()).unwrap_or_default()
}

fn assignee_name(inner: &Inner, issue: &Issue) -> String {
    issue
        .assignee_id
        .as_deref()
        .and_then(|id| inner.user(id))
        .map(|user| user.display_name.to_lowercase())
        .unwrap_or_default()
}

fn split_key(key: &str) -> (&str, Option<u64>) {
    match key.rsplit_once('-') {
        Some((prefix, suffix)) => (prefix, suffix.parse::<u64>().ok()),
        None => (key, None),
    }
}

fn natural_key_cmp(a: &str, b: &str) -> Ordering {
    let (a_prefix, a_number) = split_key(a);
    let (b_prefix, b_number) = split_key(b);
    a_prefix.cmp(b_prefix).then_with(|| match (a_number, b_number) {
        (Some(x), Some(y)) => x.cmp(&y),
        _ => a.cmp(b),
    })
}

/// Sorts issues in place by the query's ORDER BY list. Ties always fall back
/// to the natural issue key so results are deterministic.
pub(crate) fn sort_issues(inner: &Inner, issues: &mut [&Issue], order: &[OrderBy]) {
    issues.sort_by(|a, b| {
        for entry in order {
            let cmp = match entry.field {
                OrderField::Updated => a.updated.cmp(&b.updated),
                OrderField::Created => a.created.cmp(&b.created),
                OrderField::Key => natural_key_cmp(&a.key, &b.key),
                OrderField::Priority => priority_rank(inner, a.priority_id.as_deref())
                    .cmp(&priority_rank(inner, b.priority_id.as_deref())),
                OrderField::Summary => a
                    .summary
                    .to_lowercase()
                    .cmp(&b.summary.to_lowercase())
                    .then_with(|| a.summary.cmp(&b.summary)),
                OrderField::Status => status_name(inner, a)
                    .cmp(&status_name(inner, b))
                    .then_with(|| a.status_id.cmp(&b.status_id)),
                OrderField::Assignee => {
                    assignee_name(inner, a).cmp(&assignee_name(inner, b)).then_with(|| a.key.cmp(&b.key))
                }
                OrderField::Type => inner.issue_type(a).1.cmp(inner.issue_type(b).1),
                // The mock ranks by creation order (numeric ids grow as issues are added).
                OrderField::Rank => a.numeric_id.cmp(&b.numeric_id),
                // Jira's lastViewed is per user; the mock has no view history
                // and approximates it with the issue's updated time.
                OrderField::LastViewed => a.updated.cmp(&b.updated),
            };
            let cmp = if entry.descending { cmp.reverse() } else { cmp };
            if cmp != Ordering::Equal {
                return cmp;
            }
        }
        natural_key_cmp(&a.key, &b.key)
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_797_525_667_118;

    fn parse(input: &str) -> Query {
        parse_jql(input, NOW).unwrap()
    }

    fn first_clause(input: &str) -> Clause {
        parse(input).clauses.remove(0)
    }

    #[test]
    fn tokenizer_handles_quotes_operators_and_lists() {
        let tokens = tokenize(r#"project in (HAL, "BRT") AND text ~ "a, b" ORDER BY priority DESC"#).unwrap();
        assert!(tokens.contains(&Tok::Quoted("a, b".into())));
        assert!(tokens.contains(&Tok::Op("~".into())));
        assert_eq!(tokens.last(), Some(&Tok::Word("DESC".into())));
    }

    #[test]
    fn project_clauses() {
        assert_eq!(
            first_clause("project = HAL"),
            Clause::Project { negated: false, values: vec!["HAL".into()] }
        );
        assert_eq!(
            first_clause("PROJECT IN (hal, BRT)"),
            Clause::Project { negated: false, values: vec!["hal".into(), "BRT".into()] }
        );
        assert_eq!(
            first_clause("project != HAL"),
            Clause::Project { negated: true, values: vec!["HAL".into()] }
        );
        assert_eq!(
            first_clause("project not in (HAL, BRT)"),
            Clause::Project { negated: true, values: vec!["HAL".into(), "BRT".into()] }
        );
    }

    #[test]
    fn key_clauses() {
        assert_eq!(first_clause("key = HAL-1"), Clause::Key { negated: false, values: vec!["HAL-1".into()] });
        assert_eq!(
            first_clause("key in (HAL-1, \"BRT-2\")"),
            Clause::Key { negated: false, values: vec!["HAL-1".into(), "BRT-2".into()] }
        );
        assert_eq!(
            first_clause("id in (\"10001\", 10002)"),
            Clause::Key { negated: false, values: vec!["10001".into(), "10002".into()] }
        );
    }

    #[test]
    fn date_clauses_absolute_and_relative() {
        assert_eq!(
            first_clause(r#"updated >= "2026-12-17 09:30""#),
            Clause::Date { field: DateField::Updated, op: CmpOp::Ge, millis: 1_797_499_800_000 }
        );
        assert_eq!(
            first_clause("created > 2026-12-17 09:30"),
            Clause::Date { field: DateField::Created, op: CmpOp::Gt, millis: 1_797_499_800_000 }
        );
        assert_eq!(
            first_clause("updated >= -14d"),
            Clause::Date { field: DateField::Updated, op: CmpOp::Ge, millis: NOW - 14 * 86_400_000 }
        );
        assert_eq!(
            first_clause("updated >= -3h"),
            Clause::Date { field: DateField::Updated, op: CmpOp::Ge, millis: NOW - 3 * 3_600_000 }
        );
        assert_eq!(
            first_clause("updated >= -30m"),
            Clause::Date { field: DateField::Updated, op: CmpOp::Ge, millis: NOW - 30 * 60_000 }
        );
    }

    #[test]
    fn user_clauses() {
        assert_eq!(
            first_clause("assignee = currentUser()"),
            Clause::User {
                field: UserField::Assignee,
                op: UserOp::Equals { negated: false, values: vec![UserValue::CurrentUser] }
            }
        );
        assert_eq!(
            first_clause("assignee is EMPTY"),
            Clause::User { field: UserField::Assignee, op: UserOp::IsEmpty }
        );
        assert_eq!(
            first_clause("assignee = priya-0002"),
            Clause::User {
                field: UserField::Assignee,
                op: UserOp::Equals { negated: false, values: vec![UserValue::Account("priya-0002".into())] }
            }
        );
        assert_eq!(
            first_clause("reporter = cust-0001"),
            Clause::User {
                field: UserField::Reporter,
                op: UserOp::Equals { negated: false, values: vec![UserValue::Account("cust-0001".into())] }
            }
        );
    }

    #[test]
    fn status_priority_label_and_text_clauses() {
        assert_eq!(
            first_clause("statusCategory = Done"),
            Clause::StatusCategory { negated: false, category: "done".into() }
        );
        assert_eq!(
            first_clause("statusCategory != In Progress"),
            Clause::StatusCategory { negated: true, category: "indeterminate".into() }
        );
        assert_eq!(
            first_clause("statusCategory = new"),
            Clause::StatusCategory { negated: false, category: "new".into() }
        );
        assert_eq!(
            first_clause(r#"status = "Waiting for support""#),
            Clause::Status { negated: false, values: vec!["Waiting for support".into()] }
        );
        assert_eq!(
            first_clause("status in (Resolved, Closed)"),
            Clause::Status { negated: false, values: vec!["Resolved".into(), "Closed".into()] }
        );
        assert_eq!(
            first_clause("labels = scanner"),
            Clause::Labels { negated: false, value: "scanner".into() }
        );
        assert_eq!(
            first_clause("priority in (High, Highest)"),
            Clause::Priority { negated: false, values: vec!["High".into(), "Highest".into()] }
        );
        assert_eq!(
            first_clause(r#"text ~ "pallet scanner""#),
            Clause::Text { value: "pallet scanner".into() }
        );
    }

    #[test]
    fn clauses_join_with_and_and_order_by_is_parsed() {
        let query =
            parse(r#"project = HAL AND assignee = currentUser() AND updated >= -2d ORDER BY priority ASC"#);
        assert_eq!(query.clauses.len(), 3);
        assert_eq!(query.order, vec![OrderBy { field: OrderField::Priority, descending: false }]);
        assert_eq!(
            parse("project = HAL").order,
            vec![OrderBy { field: OrderField::Updated, descending: true }]
        );
        assert_eq!(
            parse("key = HAL-1 ORDER BY key DESC").order,
            vec![OrderBy { field: OrderField::Key, descending: true }]
        );
    }

    #[test]
    fn unsupported_clauses_are_rejected_with_text() {
        let err = parse_jql("watcher = currentUser() ORDER BY updated DESC", NOW).unwrap_err();
        assert_eq!(err.clause, "watcher = currentUser()");
        let err = parse_jql("project = HAL OR sprint in openSprints()", NOW).unwrap_err();
        assert!(err.clause.starts_with("sprint"), "{}", err.clause);
        assert!(parse_jql("(project = HAL", NOW).is_err());
        assert!(parse_jql("NOT", NOW).is_err());
        let err = parse_jql("project = HAL ORDER BY watcher DESC", NOW).unwrap_err();
        assert_eq!(err.clause, "ORDER BY watcher DESC");
        assert!(parse_jql("statusCategory = Nothing", NOW).is_err());
        assert!(parse_jql("updated >= yesterday", NOW).is_err());
        assert!(parse_jql("text = hello", NOW).is_err());
        assert!(parse_jql("project = HAL AND", NOW).is_err());
    }

    #[test]
    fn empty_query_uses_default_order() {
        let query = parse("");
        assert!(query.clauses.is_empty());
        assert_eq!(query.order, vec![OrderBy { field: OrderField::Updated, descending: true }]);
    }
}
