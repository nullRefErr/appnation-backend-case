import pino from 'pino';
import { config } from '../config';

/**
 * Structured JSON logger. Request-scoped lines carry `requestId`, job-scoped lines carry `jobId`.
 * User input and result text are never logged (redact is a safety net for accidental object logging).
 */
export const logger = pino({
  level: config.logLevel,
  base: { service: process.env.SERVICE_NAME ?? 'app' },
  redact: { paths: ['input', 'result', '*.input', '*.result', 'req.body', 'res.body'], censor: '[redacted]' },
});

export type Logger = pino.Logger;
