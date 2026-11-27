-- The API request that created the job. The worker adds it to every log line of the job,
-- so one id follows the job from HTTP request to provider call and settlement.
ALTER TABLE "jobs" ADD COLUMN "request_id" TEXT;
