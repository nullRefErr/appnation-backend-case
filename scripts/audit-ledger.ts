/**
 * Ledger audit: compares users.balance / users.reserved with the values derived from
 * ledger_entries for every user. Prints a JSON report; exits 1 if any user drifts.
 * This is the "ledger drift" metric from the README — run it on a schedule / in monitoring.
 * Usage: node dist/scripts/audit-ledger.js
 */
import { LedgerRepository } from '../src/repositories/ledger.repository';
import { createPrisma } from '../src/shared/prisma';

async function main() {
  const prisma = createPrisma();
  const t0 = Date.now();
  const usersChecked = await prisma.user.count();
  const drift = await new LedgerRepository(prisma).findDrift();
  console.log(JSON.stringify({ usersChecked, drifting: drift.length, drift, ms: Date.now() - t0 }));
  await prisma.$disconnect();
  process.exit(drift.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
