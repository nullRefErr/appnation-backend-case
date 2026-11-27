import { LedgerType } from '../entities/ledger-entry.entity';
import { Db } from '../shared/prisma';

export class LedgerRepository {
  constructor(private readonly db: Db) {}

  async insert(tx: Db, e: { userId: string; jobId: string | null; type: LedgerType; amount: number }): Promise<void> {
    await tx.ledgerEntry.create({ data: e });
  }

  /**
   * Both buckets as implied by the ledger. Used by tests / audits:
   *   balance  = grant - reserve + release
   *   reserved = reserve - capture - release
   */
  async derived(userId: string): Promise<{ balance: number; reserved: number }> {
    const rows = await this.db.$queryRaw<{ balance: bigint | null; reserved: bigint | null }[]>`
      SELECT
        SUM(CASE type WHEN 'grant' THEN amount WHEN 'release' THEN amount WHEN 'reserve' THEN -amount ELSE 0 END) AS balance,
        SUM(CASE type WHEN 'reserve' THEN amount WHEN 'capture' THEN -amount WHEN 'release' THEN -amount ELSE 0 END) AS reserved
      FROM ledger_entries WHERE user_id = ${userId}`;
    return { balance: Number(rows[0]?.balance ?? 0), reserved: Number(rows[0]?.reserved ?? 0) };
  }

  async count(where: { userId?: string; jobId?: string; type?: LedgerType }): Promise<number> {
    return this.db.ledgerEntry.count({ where });
  }
}
