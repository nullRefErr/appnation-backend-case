-- ledger_entries.job_id is a foreign key to jobs. Without a full index on it, every DELETE/UPDATE
-- of a job makes Postgres scan the whole ledger to enforce the FK (the partial unique indexes on
-- job_id cannot be used for that). Also serves "all entries of a job" lookups.
CREATE INDEX "ledger_job_idx" ON "ledger_entries" ("job_id");
