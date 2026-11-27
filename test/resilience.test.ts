import { ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { logger } from '../src/shared/logger';
import { createQueue, enqueue } from '../src/shared/queue';
import { FakeAiProvider } from '../src/worker/fake-provider';
import { createJobWorker } from '../src/worker/job-worker';
import { ResultCache } from '../src/worker/result-cache';
import { TEST_DB, TEST_REDIS, TEST_RUN_ID } from './env';
import { expectConsistent, setup } from './helpers';

/**
 * Retry / timeout / permanent-error paths through the REAL BullMQ worker, and SIGTERM / SIGKILL
 * against the real worker process. Delays are shortened via options/env so nothing waits long.
 */
type Ctx = Awaited<ReturnType<typeof setup>>;
let ctx: Ctx;
let n = 0;

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 10_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('waitFor timed out');
    await sleep(25);
  }
}

const jobRow = (id: string) => ctx.prisma.job.findUniqueOrThrow({ where: { id } });
const terminal = (id: string, timeoutMs?: number) =>
  waitFor(async () => {
    const j = await jobRow(id);
    return j.status === 'completed' || j.status === 'failed' ? j : null;
  }, timeoutMs);

async function createJob(userId: string, input: string) {
  // Run id in the input: result-cache keys are per input, keep other test runs' cache out.
  const out = await ctx.jobService.create(userId, `key-${++n}`, {
    type: 'translate',
    input: `${input} ${TEST_RUN_ID}`,
  });
  return out.createdJobId!;
}

beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => {
  await ctx.close();
});

describe('worker retry and timeout (in-process BullMQ worker)', () => {
  const queueName = `res-${Date.now()}`;
  // 10 ms backoff base instead of 1 s, 100 ms provider timeout instead of 10 s.
  const queue = createQueue(queueName, TEST_REDIS, 10);
  let worker: ReturnType<typeof createJobWorker>;

  beforeAll(async () => {
    const deps = {
      jobs: ctx.jobs,
      credits: ctx.credits,
      cache: new ResultCache(ctx.redis, ctx.subscriber),
      provider: new FakeAiProvider({ normalMs: 5, slowMs: 50 }),
      log: logger,
      timeoutMs: 100,
    };
    worker = createJobWorker(deps, queue, ctx.jobs, { queueName, redisUrl: TEST_REDIS });
  });
  afterAll(async () => {
    await worker.close();
    await queue.close();
  });

  test('flaky: two transient errors, completed on the 3rd attempt, captured once', async () => {
    await ctx.grant('u-flaky', 1);
    const id = await createJob('u-flaky', 'flaky retry test');
    await enqueue(queue, id);

    const job = await terminal(id);
    expect([job.status, job.attempts]).toEqual(['completed', 3]);
    expect(await ctx.prisma.ledgerEntry.count({ where: { jobId: id, type: 'capture' } })).toBe(1);
    expect(await expectConsistent(ctx.prisma, ctx.ledger, 'u-flaky')).toEqual({ balance: 0, reserved: 0 });
  });

  test('hang: every attempt times out => failed after 3 attempts, credits refunded', async () => {
    await ctx.grant('u-hang', 1);
    const id = await createJob('u-hang', 'hang timeout test');
    await enqueue(queue, id);

    const job = await terminal(id);
    expect([job.status, job.errorCode, job.attempts]).toEqual(['failed', 'provider_timeout', 3]);
    expect(await ctx.prisma.ledgerEntry.count({ where: { jobId: id, type: 'release' } })).toBe(1);
    expect(await expectConsistent(ctx.prisma, ctx.ledger, 'u-hang')).toEqual({ balance: 1, reserved: 0 });
  });

  test('queue gives up on a job (infra error on every attempt) => job handed back to the reconciler', async () => {
    const dropQueueName = `${queueName}-drop`;
    const dropQueue = createQueue(dropQueueName, TEST_REDIS, 10);
    // Settlement fails every time (e.g. DB unavailable): not a provider error, so the queue retries
    // and finally drops the job while it is still open in the DB.
    const brokenCredits = Object.assign(Object.create(ctx.credits), {
      captureOnSuccess: async () => {
        throw new Error('db unavailable');
      },
    });
    const deps = {
      jobs: ctx.jobs,
      credits: brokenCredits,
      cache: new ResultCache(ctx.redis, ctx.subscriber),
      provider: new FakeAiProvider({ normalMs: 5, slowMs: 50 }),
      log: logger,
    };
    const dropWorker = createJobWorker(deps, dropQueue, ctx.jobs, { queueName: dropQueueName, redisUrl: TEST_REDIS });
    try {
      await ctx.grant('u-drop', 1);
      const id = await createJob('u-drop', 'dropped job test');
      await enqueue(dropQueue, id);
      await ctx.jobs.markEnqueued([id]);

      // enqueued_at back to NULL => the reconciler will pick it up again.
      const job = await waitFor(async () => {
        const j = await jobRow(id);
        return j.enqueuedAt === null ? j : null;
      });
      expect(job.status).toBe('processing'); // still open, credits still reserved
      expect(job.attempts).toBe(3);
      expect(await expectConsistent(ctx.prisma, ctx.ledger, 'u-drop')).toEqual({ balance: 0, reserved: 1 });
    } finally {
      await dropWorker.close();
      await dropQueue.close();
    }
  });

  test('permanent error: failed immediately (1 attempt), credits refunded', async () => {
    await ctx.grant('u-fail', 1);
    const id = await createJob('u-fail', 'fail permanent test');
    await enqueue(queue, id);

    const job = await terminal(id);
    expect([job.status, job.errorCode, job.attempts]).toEqual(['failed', 'provider_rejected', 1]);
    expect(await expectConsistent(ctx.prisma, ctx.ledger, 'u-fail')).toEqual({ balance: 1, reserved: 0 });
  });
});

