import { setTimeout as sleep } from 'node:timers/promises';
import { JobType } from '../src/entities/job.entity';
import { logger } from '../src/shared/logger';
import { runJob } from '../src/worker/job-runner';
import { AiProvider, ProviderError } from '../src/worker/provider';
import { ResultCache } from '../src/worker/result-cache';
import { IdempotencyRepository } from '../src/repositories/idempotency.repository';
import { sweepExpiredIdempotencyKeys } from '../src/worker/idempotency-sweeper';
import { runExclusive } from '../src/shared/exclusive';
import { Semaphore } from '../src/shared/semaphore';
import { expectConsistent, setup } from './helpers';

/** Controllable test provider: counts calls, answers after a short delay. */
class CountingProvider implements AiProvider {
  calls = 0;
  async generate(type: JobType, input: string, signal: AbortSignal) {
    this.calls++;
    await sleep(50, undefined, { signal });
    return `result for ${type}:${input}`;
  }
}

test('(c) 20 jobs with the same input processed concurrently => provider called once, 20 completed, 20 captures', async () => {
  const ctx = await setup();
  try {
    await ctx.grant('user-c', 60);
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      // Different raw spacing/case, same normalized input.
      const out = await ctx.jobService.create('user-c', `k-${i}`, {
        type: 'summary',
        input: i % 2 ? '  Aynı   Metin ' : 'aynı metin',
      });
      ids.push(out.createdJobId!);
    }

    const provider = new CountingProvider();
    // recheckMs 5s: if followers finish fast, it is because the leader's PUBLISH woke them up.
    const cache = new ResultCache(ctx.redis, ctx.subscriber, { recheckMs: 5000 });
    const deps = { jobs: ctx.jobs, credits: ctx.credits, cache, provider, log: logger };
    const started = Date.now();
    const outcomes = await Promise.all(ids.map((id) => runJob(deps, id, 1, 3)));
    expect(Date.now() - started).toBeLessThan(2000);

    expect(provider.calls).toBe(1);
    expect(outcomes).toEqual(Array(20).fill('completed'));
    expect(await ctx.prisma.job.count({ where: { userId: 'user-c', status: 'completed' } })).toBe(20);
    expect(await ctx.prisma.ledgerEntry.count({ where: { userId: 'user-c', type: 'capture' } })).toBe(20);

    // Re-running a finished job (duplicate delivery / second worker) must not settle twice.
    expect(await runJob(deps, ids[0], 1, 3)).toBe('skipped');
    expect(await ctx.prisma.ledgerEntry.count({ where: { userId: 'user-c', type: 'capture' } })).toBe(20);
    expect(await expectConsistent(ctx.prisma, ctx.ledger, 'user-c')).toEqual({ balance: 0, reserved: 0 });
  } finally {
    await ctx.close();
  }
});

test('a job that keeps getting recovered (poison job) is failed after max runs and refunded', async () => {
  const ctx = await setup();
  try {
    await ctx.grant('user-p', 3);
    const { createdJobId } = await ctx.jobService.create('user-p', 'k', { type: 'summary', input: 'poison' });
    // Simulate 6 earlier runs that all died mid-job.
    await ctx.prisma.job.update({ where: { id: createdJobId! }, data: { attempts: 6, status: 'processing' } });

    const provider = new CountingProvider();
    const deps = {
      jobs: ctx.jobs,
      credits: ctx.credits,
      cache: new ResultCache(ctx.redis, ctx.subscriber),
      provider,
      log: logger,
      maxJobRuns: 6,
    };
    expect(await runJob(deps, createdJobId!, 1, 3)).toBe('failed');

    expect(provider.calls).toBe(0);
    const job = await ctx.prisma.job.findUniqueOrThrow({ where: { id: createdJobId! } });
    expect([job.status, job.errorCode]).toEqual(['failed', 'max_attempts_exceeded']);
    expect(await ctx.prisma.ledgerEntry.count({ where: { jobId: createdJobId!, type: 'release' } })).toBe(1);
    expect(await expectConsistent(ctx.prisma, ctx.ledger, 'user-p')).toEqual({ balance: 3, reserved: 0 });
  } finally {
    await ctx.close();
  }
});

