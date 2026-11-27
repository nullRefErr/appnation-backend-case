/**
 * Seeds 500,000 jobs for one user (default "seed-user"), with matching ledger entries so that
 * users.balance stays equal to the ledger-derived balance. Runs entirely in SQL (generate_series).
 * Usage: node dist/scripts/seed.js [userId] [count]
 */
import { createPrisma } from '../src/shared/prisma';

async function main() {
  const userId = process.argv[2] ?? 'seed-user';
  const count = Number(process.argv[3] ?? 500_000);
  const prisma = createPrisma();
  const t0 = Date.now();
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`DELETE FROM ledger_entries WHERE user_id = ${userId}`;
      await tx.$executeRaw`DELETE FROM jobs WHERE user_id = ${userId}`;
      await tx.$executeRaw`DELETE FROM idempotency_keys WHERE user_id = ${userId}`;
      await tx.$executeRaw`INSERT INTO users (id, balance, reserved) VALUES (${userId}, 0, 0) ON CONFLICT (id) DO UPDATE SET balance = 0, reserved = 0`;
      await tx.$executeRaw`INSERT INTO ledger_entries (user_id, type, amount) VALUES (${userId}, 'grant', ${count * 3 + 100})`;
      // ~90% completed, ~10% failed; one job per second going back in time.
      await tx.$executeRaw`
        INSERT INTO jobs (user_id, type, input, status, cost, attempts, result, error_code, created_at, updated_at, completed_at)
        SELECT ${userId},
               t.type, 'seed input ' || g,
               CASE WHEN g % 10 = 0 THEN 'failed' ELSE 'completed' END::job_status,
               CASE WHEN t.type = 'summary' THEN 3 ELSE 1 END, 1,
               CASE WHEN g % 10 = 0 THEN NULL ELSE 'Özet: seed input ' || g END,
               CASE WHEN g % 10 = 0 THEN 'provider_rejected' END,
               ts, ts, ts + interval '1 second'
        FROM generate_series(1, ${count}) g,
             LATERAL (SELECT (CASE WHEN g % 3 = 0 THEN 'translate' ELSE 'summary' END)::job_type AS type,
                             now() - make_interval(secs => g) AS ts) t`;
      await tx.$executeRaw`
        INSERT INTO ledger_entries (user_id, job_id, type, amount, created_at)
        SELECT user_id, id, 'reserve', cost, created_at FROM jobs WHERE user_id = ${userId}`;
      await tx.$executeRaw`
        INSERT INTO ledger_entries (user_id, job_id, type, amount, created_at)
        SELECT user_id, id, CASE WHEN status = 'completed' THEN 'capture' ELSE 'release' END::ledger_type, cost, completed_at
        FROM jobs WHERE user_id = ${userId}`;
      await tx.$executeRaw`
        UPDATE users u SET balance = l.balance, reserved = l.reserved
        FROM (SELECT
                SUM(CASE type WHEN 'grant' THEN amount WHEN 'release' THEN amount WHEN 'reserve' THEN -amount ELSE 0 END) AS balance,
                SUM(CASE type WHEN 'reserve' THEN amount WHEN 'capture' THEN -amount WHEN 'release' THEN -amount ELSE 0 END) AS reserved
              FROM ledger_entries WHERE user_id = ${userId}) l
        WHERE u.id = ${userId}`;
    },
    { timeout: 600_000 },
  );
  await prisma.$executeRawUnsafe('ANALYZE jobs');
  await prisma.$executeRawUnsafe('ANALYZE ledger_entries');
  console.log(JSON.stringify({ userId, count, ms: Date.now() - t0 }));
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
