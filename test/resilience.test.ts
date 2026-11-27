import { ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { logger } from '../src/shared/logger';
import { createQueue, enqueue } from '../src/shared/queue';
import { FakeAiProvider } from '../src/worker/fake-provider';
import { createJobWorker } from '../src/worker/job-worker';
import { reconcile } from '../src/worker/reconciler';
import { JobDispatcher } from '../src/services/job-dispatcher';
import { ResultCache } from '../src/worker/result-cache';
import { TEST_RUN_ID } from './env';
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

/** Resolves with [code, signal] — also if the process already exited before we started waiting. */
const exited = (c: ChildProcess) =>
  c.exitCode !== null || c.signalCode !== null ? Promise.resolve([c.exitCode, c.signalCode]) : once(c, 'exit');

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
  const queueName = `res-${TEST_RUN_ID}`; // unique per test run: runs never share a queue
  // 10 ms backoff base instead of 1 s, 100 ms provider timeout instead of 10 s.
  const queue = createQueue(queueName, 10);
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
    worker = createJobWorker(deps, queue, ctx.jobs, { queueName });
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

  test('infra error on every run (e.g. DB down) => job parked, not dropped, provider budget kept', async () => {
    const infraQueueName = `${queueName}-infra`;
    const infraQueue = createQueue(infraQueueName, 10);
    // Settlement fails every time (DB unavailable): not a provider error.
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
    const infraWorker = createJobWorker(deps, infraQueue, ctx.jobs, {
      queueName: infraQueueName,
      infraRetryDelayMs: 20,
    });
    try {
      await ctx.grant('u-infra', 1);
      const id = await createJob('u-infra', 'infra error test');
      await enqueue(infraQueue, id);
      await ctx.jobs.markEnqueued(id);

      // Parked and retried (more than the 3 provider attempts) until the poison-job cap (6 runs)
      // ends it with a refund — the queue never dropped it.
      const job = await terminal(id);
      expect([job.status, job.errorCode]).toEqual(['failed', 'max_attempts_exceeded']);
      expect(job.attempts).toBe(7);
      expect(await expectConsistent(ctx.prisma, ctx.ledger, 'u-infra')).toEqual({ balance: 1, reserved: 0 });
    } finally {
      await infraWorker.close();
      await infraQueue.close();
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

describe('reconciler (DB and queue back in sync)', () => {
  const queue = createQueue(`recon-${TEST_RUN_ID}`, 10); // no worker: re-added jobs stay 'waiting'
  afterAll(() => queue.close());

  test('re-adds jobs the queue never accepted and jobs the queue lost', async () => {
    await ctx.grant('u-recon', 2);
    const neverEnqueued = await createJob('u-recon', 'never enqueued'); // e.g. Redis down at create
    const lost = await createJob('u-recon', 'lost from redis');
    await ctx.jobs.markEnqueued(lost); // the queue had it once, then lost it (e.g. Redis data loss)
    expect(await queue.getJobState(neverEnqueued)).toBe('unknown');
    expect(await queue.getJobState(lost)).toBe('unknown');

    const deps = {
      prisma: ctx.prisma,
      jobs: ctx.jobs,
      queue,
      dispatcher: new JobDispatcher(queue, ctx.jobs),
      log: logger,
    };
    await reconcile(deps, 0, 0);

    expect(await queue.getJobState(neverEnqueued)).toBe('waiting');
    expect(await queue.getJobState(lost)).toBe('waiting');
    expect((await jobRow(neverEnqueued)).enqueuedAt).not.toBeNull();
  });
});

describe('worker process signals (real `node dist/src/worker/main.js`)', () => {
  const children: ChildProcess[] = [];
  const queues: ReturnType<typeof createQueue>[] = [];
  const newQueue = () => {
    const name = `proc-${TEST_RUN_ID}-${queues.length}`;
    queues.push(createQueue(name, 10));
    return { name, queue: queues[queues.length - 1] };
  };

  const startWorker = (queueName: string) => {
    const child = spawn(process.execPath, ['dist/src/worker/main.js'], {
      env: {
        ...process.env,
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

describe('API process graceful shutdown (real `node dist/src/api/main.js`)', () => {
  test('SIGTERM: readiness 503, in-flight export completes, connections closed, exit 0', async () => {
    await ctx.grant('u-shutdown', 1);
    await ctx.prisma.$executeRaw`
      INSERT INTO jobs (user_id, type, input, status, cost, result, created_at, completed_at)
      SELECT 'u-shutdown', 'summary', 'x', 'completed', 3, 'Özet: x', now() - make_interval(secs => g), now()
      FROM generate_series(1, 3000) g`;

    const api = spawn(process.execPath, ['dist/src/api/main.js'], {
      env: {
        ...process.env,
        PORT: '0',
        LOG_LEVEL: 'info',
        SHUTDOWN_DRAIN_DELAY_MS: '500',
        QUEUE_NAME: `api-${TEST_RUN_ID}`,
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    api.stdout!.on('data', (d) => (out += d));
    const port = await waitFor(async () => Number(/"port":(\d+),"msg":"api listening"/.exec(out)?.[1]) || null);
    const base = `http://127.0.0.1:${port}`;

    // Start an export and read only its first chunk: the request is in flight when SIGTERM arrives.
    const res = await fetch(`${base}/v1/jobs/export.csv`, { headers: { 'x-user-id': 'u-shutdown' } });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let csv = decoder.decode((await reader.read()).value);

    api.kill('SIGTERM');
    await waitFor(async () => out.includes('shutting down'));
    const ready = await fetch(`${base}/health/ready`);
    expect(ready.status).toBe(503); // load balancer stops routing here during the drain delay

    for (let r = await reader.read(); !r.done; r = await reader.read()) csv += decoder.decode(r.value);
    expect(csv.trimEnd().split('\n')).toHaveLength(3001); // header + every row: not cut off

    const [code] = await exited(api);
    expect(code).toBe(0);
    expect(out).toContain('"graceful":true');
  });
});
