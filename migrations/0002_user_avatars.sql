-- Profile pictures: stored in R2 (avatars/<userId>/<id>), served via signed URLs
ALTER TABLE users ADD COLUMN avatar_key TEXT;
ALTER TABLE users ADD COLUMN avatar_content_type TEXT;
ALTER TABLE users ADD COLUMN avatar_updated_at INTEGER;
