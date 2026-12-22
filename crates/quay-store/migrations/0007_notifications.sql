-- Notification history for the bell popover and muted count, plus a small
-- record of writes made in the app so sync doesn't notify for them.
CREATE TABLE notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event TEXT NOT NULL,
    ticket_key TEXT NOT NULL,
    ticket_summary TEXT NOT NULL,
    space_key TEXT NOT NULL,
    actor_account_id TEXT,
    actor_name TEXT NOT NULL,
    actor_avatar_url TEXT,
    text TEXT NOT NULL,
    body TEXT,
    created INTEGER NOT NULL,
    read INTEGER NOT NULL DEFAULT 0 CHECK (read IN (0, 1)),
    delivered INTEGER NOT NULL CHECK (delivered IN (0, 1)),
    sound INTEGER NOT NULL DEFAULT 0 CHECK (sound IN (0, 1)),
    muted_reason TEXT
) STRICT;

CREATE INDEX notifications_created ON notifications (created DESC);
CREATE INDEX notifications_unread ON notifications (read) WHERE delivered = 1 AND read = 0;
CREATE INDEX notifications_muted ON notifications (created) WHERE delivered = 0 AND muted_reason IS NOT NULL;

CREATE TABLE own_writes (
    ticket_key TEXT PRIMARY KEY,
    at INTEGER NOT NULL
) STRICT;
