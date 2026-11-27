import { ExportRow } from '../repositories/job-export.repository';

/** CSV representation of a job for GET /v1/jobs/export.csv. */
export const CSV_HEADER = 'id,type,status,cost,attempts,error_code,result,created_at,completed_at\n';

const csvField = (v: unknown) => {
  if (v === null || v === undefined) return '';
  const s = v instanceof Date ? v.toISOString() : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const toCsvLine = (r: ExportRow) =>
  [r.id, r.type, r.status, r.cost, r.attempts, r.error_code, r.result, r.created_at, r.completed_at]
    .map(csvField)
    .join(',');
