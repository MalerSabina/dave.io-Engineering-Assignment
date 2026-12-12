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
