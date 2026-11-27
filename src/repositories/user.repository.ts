import { User } from '../entities/user.entity';
import { Db } from '../shared/prisma';

/**
 * Two buckets per user: `balance` (available) and `reserved` (held by unsettled jobs).
 * Every method is a single UPDATE, so each move between buckets is atomic; the CHECK constraints
 * (balance >= 0, reserved >= 0) are the last line of defence.
 */
export class UserRepository {
  constructor(private readonly db: Db) {}

  /**
   * balance -> reserved, only if the balance covers the amount.
   * The row lock taken by UPDATE serializes concurrent reservations of the same user, and the
   * WHERE clause is re-evaluated after the lock is acquired => no double spend.
   * Returns false if the user is missing or the balance is insufficient.
   */
  async tryReserve(tx: Db, userId: string, amount: number): Promise<boolean> {
    const n = await tx.$executeRaw`
      UPDATE users SET balance = balance - ${amount}, reserved = reserved + ${amount}
      WHERE id = ${userId} AND balance >= ${amount}`;
    return n === 1;
  }

  /** reserved -> spent (job succeeded). */
  async capture(tx: Db, userId: string, amount: number): Promise<void> {
    await tx.$executeRaw`UPDATE users SET reserved = reserved - ${amount} WHERE id = ${userId}`;
  }

  /** reserved -> balance (job failed, refund). */
  async release(tx: Db, userId: string, amount: number): Promise<void> {
    await tx.$executeRaw`
      UPDATE users SET reserved = reserved - ${amount}, balance = balance + ${amount} WHERE id = ${userId}`;
  }

  /** -> balance (grant), creating the user on first grant. */
  async grant(tx: Db, userId: string, amount: number): Promise<number> {
    const rows = await tx.$queryRaw<{ balance: number }[]>`
      INSERT INTO users (id, balance) VALUES (${userId}, ${amount})
      ON CONFLICT (id) DO UPDATE SET balance = users.balance + EXCLUDED.balance
      RETURNING balance`;
    return rows[0].balance;
  }

  async find(userId: string): Promise<User | null> {
    return this.db.user.findUnique({ where: { id: userId } });
  }
}
