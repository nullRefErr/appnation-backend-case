import { Prisma } from '@prisma/client';
import { LedgerType } from '../entities/ledger-entry.entity';
import { Db } from '../shared/prisma';

/**
 * Both credit buckets as implied by ledger_entries (see LedgerType):
 *   balance  = grant - reserve + release
 *   reserved = reserve - capture - release
 * The single definition used by the drift check, the audit script and the seed.
 */
export const LEDGER_TOTALS = Prisma.sql`
  COALESCE(SUM(CASE type WHEN 'grant' THEN amount WHEN 'release' THEN amount WHEN 'reserve' THEN -amount ELSE 0 END), 0)::int AS balance,
  COALESCE(SUM(CASE type WHEN 'reserve' THEN amount WHEN 'capture' THEN -amount WHEN 'release' THEN -amount ELSE 0 END), 0)::int AS reserved`;

export interface LedgerDrift {
  userId: string;
  balance: number;
  ledgerBalance: number;
  reserved: number;
  ledgerReserved: number;
}

export class LedgerRepository {
  constructor(private readonly db: Db) {}

  async insert(tx: Db, e: { userId: string; jobId: string | null; type: LedgerType; amount: number }): Promise<void> {
    await tx.ledgerEntry.create({ data: e });
  }

  /** Users whose balance/reserved columns disagree with their ledger (should always be empty). */
  async findDrift(userId?: string, limit = 100): Promise<LedgerDrift[]> {
    const onlyUser = userId ? Prisma.sql`WHERE user_id = ${userId}` : Prisma.empty;
    return this.db.$queryRaw<LedgerDrift[]>`
      SELECT u.id AS "userId", u.balance, COALESCE(l.balance, 0) AS "ledgerBalance",
             u.reserved, COALESCE(l.reserved, 0) AS "ledgerReserved"
      FROM users u
      LEFT JOIN (SELECT user_id, ${LEDGER_TOTALS} FROM ledger_entries ${onlyUser} GROUP BY user_id) l
        ON l.user_id = u.id
      WHERE (u.balance <> COALESCE(l.balance, 0) OR u.reserved <> COALESCE(l.reserved, 0))
        ${userId ? Prisma.sql`AND u.id = ${userId}` : Prisma.empty}
      LIMIT ${limit}`;
  }
}
