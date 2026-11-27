import { hashRequest } from '../services/idempotency';
import { JOB_TYPES, JobType, MAX_INPUT_LENGTH } from '../entities/job.entity';
import { ApiError } from './errors';

export interface CreateJobRequest {
  type: JobType;
  input: string;
}

export interface CreateJobResponse {
  jobId: string;
  status: 'queued';
}

export function parseCreateJobRequest(body: unknown): CreateJobRequest {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') throw new ApiError(400, 'invalid_body');
  if (!JOB_TYPES.includes(b.type as JobType)) throw new ApiError(400, 'invalid_type');
  if (typeof b.input !== 'string' || b.input.length === 0) throw new ApiError(400, 'invalid_input');
  if (b.input.length > MAX_INPUT_LENGTH) throw new ApiError(400, 'input_too_long');
  return { type: b.type as JobType, input: b.input };
}

/** Fingerprint of the request body used to detect Idempotency-Key reuse with a different body. */
export const requestHash = (r: CreateJobRequest) => hashRequest([r.type, r.input]);
