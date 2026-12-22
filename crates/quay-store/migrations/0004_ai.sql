-- AI results cache, daily automatic request counts and per-ticket sensitive
-- overrides. Cache rows are keyed by a hash of feature, provider, model,
-- prompt version and redacted input.

CREATE TABLE ai_cache (
    cache_key TEXT PRIMARY KEY,
    feature TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    issue_key TEXT,
    issue_updated INTEGER,
    comment_count INTEGER,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX ai_cache_expires ON ai_cache (expires_at);
CREATE INDEX ai_cache_issue ON ai_cache (issue_key);

CREATE TABLE ai_usage (
    day TEXT PRIMARY KEY,
    requests INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE ai_overrides (
    issue_key TEXT PRIMARY KEY,
    word TEXT NOT NULL,
    created_at INTEGER NOT NULL
) STRICT;
