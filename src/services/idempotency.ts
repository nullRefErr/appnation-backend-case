import { createHash } from 'node:crypto';
import { config } from '../config';
import { StoredResponse } from '../entities/idempotency-key.entity';
import { IdempotencyRepository } from '../repositories/idempotency.repository';
import { Db } from '../shared/prisma';

export const hashRequest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/**
 * Runs `work` at most once per (userId, key), inside the caller's transaction `tx`:
 *  - first request: claims the key, runs `work`, stores its response — all in the same tx
 *  - same key + same request: returns the stored response, `work` is not run
 *  - same key + different request: 422 idempotency_key_reused
 * Concurrent requests with the same key block on the key's primary key until the first
 * transaction commits, then take the "stored response" path.
 */
export async function runIdempotent<T extends { response: StoredResponse }>(
  tx: Db,
  repo: IdempotencyRepository,
  userId: string,
  key: string,
  requestHash: string,
  work: () => Promise<T>,
): Promise<T | { response: StoredResponse }> {
  const expiresAt = new Date(Date.now() + config.idempotencyTtlHours * 3600_000);
  await repo.deleteIfExpired(tx, userId, key);
  if (!(await repo.tryClaim(tx, userId, key, requestHash, expiresAt))) {
    const prev = await repo.find(tx, userId, key);
    // The row existed at claim time but is gone now: it had just expired and the sweeper
    // deleted it in between. The key is free again, so claim it.
    if (!prev) return runIdempotent(tx, repo, userId, key, requestHash, work);
    if (!prev.response) throw new Error('idempotency record without response'); // unreachable: written in same tx
    if (prev.requestHash !== requestHash)
      return { response: { status: 422, body: { error: 'idempotency_key_reused' } } };
    return { response: prev.response };
  }
  const out = await work();
  await repo.saveResponse(tx, userId, key, out.response);
  return out;
}
