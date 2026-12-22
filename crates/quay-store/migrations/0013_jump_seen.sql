-- Lightweight index of tickets seen in Space lists, child lists and remote
-- jump search, so jump search can find tickets that were never cached in full.
-- Bounded by pruning oldest seen_at rows.

CREATE TABLE jump_seen (
    key TEXT PRIMARY KEY,
    summary TEXT NOT NULL,
    status_id TEXT NOT NULL,
    status_name TEXT NOT NULL,
    status_category TEXT NOT NULL,
    space_key TEXT NOT NULL,
    updated INTEGER NOT NULL,
    seen_at INTEGER NOT NULL
) STRICT;

CREATE INDEX jump_seen_seen_at ON jump_seen (seen_at);
