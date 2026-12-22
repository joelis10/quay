-- Space logo image bytes and content type, cached alongside the extracted
-- colour and tied to the same avatar URL cache key (`logo_avatar_url`).
ALTER TABLE spaces ADD COLUMN logo_image BLOB;
ALTER TABLE spaces ADD COLUMN logo_image_type TEXT;
-- The avatar URL the image was last checked for. Spaces whose colour was
-- extracted before this migration have none, so their image is fetched once.
ALTER TABLE spaces ADD COLUMN logo_image_avatar_url TEXT;
