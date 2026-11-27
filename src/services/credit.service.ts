import { PrismaClient } from '@prisma/client';
import { StoredResponse } from '../entities/idempotency-key.entity';
import { IdempotencyRepository } from '../repositories/idempotency.repository';
import { JobRepository } from '../repositories/job.repository';
import { LedgerRepository } from '../repositories/ledger.repository';
import { UserRepository } from '../repositories/user.repository';
import { hashRequest, runIdempotent } from './idempotency';

/**
 * All credit movements go through here (or JobService.create for reserve), each in a single
 * transaction together with its ledger entry, so users.balance / users.reserved always equal
 * the values derived from ledger_entries.
 */
export class CreditService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly users: UserRepository,
    private readonly jobs: JobRepository,
    private readonly ledger: LedgerRepository,
    private readonly idempotency = new IdempotencyRepository(),
  ) {}

  /**
   * Adds credits. With an idempotency key (the HTTP endpoint always passes one), a retried request
   * returns the first response instead of granting twice. Keys live in their own namespace
   * ("grant:") so they never clash with job-creation keys of the same user.
   */
  async grant(userId: string, amount: number, idempotencyKey?: string): Promise<StoredResponse> {
    return this.prisma.$transaction(async (tx) => {
      const work = async () => {
        const balance = await this.users.grant(tx, userId, amount);
        await this.ledger.insert(tx, { userId, jobId: null, type: 'grant', amount });
        return { response: { status: 201, body: { userId, balance } } };
      };
      if (!idempotencyKey) return (await work()).response;
      const out = await runIdempotent(
        tx,
        this.idempotency,
        userId,
        `grant:${idempotencyKey}`,
        hashRequest(['grant', amount]),
        work,
      );
      return out.response;
    });
  }

  /** Job succeeded: finalize the reservation. Returns false if the job was already settled. */
  async captureOnSuccess(jobId: string, result: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const s = await this.jobs.markCompleted(tx, jobId, result);
      if (!s) return false;
      await this.ledger.insert(tx, { userId: s.userId, jobId, type: 'capture', amount: s.cost });
      await this.users.capture(tx, s.userId, s.cost);
      return true;
    });
  }

  /** Job failed permanently: refund the reservation. Returns false if the job was already settled. */
  async releaseOnFailure(jobId: string, errorCode: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const s = await this.jobs.markFailed(tx, jobId, errorCode);
      if (!s) return false;
      await this.ledger.insert(tx, { userId: s.userId, jobId, type: 'release', amount: s.cost });
      await this.users.release(tx, s.userId, s.cost);
      return true;
    });
  }
}
