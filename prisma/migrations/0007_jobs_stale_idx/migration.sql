-- Reconciler: open jobs that were handed to the queue but have not been touched for a long time
-- (the queue may have lost them, e.g. Redis data loss). Partial => only open, enqueued jobs.
CREATE INDEX "jobs_stale_idx" ON "jobs" ("updated_at")
  WHERE "enqueued_at" IS NOT NULL AND "status" IN ('queued', 'processing');
