import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../config';
import { IdempotencyRepository } from '../repositories/idempotency.repository';
import { JobRepository } from '../repositories/job.repository';
import { LedgerRepository } from '../repositories/ledger.repository';
import { UserRepository } from '../repositories/user.repository';
import { CreditService } from '../services/credit.service';
import { logger } from '../shared/logger';
import { LOCKS, runExclusive } from '../shared/exclusive';
import { createPrisma } from '../shared/prisma';
import { Semaphore } from '../shared/semaphore';
import { createQueue, enqueue } from '../shared/queue';
import { createCacheRedis } from '../shared/redis';
import { FakeAiProvider } from './fake-provider';
import { sweepExpiredIdempotencyKeys } from './idempotency-sweeper';
import { createJobWorker } from './job-worker';
import { ResultCache } from './result-cache';

const prisma = createPrisma();
const jobs = new JobRepository(prisma);
const idempotency = new IdempotencyRepository();
const credits = new CreditService(prisma, new UserRepository(prisma), jobs, new LedgerRepository(prisma), idempotency);
const cacheRedis = createCacheRedis();
const cacheSubscriber = createCacheRedis(); // pub/sub needs its own connection
const queue = createQueue();
const deps = {
  jobs,
  credits,
  cache: new ResultCache(cacheRedis, cacheSubscriber),
  provider: new FakeAiProvider(),
  providerSlots: new Semaphore(config.providerConcurrency), // at most N provider calls per process
  log: logger,
};

const worker = createJobWorker(deps, queue, jobs);

/**
 * Safety net for jobs the queue does not know about (enqueue failed during a Redis outage, the API
 * died between commit and enqueue, or the queue dropped the job). Only enqueued_at IS NULL rows are
 * scanned, so jobs that are merely waiting in a long queue are never re-added.
 */
async function reconcile() {
  try {
    // Every worker runs the timer, but only one at a time does the scan (advisory lock).
    await runExclusive(prisma, LOCKS.reconciler, async () => {
      const ids = await jobs.findUnenqueued(new Date(Date.now() - config.reconcileAfterMs), 500);
      const added: string[] = [];
      for (const id of ids) {
        if (await enqueue(queue, id)) {
          added.push(id);
          logger.info({ jobId: id }, 'reconciler enqueued job');
        }
      }
      await jobs.markEnqueued(added);
    });
  } catch (err) {
    logger.warn({ jobId: null, err: (err as Error).message }, 'reconcile failed');
  }
}
const reconcileTimer = setInterval(reconcile, config.reconcileIntervalMs);

const sweep = () =>
  runExclusive(prisma, LOCKS.idempotencySweep, () => sweepExpiredIdempotencyKeys(prisma, idempotency, logger)).catch(
    (err) => logger.warn({ jobId: null, err: (err as Error).message }, 'idempotency sweep failed'),
  );
void sweep();
const sweepTimer = setInterval(sweep, config.idempotencySweepIntervalMs);
logger.info(
  { jobId: null, concurrency: config.workerConcurrency, providerConcurrency: config.providerConcurrency },
  'worker started',
);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ jobId: null, signal }, 'shutting down: no new jobs, finishing active ones');
  clearInterval(reconcileTimer);
  clearInterval(sweepTimer);
  // close() stops fetching and waits for active jobs. Anything not done by the deadline is
  // recovered by the stalled-job check after its lock expires.
  const done = await Promise.race([worker.close().then(() => true), sleep(config.shutdownTimeoutMs).then(() => false)]);
  logger.info({ jobId: null, graceful: done }, 'worker stopped');
  await Promise.allSettled([queue.close(), prisma.$disconnect()]);
  cacheRedis.disconnect();
  cacheSubscriber.disconnect();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