describe('worker process signals (real `node dist/src/worker/main.js`)', () => {
  const children: ChildProcess[] = [];
  const queues: ReturnType<typeof createQueue>[] = [];
  const newQueue = () => {
    const name = `proc-${Date.now()}-${queues.length}`;
    queues.push(createQueue(name, TEST_REDIS, 10));
    return { name, queue: queues[queues.length - 1] };
  };

  const startWorker = (queueName: string) => {
    const child = spawn(process.execPath, ['dist/src/worker/main.js'], {
      env: {
        ...process.env,
        DATABASE_URL: TEST_DB,
        REDIS_URL: TEST_REDIS,
        QUEUE_NAME: queueName,
        LOG_LEVEL: 'silent',
        FAKE_SLOW_MS: '1500', // a "slow" job runs long enough to be interrupted
        LOCK_DURATION_MS: '1500', // fast crash recovery
        STALLED_INTERVAL_MS: '500',
        // A dead worker's result-cache lock expires after this (no more heartbeats).
        CACHE_LOCK_TTL_MS: '500',
        RECONCILE_AFTER_MS: '600000', // keep the reconciler out of these tests
      },
      stdio: 'ignore',
    });
    children.push(child);
    return child;
  };
  const exited = (c: ChildProcess) =>
    c.exitCode !== null || c.signalCode !== null ? Promise.resolve([c.exitCode, c.signalCode]) : once(c, 'exit');

  afterAll(async () => {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
    await Promise.all(queues.map((q) => q.close()));
  });

  test('SIGTERM: stops taking new jobs, finishes the running one, exits 0', async () => {
    await ctx.grant('u-term', 2);
    const { name, queue } = newQueue();
    const running = await createJob('u-term', 'slow sigterm test');
    const worker = startWorker(name);
    await enqueue(queue, running);
    await waitFor(async () => (await jobRow(running)).status === 'processing');

    worker.kill('SIGTERM');
    await sleep(200);
    const late = await createJob('u-term', 'arrives after sigterm');
    await enqueue(queue, late);

    const [code] = await exited(worker);
    expect(code).toBe(0);
    expect((await jobRow(running)).status).toBe('completed'); // finished, not abandoned
    expect((await jobRow(late)).status).toBe('queued'); // not picked up while stopping
    expect(await ctx.prisma.ledgerEntry.count({ where: { jobId: running, type: 'capture' } })).toBe(1);
  });

  test('SIGKILL mid-job: another worker recovers it, captured exactly once', async () => {
    await ctx.grant('u-kill', 1);
    const { name, queue } = newQueue();
    const id = await createJob('u-kill', 'slow sigkill test');
    const first = startWorker(name);
    await enqueue(queue, id);
    await waitFor(async () => (await jobRow(id)).status === 'processing');

    first.kill('SIGKILL'); // docker compose kill
    await exited(first);
    const second = startWorker(name);

    // Recovery = job lock expiry (1.5 s) + cache lock expiry (0.5 s) + the slow call (1.5 s).
    const job = await terminal(id, 10_000);
    expect(job.status).toBe('completed');
    expect(job.attempts).toBe(2); // picked up by both workers
    expect(await ctx.prisma.ledgerEntry.count({ where: { jobId: id, type: 'capture' } })).toBe(1);
    expect(await expectConsistent(ctx.prisma, ctx.ledger, 'u-kill')).toEqual({ balance: 0, reserved: 0 });

    second.kill('SIGTERM');
    await exited(second);
  });
});
