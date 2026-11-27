import { expectConsistent, postJob, setup, startApi } from './helpers';

describe('job creation under concurrency (real Postgres + Redis)', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  let api: Awaited<ReturnType<typeof startApi>>;

  beforeAll(async () => {
    ctx = await setup();
    api = await startApi();
  });
  afterAll(async () => {
    await api.app.close();
    await ctx.close();
  });

  test('(a) 10 concurrent requests, same Idempotency-Key + body => one job, one reserve, correct balance', async () => {
    await ctx.grant('user-a', 10);
    const body = { type: 'summary', input: 'merhaba' };

    const res = await Promise.all(Array.from({ length: 10 }, () => postJob(api.url, 'user-a', 'same-key', body)));
    const bodies = await Promise.all(res.map((r) => r.json()));

    expect(res.map((r) => r.status)).toEqual(Array(10).fill(202));
    expect(new Set(bodies.map((b) => b.jobId)).size).toBe(1);
    expect(await ctx.prisma.job.count({ where: { userId: 'user-a' } })).toBe(1);
    expect(await ctx.prisma.ledgerEntry.count({ where: { userId: 'user-a', type: 'reserve' } })).toBe(1);
    const job = await ctx.prisma.job.findFirstOrThrow({ where: { userId: 'user-a' } });
    // The queue accepted it => the reconciler will not touch it.
    expect(job.enqueuedAt).not.toBeNull();
    // The job remembers which of the 10 requests created it (for worker log correlation).
    expect(res.map((r) => r.headers.get('x-request-id'))).toContain(job.requestId);
    // No worker runs in this test, so the 3 credits stay reserved.
    expect(await expectConsistent(ctx.prisma, ctx.ledger, 'user-a')).toEqual({ balance: 7, reserved: 3 });

    // Same key, different body => 422, nothing changes.
    const reused = await postJob(api.url, 'user-a', 'same-key', { type: 'summary', input: 'other' });
    expect(reused.status).toBe(422);
    expect(await reused.json()).toEqual({ error: 'idempotency_key_reused' });
  });

  test('(b) balance 5, 5 concurrent requests costing 3 => at most 1 success, balance never negative', async () => {
    await ctx.grant('user-b', 5);

    const res = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        postJob(api.url, 'user-b', `key-${i}`, { type: 'summary', input: `doc ${i}` }),
      ),
    );
    const statuses = res.map((r) => r.status).sort();

    expect(statuses).toEqual([202, 402, 402, 402, 402]);
    const rejected = await Promise.all(res.filter((r) => r.status === 402).map((r) => r.json()));
    expect(rejected.every((b) => b.error === 'insufficient_credits')).toBe(true);
    expect(await ctx.prisma.job.count({ where: { userId: 'user-b' } })).toBe(1);
    expect(await ctx.prisma.ledgerEntry.count({ where: { userId: 'user-b', type: 'reserve' } })).toBe(1);
    expect(await expectConsistent(ctx.prisma, ctx.ledger, 'user-b')).toEqual({ balance: 2, reserved: 3 });
  });

  test('credit grant is idempotent: 5 concurrent retries with one key => granted once', async () => {
    const grant = (amount: number) =>
      fetch(`${api.url}/internal/users/user-g/credits`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'payment-123' },
        body: JSON.stringify({ amount }),
      });

    const res = await Promise.all(Array.from({ length: 5 }, () => grant(50)));
    const bodies = await Promise.all(res.map((r) => r.json()));

    expect(res.map((r) => r.status)).toEqual(Array(5).fill(201));
    expect(bodies).toEqual(Array(5).fill({ userId: 'user-g', balance: 50 }));
    expect(await ctx.prisma.ledgerEntry.count({ where: { userId: 'user-g', type: 'grant' } })).toBe(1);
    expect(await expectConsistent(ctx.prisma, ctx.ledger, 'user-g')).toEqual({ balance: 50, reserved: 0 });
    expect((await grant(70)).status).toBe(422); // same key, different amount
    // Without a key the grant is refused (a retry could not be detected).
    const noKey = await fetch(`${api.url}/internal/users/user-g/credits`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 5 }),
    });
    expect(noKey.status).toBe(400);
  });

  test('input the database cannot store (NUL, lone surrogate) => 400, no job', async () => {
    await ctx.grant('user-n', 10);
    for (const [key, raw] of [
      ['nul', '{"type":"translate","input":"a\\u0000b"}'],
      ['surrogate', '{"type":"translate","input":"a\\ud800b"}'],
    ]) {
      const res = await fetch(`${api.url}/v1/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-user-id': 'user-n', 'idempotency-key': key },
        body: raw,
      });
      expect([res.status, await res.json()]).toEqual([400, { error: 'invalid_input' }]);
    }
    expect(await ctx.prisma.job.count({ where: { userId: 'user-n' } })).toBe(0);
  });
});
