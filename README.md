# AI Jobs Backend

NestJS API, BullMQ worker; Node.js 22, PostgreSQL 17.6, Redis 7.4, Prisma 6.

## Run / test
```bash
docker compose up -d --build                      # api :8080
docker compose exec api node dist/scripts/seed.js # 500k jobs
scripts/verify.sh                                 # case flow, ledger audit
npm ci && npm test                                # fresh test DB per run
```
Optional env files: `.env`, `.env.dev` (`npm start dev`), `.env.test`; defaults in `.env.example`.
Time spent: ~6h. 23 tests. `/internal` is unauthenticated (out of scope).
Probes: `/health/live`, `/health/ready` (API :3000, worker :3001).

## Guarantees
- **At-least-once.** Provider may rerun if a worker dies between call and commit.
- **Idempotency/credits:** one transaction: `INSERT key ON CONFLICT DO NOTHING` (duplicates wait, then replay), `UPDATE users SET balance=balance-cost, reserved=reserved+cost WHERE balance>=cost`, job, reserve entry, stored response. Credit grants are idempotent too.
- **Settlement:** guarded `UPDATE jobs … WHERE status IN (queued,processing)` + ledger entry in one transaction: at most one capture/release.
- **Crash/outage:** the BullMQ lock (15s) expires and the stalled check re-queues the job; DB errors park jobs; a reconciler re-enqueues jobs the queue never accepted or lost. No DB at startup: exit. Jobs run >6 times fail and refund.
- **Redis down:** API returns 202 within 2s (DB is source of truth); jobs enqueued after recovery.
- **Provider:** semaphore caps calls at 4 per process; single-flight cache (heartbeat lock, pub/sub).

## Constraints, indexes
CHECKs: `balance>=0`, `reserved>=0`, `amount>0`, `input<=20000`, status/payload. Partial unique indexes: one `reserve`, one `capture|release` per job. `(user_id,created_at DESC,id DESC)` (+status) for pagination.
```
Index Scan using jobs_user_created_idx (rows=21)         Execution Time: 0.044 ms
status=failed, cursor at row 250k:
Index Scan using jobs_user_status_created_idx (rows=21)  Execution Time: 0.104 ms
```
Export: server-side cursor pulled by backpressure; flat memory at `--limit-rate 50k`.

## Metrics
1. Provider in-flight, error rate, p95 latency.
2. Queue depth, oldest job.
3. Ledger drift (`npm run audit`).

---
**Global limit / cancellation / cost (20 calls, 5–15 pods, streaming):**
- Global semaphore in Redis: a sorted set of leases with TTL plus heartbeat, acquired atomically with Lua. Expired leases from dead pods are reclaimed. Local concurrency is capped by the semaphore, not by pod count.
- Cancellation: one AbortController per job, wired to the client cancel endpoint, the timeout and SIGTERM. Aborting closes the upstream stream so token billing stops, and the lease is released in `finally`.
- Cost: reserve the worst case (input tokens + `max_tokens`), count streamed tokens, then capture the actual amount and release the rest. Hard stop at the reserved amount. Per-user rate limits and a daily budget.
- Backpressure: when the semaphore is full, jobs stay queued (no busy retries), and autoscaling follows queue age rather than CPU.

**AI usage:** Claude Code drafted the code and the README. Every behavior was checked against the case's verification flow (crash, SIGTERM, Redis outage, export memory) and by 23 automated tests against real Postgres and Redis.