test('expired idempotency keys are swept in batches; live keys are kept', async () => {
  const ctx = await setup();
  try {
    await ctx.prisma.$executeRaw`
      INSERT INTO idempotency_keys (user_id, key, request_hash, expires_at)
      SELECT 'user-s', 'old-' || g, 'h', now() - interval '1 hour' FROM generate_series(1, 2500) g
      UNION ALL SELECT 'user-s', 'live', 'h', now() + interval '1 hour'`;

    expect(await sweepExpiredIdempotencyKeys(ctx.prisma, new IdempotencyRepository(), logger)).toBe(2500);
    expect(await ctx.prisma.idempotencyKey.findMany({ select: { key: true } })).toEqual([{ key: 'live' }]);
  } finally {
    await ctx.close();
  }
});

test('20 jobs with the same input that fails permanently => provider called once (negative cache), all refunded', async () => {
  const ctx = await setup();
  try {
    await ctx.grant('user-f', 20);
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      ids.push(
        (await ctx.jobService.create('user-f', `k-${i}`, { type: 'translate', input: 'fail same' })).createdJobId!,
      );
    }
    let calls = 0;
    const provider: AiProvider = {
      async generate(_t, _i, signal) {
        calls++;
        await sleep(50, undefined, { signal });
        throw new ProviderError('permanent', 'provider_rejected');
      },
    };
    const deps = {
      jobs: ctx.jobs,
      credits: ctx.credits,
      cache: new ResultCache(ctx.redis, ctx.subscriber),
      provider,
      log: logger,
    };
    const outcomes = await Promise.all(ids.map((id) => runJob(deps, id, 1, 3)));

    expect(calls).toBe(1);
    expect(outcomes).toEqual(Array(20).fill('failed'));
    expect(await ctx.prisma.ledgerEntry.count({ where: { userId: 'user-f', type: 'release' } })).toBe(20);
    expect(await expectConsistent(ctx.prisma, ctx.ledger, 'user-f')).toEqual({ balance: 20, reserved: 0 });
  } finally {
    await ctx.close();
  }
});

test('provider semaphore: never more than max tasks at once, all tasks finish', async () => {
  const slots = new Semaphore(4);
  let active = 0;
  let peak = 0;
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      slots.run(async () => {
        peak = Math.max(peak, ++active);
        await sleep(10);
        active--;
        return i;
      }),
    ),
  );
  expect(peak).toBe(4);
  expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('cache lock heartbeat: a leader slower than the lock TTL keeps the lock (provider called once)', async () => {
  const ctx = await setup();
  try {
    // Lock TTL 100 ms, provider takes 400 ms: without the heartbeat the lock would expire and
    // followers would call the provider too.
    const cache = new ResultCache(ctx.redis, ctx.subscriber, { lockTtlMs: 100, recheckMs: 50 });
    let calls = 0;
    const compute = async () => {
      calls++;
      await sleep(400);
      return 'value';
    };
    const out = await Promise.all(
      Array.from({ length: 5 }, () => cache.getOrCompute('summary', 'heartbeat input', compute, logger)),
    );
    expect(calls).toBe(1);
    expect(out.map((o) => o.value)).toEqual(Array(5).fill('value'));
  } finally {
    await ctx.close();
  }
});

test('singleton tasks: two workers start the reconciler at once => only one runs it', async () => {
  const ctx = await setup();
  try {
    let runs = 0;
    const task = async () => {
      runs++;
      await sleep(200);
    };
    const ran = await Promise.all([runExclusive(ctx.prisma, 1, task), runExclusive(ctx.prisma, 1, task)]);
    expect(ran.sort()).toEqual([false, true]);
    expect(runs).toBe(1);
    expect(await runExclusive(ctx.prisma, 1, task)).toBe(true); // lock released after the first run
  } finally {
    await ctx.close();
  }
});
