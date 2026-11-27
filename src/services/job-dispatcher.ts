import { Queue } from 'bullmq';
import { JobRepository } from '../repositories/job.repository';
import { Logger, logger } from '../shared/logger';
import { enqueue, QueuePayload } from '../shared/queue';

/**
 * Hands committed jobs to the queue and records the handoff (jobs.enqueued_at).
 * Used after job creation (API) and by the reconciler (worker).
 */
export class JobDispatcher {
  constructor(
    private readonly queue: Queue<QueuePayload>,
    private readonly jobs: JobRepository,
  ) {}

  /**
   * Never throws. If the queue is unreachable, enqueued_at stays NULL and the reconciler retries.
   * If only the bookkeeping fails, the reconciler re-adds the job later, which is a no-op because
   * the queue deduplicates by jobId.
   */
  async dispatch(jobId: string, log: Logger = logger): Promise<boolean> {
    if (!(await enqueue(this.queue, jobId, log))) return false;
    await this.jobs
      .markEnqueued(jobId)
      .catch((err) => log.warn({ jobId, err: (err as Error).message }, 'markEnqueued failed'));
    return true;
  }
}
