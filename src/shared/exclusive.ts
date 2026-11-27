import { PrismaClient } from '@prisma/client';

/** Advisory lock ids for cluster-wide singleton tasks. */
export const LOCKS = { reconciler: 7_001, idempotencySweep: 7_002 } as const;

/**
 * Runs `fn` only if no other process is running the same task right now (Postgres advisory lock,
 * non-blocking). The lock is transaction-scoped, so it is released automatically when the
 * transaction ends — also if this process crashes. Returns false if another process holds it.
 */
export async function runExclusive(prisma: PrismaClient, lockId: number, fn: () => Promise<unknown>): Promise<boolean> {
  return prisma.$transaction(
    async (tx) => {
      const [{ locked }] = await tx.$queryRaw<
        { locked: boolean }[]
      >`SELECT pg_try_advisory_xact_lock(${lockId}::bigint) AS locked`;
      if (!locked) return false;
      await fn();
      return true;
    },
    { maxWait: 5_000, timeout: 120_000 },
  );
}
