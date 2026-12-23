-- Only the collector that wrote the observation can identify its source run.
ALTER TABLE snapshot ADD COLUMN run_id TEXT REFERENCES run(id) ON DELETE SET NULL;
CREATE INDEX snapshot_run ON snapshot(run_id) WHERE run_id IS NOT NULL;
