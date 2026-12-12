-- Event inbox: at-least-once delivery dedup. claim() inserts; conflict = duplicate.
CREATE TABLE IF NOT EXISTS processed_events (
  event_id TEXT PRIMARY KEY,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Tombstones: delete markers so a late out-of-order write cannot resurrect a
-- removed resource. record() keeps the greatest version (high-water mark).
CREATE TABLE IF NOT EXISTS deleted_resources (
  arn TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
