import { JOB_STATUSES, JobStatus } from '../entities/job.entity';
import { ApiError } from './errors';

export interface ListCursor {
  createdAt: Date;
  id: string;
}

export interface ListJobsQuery {
  status?: JobStatus;
  limit: number;
  cursor?: ListCursor;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string) => UUID.test(s);

export const encodeCursor = (c: ListCursor) =>
  Buffer.from(`${c.createdAt.toISOString()}|${c.id}`).toString('base64url');

function decodeCursor(raw: string): ListCursor {
  const [ts, id] = Buffer.from(raw, 'base64url').toString().split('|');
  const createdAt = new Date(ts);
  if (!id || !isUuid(id) || Number.isNaN(createdAt.getTime())) throw new ApiError(400, 'invalid_cursor');
  return { createdAt, id };
}

export function parseListJobsQuery(q: Record<string, string | undefined>): ListJobsQuery {
  let status: JobStatus | undefined;
  if (q.status) {
    if (!JOB_STATUSES.includes(q.status as JobStatus)) throw new ApiError(400, 'invalid_status');
    status = q.status as JobStatus;
  }
  const limit = q.limit === undefined ? 20 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new ApiError(400, 'invalid_limit');
  return { status, limit: Math.min(limit, 100), cursor: q.cursor ? decodeCursor(q.cursor) : undefined };
}
