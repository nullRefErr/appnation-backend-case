import { PrismaClient } from '@prisma/client';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/api/app';
import { IdempotencyRepository } from '../src/repositories/idempotency.repository';
import { JobExportRepository } from '../src/repositories/job-export.repository';
import { JobRepository } from '../src/repositories/job.repository';
import { LedgerRepository } from '../src/repositories/ledger.repository';
import { UserRepository } from '../src/repositories/user.repository';
import { CreditService } from '../src/services/credit.service';
import { JobService } from '../src/services/job.service';
import { createPgPool } from '../src/shared/pg';
import { createPrisma } from '../src/shared/prisma';
import { TEST_DB, TEST_REDIS, TEST_RUN_ID } from './env';

export async function setup() {
  const prisma = createPrisma(TEST_DB);
  await prisma.$executeRawUnsafe('TRUNCATE ledger_entries, jobs, idempotency_keys, users');
  // Per-run key prefix instead of FLUSHDB: never touches another run's keys.
  const redis = new Redis(TEST_REDIS, { keyPrefix: `${TEST_RUN_ID}:${Date.now()}:` });
  const subscriber = new Redis(TEST_REDIS);
  const jobs = new JobRepository(prisma);
  const users = new UserRepository(prisma);
  const ledger = new LedgerRepository(prisma);
  const pool = createPgPool(TEST_DB, 2);
  const idempotency = new IdempotencyRepository();
  const credits = new CreditService(prisma, users, jobs, ledger, idempotency);
  return {
    pool,
    prisma,
    redis,
    subscriber,
    /** Closes every connection this context opened. */
    async close() {
      await prisma.$disconnect();
      await pool.end();
      redis.disconnect();
      subscriber.disconnect();
    },
    jobs,
    users,
    ledger,
    credits,
    /** Grants credits with a fresh idempotency key (a new, distinct grant every call). */
    grant: (userId: string, amount: number) => credits.grant(userId, amount, randomUUID()),
    jobService: new JobService(prisma, jobs, users, ledger, idempotency, new JobExportRepository(pool)),
  };
}

export async function startApi() {
  const app = await createApp({ databaseUrl: TEST_DB, redisUrl: TEST_REDIS, queueName: `test-${Date.now()}` });
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  return { app, url: url.replace('[::1]', '127.0.0.1') };
}

export function postJob(url: string, userId: string, key: string, body: unknown) {
  return fetch(`${url}/v1/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user-id': userId, 'idempotency-key': key },
    body: JSON.stringify(body),
  });
}

/** users.balance / users.reserved must equal the values derived from the ledger and never be negative. */
export async function expectConsistent(prisma: PrismaClient, ledger: LedgerRepository, userId: string) {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  expect(u.balance).toBeGreaterThanOrEqual(0);
  expect(u.reserved).toBeGreaterThanOrEqual(0);
  expect(await ledger.derived(userId)).toEqual({ balance: u.balance, reserved: u.reserved });
  return { balance: u.balance, reserved: u.reserved };
}
