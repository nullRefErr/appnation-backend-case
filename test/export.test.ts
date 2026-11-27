import { setup } from './helpers';

describe('CSV export over a server-side cursor', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;

  beforeAll(async () => {
    ctx = await setup();
    await ctx.grant('user-e', 1);
    await ctx.prisma.$executeRaw`
      INSERT INTO jobs (user_id, type, input, status, cost, result, created_at, completed_at)
      SELECT 'user-e', 'summary', 'x', 'completed', 3, 'Özet, "tırnak"', now() - make_interval(secs => g), now()
      FROM generate_series(1, 2000) g`;
  });
  afterAll(async () => {
    await ctx.close();
  });

  test('streams every row, newest first, with CSV escaping', async () => {
    let csv = '';
    for await (const chunk of ctx.jobService.exportCsv('user-e')) csv += chunk;
    const lines = csv.trimEnd().split('\n');

    expect(lines).toHaveLength(2001); // header + rows
    expect(lines[1]).toContain('"Özet, ""tırnak"""');
    const ts = lines.slice(1).map((l) => l.split(',').at(-2)!);
    expect([...ts].sort().reverse()).toEqual(ts);
  });

  test('stopping early (client disconnect) closes the cursor and frees the connection', async () => {
    const gen = ctx.jobService.exportCsv('user-e');
    await gen.next(); // header
    await gen.next(); // first 500 rows => cursor is open, connection checked out
    expect(ctx.pool.totalCount - ctx.pool.idleCount).toBe(1);

    await gen.return(undefined); // what pipeline() does when the HTTP client goes away

    expect(ctx.pool.totalCount - ctx.pool.idleCount).toBe(0);
    // The connection is reusable => the cursor/portal was really closed.
    const r = await ctx.pool.query('SELECT 1 AS ok');
    expect(r.rows[0].ok).toBe(1);
    const open = await ctx.prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_stat_activity
      WHERE datname = current_database() -- only this test run's database
        AND query LIKE '%FROM jobs%WHERE user_id = $1%' AND state <> 'idle' AND pid <> pg_backend_pid()`;
    expect(Number(open[0].n)).toBe(0);
  });
});
