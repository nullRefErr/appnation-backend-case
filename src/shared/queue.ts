import { Queue } from 'bullmq';
import { config } from '../config';
import { logger } from './logger';
import { bullConnection } from './redis';

export interface QueuePayload {
  jobId: string;
}

export function createQueue(
  name = config.queueName,
  url = config.redisUrl,
  backoffBaseMs = config.backoffBaseMs,
): Queue<QueuePayload> {
  const q = new Queue<QueuePayload>(name, {
    connection: bullConnection(url, false),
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
 * Enqueue using the DB job id as BullMQ jobId => adding the same job twice is a no-op.
 * Never throws: the DB row is the source of truth and the reconciler retries failed enqueues.
 */
export async function enqueue(queue: Queue<QueuePayload>, jobId: string, log = logger): Promise<boolean> {
  try {
    await queue.add('run', { jobId }, { jobId });
    return true;
  } catch (err) {
    log.warn({ jobId, err: (err as Error).message }, 'enqueue failed; reconciler will retry');
    return false;
  }
}
