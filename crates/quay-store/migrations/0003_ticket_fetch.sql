-- When each issue, all its comments and its changelog were last fetched in
-- full for the ticket page.
CREATE TABLE ticket_fetches (
    issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
    fetched_at INTEGER NOT NULL
) STRICT;
