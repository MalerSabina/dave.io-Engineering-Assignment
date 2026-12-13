-- Event inbox: at-least-once delivery dedup. An event id is inserted only after
-- the event was applied successfully.
CREATE TABLE IF NOT EXISTS processed_events (
  event_id TEXT PRIMARY KEY,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Tombstones now live in Neo4j (soft-deleted nodes keep their version).
DROP TABLE IF EXISTS deleted_resources;
