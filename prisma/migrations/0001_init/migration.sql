-- CreateEnum
CREATE TYPE "job_type" AS ENUM ('summary', 'translate');

-- CreateEnum
CREATE TYPE "job_status" AS ENUM ('queued', 'processing', 'completed', 'failed');

-- CreateEnum
CREATE TYPE "ledger_type" AS ENUM ('grant', 'reserve', 'capture', 'release');

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "balance" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "jobs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" TEXT NOT NULL,
    "type" "job_type" NOT NULL,
    "input" TEXT NOT NULL,
    "status" "job_status" NOT NULL DEFAULT 'queued',
    "cost" INTEGER NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "result" TEXT,
    "error_code" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),

    CONSTRAINT "jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_entries" (
    "id" BIGSERIAL NOT NULL,
    "user_id" TEXT NOT NULL,
    "job_id" UUID,
    "type" "ledger_type" NOT NULL,
    "amount" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_keys" (
    "user_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "response_status" INTEGER,
    "response_body" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("user_id","key")
);

-- AddForeignKey
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Hand-written constraints & indexes (not expressible in schema.prisma)
-- ---------------------------------------------------------------------------

-- Balance can never go negative, even if application code has a bug.
ALTER TABLE "users" ADD CONSTRAINT "users_balance_nonnegative" CHECK ("balance" >= 0);

ALTER TABLE "jobs" ADD CONSTRAINT "jobs_input_length" CHECK (char_length("input") <= 20000);
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_cost_positive" CHECK ("cost" > 0);
-- Terminal states must carry their payload; non-terminal states must not.
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_status_payload" CHECK (
  ("status" = 'completed' AND "result" IS NOT NULL AND "completed_at" IS NOT NULL) OR
  ("status" = 'failed' AND "error_code" IS NOT NULL AND "completed_at" IS NOT NULL) OR
  ("status" IN ('queued', 'processing') AND "completed_at" IS NULL)
);

-- Ledger amounts are always positive; the sign is implied by the type.
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_amount_positive" CHECK ("amount" > 0);
-- Only grants may exist without a job.
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_job_required" CHECK ("type" = 'grant' OR "job_id" IS NOT NULL);
-- One reservation per job.
CREATE UNIQUE INDEX "ledger_one_reserve_per_job" ON "ledger_entries" ("job_id") WHERE "type" = 'reserve';
-- A reservation is settled (captured OR released) at most once.
CREATE UNIQUE INDEX "ledger_one_settlement_per_job" ON "ledger_entries" ("job_id") WHERE "type" IN ('capture', 'release');
CREATE INDEX "ledger_user_idx" ON "ledger_entries" ("user_id");

-- List query: WHERE user_id = ? [AND status = ?] ORDER BY created_at DESC, id DESC (keyset pagination).
CREATE INDEX "jobs_user_created_idx" ON "jobs" ("user_id", "created_at" DESC, "id" DESC);
CREATE INDEX "jobs_user_status_created_idx" ON "jobs" ("user_id", "status", "created_at" DESC, "id" DESC);
-- Reconciler: find non-terminal jobs that may have been lost by the queue. Partial => tiny.
CREATE INDEX "jobs_pending_idx" ON "jobs" ("updated_at") WHERE "status" IN ('queued', 'processing');
