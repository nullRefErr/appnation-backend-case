import { PrismaClient } from '@prisma/client';
import type Redis from 'ioredis';
import { once } from 'node:events';
import { Logger } from './logger';

/** Process-wide lifecycle flag: set when shutdown starts so readiness turns 503. */
export const lifecycle = { shuttingDown: false };

const within = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms).unref())]);

export const pingDatabase = (prisma: PrismaClient, timeoutMs = 2000): Promise<boolean> =>
  within(prisma.$queryRaw`SELECT 1`, timeoutMs).then(
    () => true,
    () => false,
  );

/** The probe client fails fast (no offline queue), so give a (re)connecting client a moment first. */
export const pingRedis = (redis: Redis, timeoutMs = 1000): Promise<boolean> =>
  within(
    (redis.status === 'ready' ? Promise.resolve() : once(redis, 'ready')).then(() => redis.ping()),
    timeoutMs,
  ).then(
    () => true,
    () => false,
  );

export interface HealthReport {
  httpStatus: 200 | 503;
  body: { status: 'ok' | 'degraded' | 'unavailable'; checks: { database: 'up' | 'down'; redis: 'up' | 'down' } };
}

/**
 * Readiness: the process can do its work. The database is the source of truth, so it is required.
 * Redis down is reported as "degraded" but still ready: jobs are still accepted and the
 * reconciler enqueues them once Redis is back. During shutdown the process is never ready.
 */
export async function readiness(prisma: PrismaClient, redis: Redis): Promise<HealthReport> {
  const [db, cache] = await Promise.all([pingDatabase(prisma), pingRedis(redis)]);
  const ready = db && !lifecycle.shuttingDown;
  return {
    httpStatus: ready ? 200 : 503,
    body: {
      status: !ready ? 'unavailable' : cache ? 'ok' : 'degraded',
      checks: { database: db ? 'up' : 'down', redis: cache ? 'up' : 'down' },
    },
  };
}

/**
 * Startup gate: without the database nothing works, so fail fast with a clear message instead
 * of starting and failing on the first query. The orchestrator (compose / Kubernetes) restarts us.
 */
export async function assertDatabaseReachable(prisma: PrismaClient, log: Logger, timeoutMs = 10_000): Promise<void> {
  if (await pingDatabase(prisma, timeoutMs)) return;
  log.fatal({ requestId: null, jobId: null }, 'database unreachable at startup, exiting');
  throw new Error('database unreachable');
}
