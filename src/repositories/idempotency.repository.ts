import { Prisma } from '@prisma/client';
import { IdempotencyRecord, StoredResponse } from '../entities/idempotency-key.entity';
import { Db } from '../shared/prisma';

export class IdempotencyRepository {
  /** Drops this key if it has expired, so it can be claimed again. */
  async deleteIfExpired(tx: Db, userId: string, key: string): Promise<void> {
    await tx.$executeRaw`DELETE FROM idempotency_keys WHERE user_id = ${userId} AND key = ${key} AND expires_at <= now()`;
  }

  /**
   * Claims the key. If another transaction holds an uncommitted row with the same key, Postgres
   * blocks this INSERT until that transaction finishes, then DO NOTHING applies => simultaneous
   * requests are serialized on the primary key and only one of them proceeds.
   */
  async tryClaim(tx: Db, userId: string, key: string, requestHash: string, expiresAt: Date): Promise<boolean> {
    const n = await tx.$executeRaw`
      INSERT INTO idempotency_keys (user_id, key, request_hash, expires_at)
      VALUES (${userId}, ${key}, ${requestHash}, ${expiresAt})
      ON CONFLICT (user_id, key) DO NOTHING`;
    return n === 1;
  }

  async find(tx: Db, userId: string, key: string): Promise<IdempotencyRecord | null> {
    const r = await tx.idempotencyKey.findUnique({ where: { userId_key: { userId, key } } });
    if (!r) return null;
    return {
      userId: r.userId,
      key: r.key,
      requestHash: r.requestHash,
      expiresAt: r.expiresAt,
      response: r.responseStatus === null ? null : { status: r.responseStatus, body: r.responseBody },
    };
  }

  /**
   * Deletes up to `limit` expired keys. SKIP LOCKED: rows an in-flight request is touching are left
   * for the next run instead of blocking it. Returns the number deleted.
   */
  async deleteExpiredBatch(db: Db, limit: number): Promise<number> {
    return db.$executeRaw`
      DELETE FROM idempotency_keys
      WHERE (user_id, key) IN (
        SELECT user_id, key FROM idempotency_keys
        WHERE expires_at <= now()
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)`;
  }

  async saveResponse(tx: Db, userId: string, key: string, res: StoredResponse): Promise<void> {
    await tx.idempotencyKey.update({
      where: { userId_key: { userId, key } },
      data: { responseStatus: res.status, responseBody: res.body as Prisma.InputJsonValue },
    });
  }
}
