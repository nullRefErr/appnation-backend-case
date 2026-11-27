import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../config';
import { IdempotencyRepository } from '../repositories/idempotency.repository';
import { JobRepository } from '../repositories/job.repository';
import { LedgerRepository } from '../repositories/ledger.repository';
import { UserRepository } from '../repositories/user.repository';
import { CreditService } from '../services/credit.service';
import { JobDispatcher } from '../services/job-dispatcher';
import { LOCKS, runExclusive } from '../shared/exclusive';
import { assertDatabaseReachable, lifecycle, readiness } from '../shared/health';
import { logger } from '../shared/logger';
import { createPrisma } from '../shared/prisma';
import { createQueue } from '../shared/queue';
import { createCacheRedis } from '../shared/redis';
import { Semaphore } from '../shared/semaphore';
import { FakeAiProvider } from './fake-provider';
import { startHealthServer } from './health-server';
import { sweepExpiredIdempotencyKeys } from './idempotency-sweeper';
import { createJobWorker } from './job-worker';
import { reconcile } from './reconciler';
import { ResultCache } from './result-cache';

async function main() {
  const prisma = createPrisma();
  // Fail fast: without the database no job can be claimed or settled.
  await assertDatabaseReachable(prisma, logger);

  const jobs = new JobRepository(prisma);
  const idempotency = new IdempotencyRepository();
  const credits = new CreditService(
    prisma,
    new UserRepository(prisma),
    jobs,
    new LedgerRepository(prisma),
    idempotency,
  );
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
  const dispatcher = new JobDispatcher(queue, jobs);
  const health = startHealthServer(config.workerHealthPort, () => readiness(prisma, cacheRedis), logger);

  const reconcileOnce = () =>
    reconcile({ prisma, jobs, queue, dispatcher, log: logger }).catch((err) =>
      logger.warn({ jobId: null, err: (err as Error).message }, 'reconcile failed'),
    );
  const reconcileTimer = setInterval(reconcileOnce, config.reconcileIntervalMs);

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

  async function shutdown(signal: string) {
    if (lifecycle.shuttingDown) return;
    lifecycle.shuttingDown = true; // readiness -> 503
    logger.info({ jobId: null, signal }, 'shutting down: no new jobs, finishing active ones');
    clearInterval(reconcileTimer);
    clearInterval(sweepTimer);
    // close() stops fetching and waits for active jobs. Anything not done by the deadline is
    // recovered by the stalled-job check after its lock expires.
    const done = await Promise.race([
      worker.close().then(() => true),
      sleep(config.shutdownTimeoutMs).then(() => false),
    ]);
    logger.info({ jobId: null, graceful: done }, 'worker stopped');
    await Promise.allSettled([queue.close(), prisma.$disconnect()]);
    cacheRedis.disconnect();
    cacheSubscriber.disconnect();
    health.close();
    process.exit(0);
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ jobId: null, err: (err as Error).message }, 'worker failed to start');
  process.exit(1);
});
