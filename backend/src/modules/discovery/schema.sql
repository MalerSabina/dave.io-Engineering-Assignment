-- Scan orchestration state (discovery module owns these tables).
-- Global types store '' in region (Postgres PK columns cannot be NULL).

CREATE TABLE IF NOT EXISTS scan_jobs (
  id SERIAL PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ,
  complete BOOLEAN
);

CREATE TABLE IF NOT EXISTS scan_partitions (
  job_id INTEGER NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('ok', 'denied', 'failed')),
  resource_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  PRIMARY KEY (job_id, type, region)
);

CREATE INDEX IF NOT EXISTS scan_partitions_job_idx ON scan_partitions (job_id);
