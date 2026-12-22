-- Cached logo colour per Space, tied to the avatar URL it was extracted from,
-- so each logo is processed once and again only when its URL changes.
-- `spaces.colour` remains the separate user override.
ALTER TABLE spaces ADD COLUMN logo_colour TEXT;
ALTER TABLE spaces ADD COLUMN logo_avatar_url TEXT;
