const int = (name: string, def: number) => {
  const v = process.env[name];
  return v === undefined || v === '' ? def : Number.parseInt(v, 10);
};

export const config = {
  port: int('PORT', 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgresql://app:app@localhost:15432/jobs',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:16379',
  queueName: process.env.QUEUE_NAME ?? 'ai-jobs',
  /** Max concurrent provider calls per worker process (semaphore around the provider call). */
  providerConcurrency: int('PROVIDER_CONCURRENCY', 4),
  /**
   * Jobs a worker process handles at once (BullMQ concurrency). Higher than providerConcurrency so
   * cache hits / followers waiting on the cache are not stuck behind slow provider calls.
   * Bounds memory: BullMQ never fetches more than this many jobs.
   */
  workerConcurrency: int('WORKER_CONCURRENCY', 10),
  maxAttempts: int('MAX_ATTEMPTS', 3),
  /**
   * Hard cap on how many times a job may be picked up (jobs.attempts), across crashes and
   * re-enqueues. Guards against a "poison" job that kills the worker every time it runs.
   */
  maxJobRuns: int('MAX_JOB_RUNS', 6),
  backoffBaseMs: int('BACKOFF_BASE_MS', 1000),
  providerTimeoutMs: int('PROVIDER_TIMEOUT_MS', 10_000),
  cacheTtlSeconds: int('CACHE_TTL_SECONDS', 3600),
  /** Negative cache: how long a permanent provider error for an input is remembered. */
  errorCacheTtlSeconds: int('ERROR_CACHE_TTL_SECONDS', 300),
  /** Result-cache single-flight lock TTL (renewed by heartbeat while the leader works). */
  cacheLockTtlMs: int('CACHE_LOCK_TTL_MS', 3000),
  idempotencyTtlHours: int('IDEMPOTENCY_TTL_HOURS', 24),
  /** Grace period before the reconciler enqueues a job whose enqueue was never confirmed. */
  reconcileAfterMs: int('RECONCILE_AFTER_MS', 30_000),
  reconcileIntervalMs: int('RECONCILE_INTERVAL_MS', 15_000),
  idempotencySweepIntervalMs: int('IDEMPOTENCY_SWEEP_INTERVAL_MS', 600_000),
  shutdownTimeoutMs: int('SHUTDOWN_TIMEOUT_MS', 25_000),
  lockDurationMs: int('LOCK_DURATION_MS', 15_000),
  stalledIntervalMs: int('STALLED_INTERVAL_MS', 10_000),
  /** Fake provider delays (tests shorten them). */
  fakeNormalMs: int('FAKE_NORMAL_MS', 500),
  fakeSlowMs: int('FAKE_SLOW_MS', 5000),
  /** Max concurrent CSV exports per API process (each holds one DB connection while streaming). */
  exportMaxConcurrency: int('EXPORT_MAX_CONCURRENCY', 5),
  logLevel: process.env.LOG_LEVEL ?? 'info',
};
