import { Prisma } from '@prisma/client';
import { Job, JobType } from '../entities/job.entity';
import { ListJobsQuery } from '../models/list-jobs.model';
import { Db } from '../shared/prisma';

const COLUMNS = Prisma.sql`id::text AS id, user_id AS "userId", type::text AS type, input, status::text AS status,
  cost, attempts, result, error_code AS "errorCode", created_at AS "createdAt",
  updated_at AS "updatedAt", completed_at AS "completedAt", enqueued_at AS "enqueuedAt",
  request_id AS "requestId"`;

export interface Settlement {
  userId: string;
  cost: number;
}

export class JobRepository {
  constructor(private readonly db: Db) {}

  async create(
    tx: Db,
    d: { userId: string; type: JobType; input: string; cost: number; requestId?: string },
  ): Promise<Job> {
    return (await tx.job.create({ data: d })) as Job;
  }

  async findForUser(userId: string, id: string): Promise<Job | null> {
    return (await this.db.job.findFirst({ where: { id, userId } })) as Job | null;
  }

  /**
   * Keyset pagination, newest first. Row-value comparison (created_at, id) < (...) lets Postgres
   * seek directly into jobs_user_created_idx / jobs_user_status_created_idx.
   */
  async listForUser(userId: string, q: ListJobsQuery): Promise<Job[]> {
    const status = q.status ? Prisma.sql`AND status = ${q.status}::job_status` : Prisma.empty;
    const after = q.cursor
      ? Prisma.sql`AND (created_at, id) < (${q.cursor.createdAt}, ${q.cursor.id}::uuid)`
      : Prisma.empty;
    return this.db.$queryRaw<Job[]>`
      SELECT ${COLUMNS} FROM jobs
      WHERE user_id = ${userId} ${status} ${after}
      ORDER BY created_at DESC, id DESC
      LIMIT ${q.limit}`;
  }

  /**
   * Marks a job as being processed and counts the attempt. Returns null if the job is already
   * terminal (duplicate delivery) => the worker skips it.
   */
  async claim(id: string): Promise<Job | null> {
    const rows = await this.db.$queryRaw<Job[]>`
      UPDATE jobs SET status = 'processing', attempts = attempts + 1, updated_at = now()
      WHERE id = ${id}::uuid AND status IN ('queued', 'processing')
      RETURNING ${COLUMNS}`;
    return rows[0] ?? null;
  }

  /**
   * Terminal transitions. Guarded by the current status: if two workers race, the row lock makes
   * the second UPDATE re-check the WHERE clause after the first commits and match 0 rows.
   */
  async markCompleted(tx: Db, id: string, result: string): Promise<Settlement | null> {
    const rows = await tx.$queryRaw<Settlement[]>`
      UPDATE jobs SET status = 'completed', result = ${result}, error_code = NULL,
                      completed_at = now(), updated_at = now()
      WHERE id = ${id}::uuid AND status IN ('queued', 'processing')
      RETURNING user_id AS "userId", cost`;
    return rows[0] ?? null;
  }

  async markFailed(tx: Db, id: string, errorCode: string): Promise<Settlement | null> {
    const rows = await tx.$queryRaw<Settlement[]>`
      UPDATE jobs SET status = 'failed', error_code = ${errorCode}, completed_at = now(), updated_at = now()
      WHERE id = ${id}::uuid AND status IN ('queued', 'processing')
      RETURNING user_id AS "userId", cost`;
    return rows[0] ?? null;
  }

  /** Records that the queue accepted the job, so the reconciler leaves it alone. */
  async markEnqueued(id: string): Promise<void> {
    await this.db.$executeRaw`UPDATE jobs SET enqueued_at = now() WHERE id = ${id}::uuid`;
  }

  /**
   * The queue dropped the job (e.g. retries exhausted by an infra error, or stalled too often)
   * while it is still non-terminal in the DB => make it visible to the reconciler again.
   */
  async clearEnqueued(id: string): Promise<void> {
    await this.db.$executeRaw`
      UPDATE jobs SET enqueued_at = NULL
      WHERE id = ${id}::uuid AND status IN ('queued', 'processing')`;
  }

  /**
   * Non-terminal jobs the queue does not know about: the enqueue after commit failed (Redis down,
   * API crashed in between) or the queue dropped them. Jobs waiting their turn are not returned.
   * Uses jobs_unenqueued_idx.
   */
  async findUnenqueued(createdBefore: Date, limit: number): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM jobs
      WHERE enqueued_at IS NULL AND status IN ('queued', 'processing') AND created_at < ${createdBefore}
      ORDER BY created_at LIMIT ${limit}`;
    return rows.map((r) => r.id);
  }

  /** Open jobs handed to the queue but untouched since `olderThan`. Uses jobs_stale_idx. */
  async findStaleEnqueued(olderThan: Date, limit: number): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM jobs
      WHERE enqueued_at IS NOT NULL AND status IN ('queued', 'processing') AND updated_at < ${olderThan}
      ORDER BY updated_at LIMIT ${limit}`;
    return rows.map((r) => r.id);
  }
}
