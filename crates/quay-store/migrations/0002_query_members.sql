-- Which cached issues currently match each synced query (dashboard panels,
-- sidebar counts). Replaced wholesale on every sync of that query, so an
-- issue that stops matching drops out.
CREATE TABLE query_members (
    query TEXT NOT NULL,
    issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
    PRIMARY KEY (query, issue_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX query_members_issue ON query_members (issue_id);

-- When each query was last synced in full.
CREATE TABLE query_syncs (
    query TEXT PRIMARY KEY,
    synced_at INTEGER NOT NULL
) STRICT;
