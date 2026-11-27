/**
 * Ledger amounts are always positive; the type says which bucket the credits move between:
 *   grant:   -> balance
 *   reserve: balance -> reserved
 *   capture: reserved -> spent (leaves the user)
 *   release: reserved -> balance (refund)
 */
export type LedgerType = 'grant' | 'reserve' | 'capture' | 'release';
