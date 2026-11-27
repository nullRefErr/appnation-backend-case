export type LedgerType = 'grant' | 'reserve' | 'capture' | 'release';

/**
 * amount is always positive; the type says which bucket it moves between:
 *   grant:   -> balance
 *   reserve: balance -> reserved
 *   capture: reserved -> spent (leaves the user)
 *   release: reserved -> balance (refund)
 */
export interface LedgerEntry {
  id: bigint;
  userId: string;
  jobId: string | null;
  type: LedgerType;
  amount: number;
  createdAt: Date;
}
