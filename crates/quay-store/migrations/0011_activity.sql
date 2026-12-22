-- Locally recorded activity spans (frontmost app and optional window title)
-- and the Apps and sites rules. Nothing in these tables is sent anywhere.
-- Rule kind includes 'site' so website rules can be added in a later round.
CREATE TABLE activity_spans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started INTEGER NOT NULL,
    ended INTEGER NOT NULL,
    app_id TEXT NOT NULL,
    app_name TEXT NOT NULL,
    title TEXT,
    CHECK (ended > started)
) STRICT;

CREATE INDEX activity_spans_range ON activity_spans (started, ended);
CREATE INDEX activity_spans_app ON activity_spans (app_id, ended);

CREATE TABLE activity_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    list TEXT NOT NULL CHECK (list IN ('ignore', 'only')),
    kind TEXT NOT NULL CHECK (kind IN ('app', 'title', 'site')),
    name TEXT NOT NULL,
    value TEXT NOT NULL,
    created INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX activity_rules_unique ON activity_rules (list, kind, value COLLATE NOCASE);
CREATE INDEX activity_rules_list ON activity_rules (list, kind, id);
