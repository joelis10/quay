-- Website activity and ticket spans: page URL, site domain and the ticket
-- key and summary recorded when Quay is frontmost on a ticket. Local only.
ALTER TABLE activity_spans ADD COLUMN url TEXT;
ALTER TABLE activity_spans ADD COLUMN site TEXT;
ALTER TABLE activity_spans ADD COLUMN ticket_key TEXT;
ALTER TABLE activity_spans ADD COLUMN ticket_summary TEXT;
