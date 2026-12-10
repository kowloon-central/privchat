-- Display nickname (separate from login username)
ALTER TABLE users ADD COLUMN nickname TEXT;

-- Daily chat-log housekeeping runs (cron)
CREATE TABLE housekeeping_log (
  id TEXT PRIMARY KEY NOT NULL,
  ran_at INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  dry_run INTEGER NOT NULL DEFAULT 0,
  budget_bytes INTEGER NOT NULL,
  bytes_before INTEGER NOT NULL,
  bytes_after INTEGER NOT NULL,
  messages_deleted INTEGER NOT NULL DEFAULT 0,
  media_deleted INTEGER NOT NULL DEFAULT 0,
  orphan_objects_deleted INTEGER NOT NULL DEFAULT 0,
  media_bytes_freed INTEGER NOT NULL DEFAULT 0,
  oldest_remaining_at INTEGER,
  details TEXT
);

CREATE INDEX idx_housekeeping_ran_at ON housekeeping_log(ran_at DESC);
