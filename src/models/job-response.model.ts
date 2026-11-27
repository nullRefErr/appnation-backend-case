import { Job } from '../entities/job.entity';

export interface JobResponse {
  jobId: string;
  type: string;
  status: string;
  result: string | null;
  errorCode: string | null;
  createdAt: string;
  completedAt: string | null;
}

export const toJobResponse = (j: Job): JobResponse => ({
  jobId: j.id,
  type: j.type,
  status: j.status,
  result: j.result,
  errorCode: j.errorCode,
  createdAt: j.createdAt.toISOString(),
  completedAt: j.completedAt?.toISOString() ?? null,
});
