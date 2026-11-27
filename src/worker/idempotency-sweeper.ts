import { IdempotencyRepository } from '../repositories/idempotency.repository';
import { Logger } from '../shared/logger';
import { Db } from '../shared/prisma';

const BATCH = 1000;
const MAX_BATCHES_PER_RUN = 20;

/**
 * Removes expired idempotency keys in small batches (short transactions, no long locks).
 * Bounded per run; whatever is left is picked up next run. Correctness does not depend on it:
 * an expired key is also deleted lazily when the same key is reused.
 */
export async function sweepExpiredIdempotencyKeys(db: Db, repo: IdempotencyRepository, log: Logger): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
    const n = await repo.deleteExpiredBatch(db, BATCH);
    total += n;
    if (n < BATCH) break;
  }
  if (total) log.info({ jobId: null, deleted: total }, 'expired idempotency keys deleted');
  return total;
}
