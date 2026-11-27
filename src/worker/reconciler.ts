import { PrismaClient } from '@prisma/client';
import { Queue } from 'bullmq';
import { config } from '../config';
import { JobRepository } from '../repositories/job.repository';
import { JobDispatcher } from '../services/job-dispatcher';
import { LOCKS, runExclusive } from '../shared/exclusive';
import { Logger } from '../shared/logger';
import { enqueue, QueuePayload } from '../shared/queue';

export interface ReconcilerDeps {
  prisma: PrismaClient;
  jobs: JobRepository;
  queue: Queue<QueuePayload>;
  dispatcher: JobDispatcher;
  log: Logger;
}

/**
 * Safety net that keeps the DB (source of truth) and the queue in sync. Runs on every worker's
 * timer, but only one worker at a time does the work (advisory lock).
 *  1. Jobs the queue never accepted (enqueued_at IS NULL): enqueue failed during a Redis outage,
 *     the API died between commit and enqueue, or the queue dropped the job after too many stalls.
 *  2. Jobs accepted long ago but still open and untouched: the queue may have lost them
 *     (e.g. Redis restarted without its data). Re-added only if the queue no longer has them.
 * Jobs that are merely waiting in a long queue are not re-added.
 */
export async function reconcile(
  { prisma, jobs, queue, dispatcher, log }: ReconcilerDeps,
  unenqueuedAfterMs = config.reconcileAfterMs,
  lostAfterMs = config.lostJobAfterMs,
): Promise<void> {
  await runExclusive(prisma, LOCKS.reconciler, async () => {
    for (const id of await jobs.findUnenqueued(new Date(Date.now() - unenqueuedAfterMs), 500)) {
      if (await dispatcher.dispatch(id)) log.info({ jobId: id }, 'reconciler enqueued job');
    }
    for (const id of await jobs.findStaleEnqueued(new Date(Date.now() - lostAfterMs), 100)) {
      if ((await queue.getJobState(id)) === 'unknown' && (await enqueue(queue, id))) {
        log.warn({ jobId: id }, 'reconciler re-enqueued a job missing from the queue');
      }
    }
  });
}
