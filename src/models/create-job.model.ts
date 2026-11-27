import { JOB_TYPES, JobType, MAX_INPUT_LENGTH } from '../entities/job.entity';
import { ApiError } from './errors';

export interface CreateJobRequest {
  type: JobType;
  input: string;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function parseCreateJobRequest(body: unknown): CreateJobRequest {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') throw new ApiError(400, 'invalid_body');
  if (!JOB_TYPES.includes(b.type as JobType)) throw new ApiError(400, 'invalid_type');
  if (typeof b.input !== 'string' || b.input.length === 0) throw new ApiError(400, 'invalid_input');
  if (b.input.length > MAX_INPUT_LENGTH) throw new ApiError(400, 'input_too_long');
  // Postgres text cannot store NUL; a lone UTF-16 surrogate is not valid text either.
  // Rejecting them here turns a 500 from the database into a 400.
  if (b.input.includes('\u0000') || LONE_SURROGATE.test(b.input)) throw new ApiError(400, 'invalid_input');
  return { type: b.type as JobType, input: b.input };
}
