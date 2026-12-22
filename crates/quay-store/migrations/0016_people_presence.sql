-- Presence flags for the people fields. True means the last fetch included the
-- field (even as null or an empty list); false means it was absent, so cached
-- values must be preserved on the next upsert.
ALTER TABLE issues ADD COLUMN request_participants_known INTEGER NOT NULL DEFAULT 1;
ALTER TABLE issues ADD COLUMN approvers_known INTEGER NOT NULL DEFAULT 1;
