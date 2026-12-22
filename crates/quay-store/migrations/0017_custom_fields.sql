-- Generic custom field values per ticket. One row per field that Jira
-- returned with a value on the ticket's last full refresh, so values are
-- available instantly and offline. `name` is the field's display label,
-- `kind` is its classified kind, and `too_large` marks a value over the
-- 16 KB cache cap (`value_json` is null while the classified kind is kept).
CREATE TABLE issue_custom_fields (
    issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
    field_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    value_json TEXT NOT NULL,
    too_large INTEGER NOT NULL DEFAULT 0 CHECK (too_large IN (0, 1)),
    fetched_at INTEGER NOT NULL,
    PRIMARY KEY (issue_id, field_id)
) STRICT;
