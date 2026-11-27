/**
 * Ledger audit: compares users.balance / users.reserved with the values derived from
 * ledger_entries for every user. Prints a JSON report; exits 1 if any user drifts.
 * This is the "ledger drift" metric from the README — run it on a schedule / in monitoring.
 * Usage: node dist/scripts/audit-ledger.js
 */
import { createPrisma } from '../src/shared/prisma';

interface Drift {
  userId: string;
  balance: number;
  ledgerBalance: number;
  reserved: number;
  ledgerReserved: number;
}

async function main() {
  const prisma = createPrisma();
  const t0 = Date.now();
  const [{ users }] = await prisma.$queryRaw<{ users: bigint }[]>`SELECT count(*) AS users FROM users`;
  const drift = await prisma.$queryRaw<Drift[]>`
    SELECT u.id AS "userId", u.balance, COALESCE(l.balance, 0)::int AS "ledgerBalance",
           u.reserved, COALESCE(l.reserved, 0)::int AS "ledgerReserved"
    FROM users u
    LEFT JOIN (
      SELECT user_id,
             SUM(CASE type WHEN 'grant' THEN amount WHEN 'release' THEN amount WHEN 'reserve' THEN -amount ELSE 0 END) AS balance,
             SUM(CASE type WHEN 'reserve' THEN amount WHEN 'capture' THEN -amount WHEN 'release' THEN -amount ELSE 0 END) AS reserved
      FROM ledger_entries GROUP BY user_id
    ) l ON l.user_id = u.id
    WHERE u.balance <> COALESCE(l.balance, 0) OR u.reserved <> COALESCE(l.reserved, 0)
    LIMIT 100`;
  console.log(JSON.stringify({ usersChecked: Number(users), drifting: drift.length, drift, ms: Date.now() - t0 }));
  await prisma.$disconnect();
  process.exit(drift.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
