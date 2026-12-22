-- Cached external items (GitHub activity and calendar events), one row per
-- item, keyed by the local day it starts on, plus the Google Tasks cache.
CREATE TABLE integration_items (
    source TEXT NOT NULL CHECK (source IN ('github', 'calendar')),
    day TEXT NOT NULL,
    id TEXT NOT NULL,
    item TEXT NOT NULL,
    PRIMARY KEY (source, id)
) STRICT;

CREATE INDEX integration_items_source_day ON integration_items (source, day);

CREATE TABLE google_task_lists (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    position INTEGER NOT NULL
) STRICT;

CREATE TABLE google_tasks (
    list_id TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    notes TEXT,
    due INTEGER,
    completed INTEGER NOT NULL CHECK (completed IN (0, 1)),
    updated INTEGER NOT NULL,
    web_view_link TEXT,
    position INTEGER NOT NULL,
    PRIMARY KEY (list_id, id)
) STRICT;

CREATE INDEX google_tasks_list_position ON google_tasks (list_id, position);
