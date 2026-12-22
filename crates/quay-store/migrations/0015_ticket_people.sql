-- Ticket people: Service Management Request participants and Approvers are
-- read from the issue's custom fields on every fetch and list sync, so they
-- live on the issue row next to Organizations. Carry over any participants
-- cached in the earlier per-ticket table and drop it.
-- Applied after 0013_jump_seen and 0014_activity_sites.

ALTER TABLE issues ADD COLUMN request_participants TEXT NOT NULL DEFAULT '[]';
ALTER TABLE issues ADD COLUMN approvers TEXT NOT NULL DEFAULT '[]';

UPDATE issues
SET request_participants = COALESCE(
    (SELECT participants FROM ticket_participants WHERE ticket_participants.issue_id = issues.id),
    '[]'
);

DROP TABLE ticket_participants;
