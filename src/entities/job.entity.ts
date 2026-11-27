export const JOB_TYPES = ['summary', 'translate'] as const;
export type JobType = (typeof JOB_TYPES)[number];

export const JOB_STATUSES = ['queued', 'processing', 'completed', 'failed'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const JOB_COST: Record<JobType, number> = { summary: 3, translate: 1 };

export const MAX_INPUT_LENGTH = 20_000;

export interface Job {
  id: string;
  userId: string;
  type: JobType;
  input: string;
  status: JobStatus;
  cost: number;
  attempts: number;
  result: string | null;
  errorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
  /** Set when the queue accepted the job; NULL while non-terminal => reconciler enqueues it. */
  enqueuedAt: Date | null;
  /** requestId of the API request that created the job (log correlation API -> worker). */
  requestId: string | null;
}

/** Cache key normalization: trim + lowercase + collapse whitespace runs into one space. */
export const normalizeInput = (input: string) => input.trim().toLowerCase().replace(/\s+/g, ' ');
