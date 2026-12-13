-- Findings state: one row per (kind, problem on one resource).
CREATE TABLE IF NOT EXISTS findings (
  kind TEXT NOT NULL,
  arn TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  detail JSONB NOT NULL DEFAULT '{}',
  PRIMARY KEY (kind, arn)
);

CREATE INDEX IF NOT EXISTS findings_open_idx ON findings (kind) WHERE status = 'open';

-- Transactional outbox: finding events are written in the same transaction as
-- the open/resolve state change, then relayed to the queue (at-least-once).
CREATE TABLE IF NOT EXISTS finding_outbox (
  id BIGSERIAL PRIMARY KEY,
  event JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS finding_outbox_unsent_idx ON finding_outbox (id) WHERE sent_at IS NULL;

ALTER TABLE finding_outbox ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
