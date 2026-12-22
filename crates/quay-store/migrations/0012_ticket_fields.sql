-- Ticket sidebar fields: Jira components, fix versions, due date and
-- Service Management organizations. Components and fix versions are JSON
-- arrays of { id, name } objects so the interface matches by id, including
-- archived values that are missing from editmeta allowedValues. Request
-- participants are kept per ticket in their own table so a list sync does not
-- clear them.

ALTER TABLE issues ADD COLUMN components TEXT NOT NULL DEFAULT '[]';
ALTER TABLE issues ADD COLUMN fix_versions TEXT NOT NULL DEFAULT '[]';
ALTER TABLE issues ADD COLUMN due_date TEXT;
ALTER TABLE issues ADD COLUMN organizations TEXT NOT NULL DEFAULT '[]';

CREATE TABLE ticket_participants (
    issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
    participants TEXT NOT NULL
) STRICT;
