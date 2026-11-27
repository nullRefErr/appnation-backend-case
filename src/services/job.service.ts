import { PrismaClient } from '@prisma/client';
import { StoredResponse } from '../entities/idempotency-key.entity';
import { JOB_COST, Job } from '../entities/job.entity';
import { CreateJobRequest } from '../models/create-job.model';
import { CSV_HEADER, toCsvLine } from '../models/job-csv.model';
import { encodeCursor, ListJobsQuery } from '../models/list-jobs.model';
import { IdempotencyRepository } from '../repositories/idempotency.repository';
import { JobExportRepository } from '../repositories/job-export.repository';
import { JobRepository } from '../repositories/job.repository';
import { LedgerRepository } from '../repositories/ledger.repository';
import { UserRepository } from '../repositories/user.repository';
import { hashRequest, runIdempotent } from './idempotency';

export interface CreateJobOutcome {
  response: StoredResponse;
  /** Set only when this call created the job (not on replays) => caller enqueues it. */
  createdJobId?: string;
}

/** Rows per DB batch and per HTTP chunk. Results can be up to ~20k chars, so keep it small. */
const CSV_CHUNK_ROWS = 100;

export class JobService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly jobs: JobRepository,
    private readonly users: UserRepository,
    private readonly ledger: LedgerRepository,
    private readonly idempotency: IdempotencyRepository,
    private readonly exporter: JobExportRepository,
  ) {}

  /**
   * One transaction: claim idempotency key -> reserve credits (balance -> reserved) -> insert job -> reserve entry
   * -> store response. Either all of it commits or none of it does.
   */
  async create(userId: string, key: string, req: CreateJobRequest, requestId?: string): Promise<CreateJobOutcome> {
    return this.prisma.$transaction(
      (tx) =>
        runIdempotent(tx, this.idempotency, userId, key, hashRequest([req.type, req.input]), async () => {
          const cost = JOB_COST[req.type];
          if (!(await this.users.tryReserve(tx, userId, cost))) {
            return { response: { status: 402, body: { error: 'insufficient_credits' } } };
          }
          const job = await this.jobs.create(tx, { userId, type: req.type, input: req.input, cost, requestId });
          await this.ledger.insert(tx, { userId, jobId: job.id, type: 'reserve', amount: cost });
          return {
            response: { status: 202, body: { jobId: job.id, status: 'queued' } },
            createdJobId: job.id,
          };
        }),
      { maxWait: 10_000, timeout: 15_000 },
    );
  }

  get(userId: string, id: string): Promise<Job | null> {
    return this.jobs.findForUser(userId, id);
  }

  async list(userId: string, q: ListJobsQuery): Promise<{ items: Job[]; nextCursor: string | null }> {
    const rows = await this.jobs.listForUser(userId, {
      ...q,
      limit: q.limit + 1,
    });
    const items = rows.slice(0, q.limit);
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: rows.length > q.limit && last ? encodeCursor(last) : null,
    };
  }

  /**
   * CSV export as a pull-based async generator over a server-side cursor. A new batch is read
   * from Postgres only when the HTTP response (via stream backpressure) asks for more data, so
   * memory stays O(chunk), not O(rows). When the client disconnects, this generator is closed,
   * which closes the cursor and ends the query (see JobExportRepository).
   *
   * The first step opens the connection and reads the first batch *before* the header is yielded,
   * so "cannot start" (pool busy, DB down) surfaces before any byte is sent.
   */
  async *exportCsv(userId: string): AsyncGenerator<string> {
    const rows = this.exporter.streamByUser(userId, CSV_CHUNK_ROWS);
    let next = await rows.next();
    try {
      yield CSV_HEADER;
      let lines: string[] = [];
      for (; !next.done; next = await rows.next()) {
        lines.push(toCsvLine(next.value));
        if (lines.length === CSV_CHUNK_ROWS) {
          yield lines.join('\n') + '\n';
          lines = [];
        }
      }
      if (lines.length) yield lines.join('\n') + '\n';
    } finally {
      await rows.return(undefined); // closes the cursor if we stopped early
    }
  }
}
