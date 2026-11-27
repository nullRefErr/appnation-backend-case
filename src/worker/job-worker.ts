import { DelayedError, Queue, Worker } from 'bullmq';
import { config } from '../config';
import { JobRepository } from '../repositories/job.repository';
import { logger } from '../shared/logger';
import { QueuePayload } from '../shared/queue';
import { bullConnection } from '../shared/redis';
import { RunnerDeps, runJob } from './job-runner';
import { ProviderError } from './provider';

export interface JobWorkerOptions {
  queueName?: string;
  concurrency?: number;
  /** Crash recovery speed: a dead worker's job lock expires after this long. */
  lockDurationMs?: number;
  stalledIntervalMs?: number;
  infraRetryDelayMs?: number;
}

/**
 * The BullMQ worker that runs jobs. Separate from main.ts so tests can run the real thing.
 *
 * BullMQ fetches at most `concurrency` jobs at a time => memory does not grow with queue length.
 * Provider calls are capped separately by the runner's semaphore (RunnerDeps.providerSlots).
 */
export function createJobWorker(
  deps: RunnerDeps,
  queue: Queue<QueuePayload>,
  jobs: JobRepository,
  opts: JobWorkerOptions = {},
): Worker<QueuePayload> {
  const worker = new Worker<QueuePayload>(
    opts.queueName ?? config.queueName,
    async (bj, token) => {
      try {
        return await runJob(deps, bj.data.jobId, bj.attemptsMade + 1, bj.opts.attempts ?? config.maxAttempts);
      } catch (err) {
        // Provider errors use the queue's attempts + exponential backoff.
        if (err instanceof ProviderError) throw err;
        // Infrastructure error (e.g. DB down): counting it as an attempt would burn the provider
        // budget and, after 3 tries, make the queue drop a job that is still open in the DB.
        // Park it instead (attemptsMade unchanged) and retry until the dependency is back.
        // A job that keeps failing this way while the DB works is stopped by maxJobRuns.
        logger.warn(
          { jobId: bj.data.jobId, err: (err as Error).message },
          'infrastructure error, job parked for retry',
        );
        await bj.moveToDelayed(Date.now() + (opts.infraRetryDelayMs ?? config.infraRetryDelayMs), token);
        throw new DelayedError();
      }
    },
    {
      connection: bullConnection(true),
      concurrency: opts.concurrency ?? config.workerConcurrency,
      // Crash recovery: the job lock expires lockDuration after the worker dies; the stalled check
      // (here or in any other worker) then moves the job back to "wait".
      lockDuration: opts.lockDurationMs ?? config.lockDurationMs,
      stalledInterval: opts.stalledIntervalMs ?? config.stalledIntervalMs,
      maxStalledCount: 2,
    },
  );
  worker.on('error', (err) => logger.warn({ jobId: null, err: err.message }, 'worker redis error'));
  worker.on('failed', async (bj, err) => {
    if (!bj) return;
    const jobId = bj.data.jobId;
    logger.warn({ jobId, attempt: bj.attemptsMade, err: err.message }, 'queue attempt failed');
    try {
      // Retrying => the job is 'delayed'. Final failure => removed (removeOnFail) => 'unknown'.
      // Provider errors never reach here as a final failure (the runner settles them) and infra
      // errors are parked, so a final failure means too many stalls while the job is still open
      // in the DB: hand it back to the reconciler instead of leaving it stuck.
      if ((await queue.getJobState(bj.id!)) === 'unknown') {
        await jobs.clearEnqueued(jobId);
        logger.warn({ jobId }, 'queue dropped job; reconciler will re-enqueue it');
      }
    } catch (e) {
      logger.warn({ jobId, err: (e as Error).message }, 'failed-job handling error');
    }
  });
  return worker;
}
