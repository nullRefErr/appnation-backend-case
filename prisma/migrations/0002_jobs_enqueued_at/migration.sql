-- enqueued_at is set once the job has been handed to the queue (BullMQ) successfully.
-- NULL + non-terminal = "the queue does not know about this job" => the reconciler enqueues it.
-- Jobs that are simply waiting their turn in the queue are never touched by the reconciler.
ALTER TABLE "jobs" ADD COLUMN "enqueued_at" TIMESTAMPTZ(3);

-- Existing non-terminal jobs keep NULL: the reconciler re-adds each once (a no-op if BullMQ
-- already has it, since jobId = DB id) and then marks it enqueued.

DROP INDEX "jobs_pending_idx";
-- Tiny partial index: only jobs the queue may not know about.
CREATE INDEX "jobs_unenqueued_idx" ON "jobs" ("created_at")
  WHERE "enqueued_at" IS NULL AND "status" IN ('queued', 'processing');
