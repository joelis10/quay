-- Initial schema for the local Quay cache.
-- All times are Unix epoch milliseconds.

CREATE TABLE users (
    account_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('atlassian', 'customer', 'app', 'unknown')),
    email TEXT,
    avatar_url TEXT
) STRICT;

CREATE TABLE spaces (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    avatar_url TEXT,
    colour TEXT,
    service_desk_id TEXT
) STRICT;

CREATE TABLE issues (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    space_key TEXT NOT NULL,
    summary TEXT NOT NULL,
    status_id TEXT NOT NULL,
    status_name TEXT NOT NULL,
    status_category TEXT NOT NULL,
    priority_id TEXT,
    priority_name TEXT,
    assignee_id TEXT REFERENCES users(account_id),
    reporter_id TEXT REFERENCES users(account_id),
    request_type TEXT,
    labels TEXT NOT NULL DEFAULT '[]',
    resolution TEXT,
    description_adf TEXT,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL
) STRICT;

CREATE INDEX issues_space_key_updated ON issues (space_key, updated DESC);
CREATE INDEX issues_updated ON issues (updated DESC);
CREATE INDEX issues_assignee ON issues (assignee_id);
CREATE INDEX issues_reporter ON issues (reporter_id);

CREATE TABLE comments (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
    author_id TEXT NOT NULL REFERENCES users(account_id),
    body_adf TEXT NOT NULL,
    body_text TEXT NOT NULL,
    public INTEGER NOT NULL CHECK (public IN (0, 1)),
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL
) STRICT;

CREATE INDEX comments_issue_created ON comments (issue_id, created);
CREATE INDEX comments_author ON comments (author_id);

CREATE TABLE changelog (
    id TEXT PRIMARY KEY,
    issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
    author_id TEXT REFERENCES users(account_id),
    created INTEGER NOT NULL,
    items TEXT NOT NULL
) STRICT;

CREATE INDEX changelog_issue_created ON changelog (issue_id, created);
CREATE INDEX changelog_author ON changelog (author_id);

-- No foreign key to issues: Tempo can reference issues that are not cached yet.
CREATE TABLE worklogs (
    tempo_id TEXT PRIMARY KEY,
    issue_id TEXT NOT NULL,
    author_account_id TEXT NOT NULL,
    started INTEGER NOT NULL,
    duration_seconds INTEGER NOT NULL,
    description TEXT NOT NULL,
    updated INTEGER NOT NULL
) STRICT;

CREATE INDEX worklogs_started ON worklogs (started);

CREATE TABLE sync_cursors (
    name TEXT PRIMARY KEY,
    value INTEGER NOT NULL
) STRICT;

CREATE TABLE kv (
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (scope, key)
) STRICT;

CREATE VIRTUAL TABLE comments_fts USING fts5(
    body_text,
    content='comments',
    content_rowid='seq',
    tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER comments_fts_ai AFTER INSERT ON comments BEGIN
    INSERT INTO comments_fts (rowid, body_text) VALUES (new.seq, new.body_text);
END;

CREATE TRIGGER comments_fts_ad AFTER DELETE ON comments BEGIN
    INSERT INTO comments_fts (comments_fts, rowid, body_text)
    VALUES ('delete', old.seq, old.body_text);
END;

CREATE TRIGGER comments_fts_au AFTER UPDATE ON comments BEGIN
    INSERT INTO comments_fts (comments_fts, rowid, body_text)
    VALUES ('delete', old.seq, old.body_text);
    INSERT INTO comments_fts (rowid, body_text) VALUES (new.seq, new.body_text);
END;
