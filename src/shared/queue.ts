import { Queue } from 'bullmq';
import { config } from '../config';
import { logger } from './logger';
import { bullConnection } from './redis';

export interface QueuePayload {
  jobId: string;
}

export function createQueue(name = config.queueName, backoffBaseMs = config.backoffBaseMs): Queue<QueuePayload> {
  const q = new Queue<QueuePayload>(name, {
    connection: bullConnection(false),
    defaultJobOptions: {
      attempts: config.maxAttempts,
      backoff: { type: 'exponential', delay: backoffBaseMs },
      // Remove finished BullMQ entries so the reconciler can re-add the same jobId if ever needed.
      removeOnComplete: true,
      removeOnFail: true,
    },
  });
  q.on('error', (err) => logger.warn({ jobId: null, err: err.message }, 'queue redis error'));
  return q;
}

/**
 * If Redis was unreachable when the process started, BullMQ waits for it instead of failing,
 * so an unbounded queue.add() would hang the HTTP request after the job was already committed.
 */
const ENQUEUE_TIMEOUT_MS = 2000;

/**
 * Enqueue using the DB job id as BullMQ jobId => adding the same job twice is a no-op.
 * Never throws and never waits longer than ENQUEUE_TIMEOUT_MS: the DB row is the source of truth
 * and the reconciler retries failed (or late) enqueues.
 */
export async function enqueue(queue: Queue<QueuePayload>, jobId: string, log = logger): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`enqueue timed out after ${ENQUEUE_TIMEOUT_MS}ms`)), ENQUEUE_TIMEOUT_MS);
  });
  try {
    await Promise.race([queue.add('run', { jobId }, { jobId }), timeout]);
    return true;
  } catch (err) {
    log.warn({ jobId, err: (err as Error).message }, 'enqueue failed; reconciler will retry');
    return false;
  } finally {
    clearTimeout(timer);
  }
}
