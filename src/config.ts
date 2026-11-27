import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Application configuration — the only place that reads environment variables.
 *
 * Environment selection (first match wins):
 *   1. APP_ENV=dev|test|prod
 *   2. a bare `dev` / `test` / `prod` argument, e.g. `npm start dev`, `npm run start:worker dev`
 *   3. prod
 *
 * Env file per environment, read from the working directory (the project root for npm scripts,
 * /app in the container):  prod -> .env   dev -> .env.dev   test -> .env.test
 * The file is optional: in containers the variables come from the orchestrator (docker compose).
 * Variables that are already set in the real environment always win over the file.
 *
 * Every setting has a fallback default, so the app also starts with no env file at all.
 * The connection defaults point at the ports `docker compose up` publishes on localhost.
 * Values that are set but invalid (e.g. PORT=abc) still fail at startup.
 */
const APP_ENVS = ['dev', 'test', 'prod'] as const;
type AppEnv = (typeof APP_ENVS)[number];

const ENV_FILES: Record<AppEnv, string> = { prod: '.env', dev: '.env.dev', test: '.env.test' };

function detectEnv(): AppEnv {
  const fromVar = process.env.APP_ENV;
  if (fromVar) {
    if (!APP_ENVS.includes(fromVar as AppEnv)) throw new Error(`APP_ENV must be one of ${APP_ENVS.join(', ')}`);
    return fromVar as AppEnv;
  }
  return (process.argv.slice(2).find((a) => APP_ENVS.includes(a as AppEnv)) as AppEnv | undefined) ?? 'prod';
}

const appEnv = detectEnv();
const envFile = resolve(process.cwd(), ENV_FILES[appEnv]);
if (existsSync(envFile)) process.loadEnvFile(envFile); // never overrides variables that are already set

const str = (name: string, def: string): string => process.env[name] || def;

const int = (name: string, def: number, min = 0): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const v = Number(raw);
  if (!Number.isInteger(v) || v < min) throw new Error(`${name} must be an integer >= ${min}, got "${raw}"`);
  return v;
};

export const config = {
  appEnv,
  serviceName: str('SERVICE_NAME', 'app'),
  logLevel: str('LOG_LEVEL', 'info'),
  port: int('PORT', 3000),
  /** Worker's probe server (/health/live, /health/ready). 0 = any free port (tests). */
  workerHealthPort: int('WORKER_HEALTH_PORT', 3001),

  databaseUrl: str('DATABASE_URL', 'postgresql://app:app@localhost:15432/jobs'),
  redisUrl: str('REDIS_URL', 'redis://localhost:16379'),
  queueName: str('QUEUE_NAME', 'ai-jobs'),

  /** Max concurrent provider calls per worker process (semaphore around the provider call). */
  providerConcurrency: int('PROVIDER_CONCURRENCY', 4, 1),
  /**
   * Jobs a worker process handles at once (BullMQ concurrency). Higher than providerConcurrency so
   * cache hits / followers waiting on the cache are not stuck behind slow provider calls.
   * Bounds memory: BullMQ never fetches more than this many jobs.
   */
  workerConcurrency: int('WORKER_CONCURRENCY', 10, 1),
  maxAttempts: int('MAX_ATTEMPTS', 3, 1),
  /**
   * Hard cap on how many times a job may be picked up (jobs.attempts), across crashes and
   * re-enqueues. Guards against a "poison" job that kills the worker every time it runs.
   */
  maxJobRuns: int('MAX_JOB_RUNS', 6, 1),
  backoffBaseMs: int('BACKOFF_BASE_MS', 1000),
  /**
   * Infrastructure errors (DB/Redis unavailable) do not use up provider attempts and never make
   * the queue drop a job: the job is parked this long and retried until the dependency is back.
   */
  infraRetryDelayMs: int('INFRA_RETRY_DELAY_MS', 5000),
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
  /** An enqueued, still-open job untouched this long is checked against the queue (lost job). */
  lostJobAfterMs: int('LOST_JOB_AFTER_MS', 600_000),
  idempotencySweepIntervalMs: int('IDEMPOTENCY_SWEEP_INTERVAL_MS', 600_000),
  shutdownTimeoutMs: int('SHUTDOWN_TIMEOUT_MS', 25_000),
  /**
   * API: after SIGTERM, keep serving with readiness = 503 for this long before closing the
   * listener, so the load balancer / Kubernetes endpoints stop sending traffic first (~5s in k8s).
   */
  shutdownDrainDelayMs: int('SHUTDOWN_DRAIN_DELAY_MS', 0),
  lockDurationMs: int('LOCK_DURATION_MS', 15_000),
  stalledIntervalMs: int('STALLED_INTERVAL_MS', 10_000),
  /** Fake provider delays (tests shorten them). */
  fakeNormalMs: int('FAKE_NORMAL_MS', 500),
  fakeSlowMs: int('FAKE_SLOW_MS', 5000),
  /** Max concurrent CSV exports per API process (each holds one DB connection while streaming). */
  exportMaxConcurrency: int('EXPORT_MAX_CONCURRENCY', 5, 1),
};
