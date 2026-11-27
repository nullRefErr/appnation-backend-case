import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Request, Response } from 'express';
import { ApiError } from '../models/errors';
import { logger } from '../shared/logger';

const CODES: Record<number, string> = { 400: 'bad_request', 404: 'not_found', 413: 'payload_too_large' };

/** Prisma codes meaning "the database is not reachable right now" (not a bug in the request). */
const DB_UNAVAILABLE = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024']);
const isDatabaseUnavailable = (err: unknown) =>
  err instanceof Prisma.PrismaClientInitializationError ||
  (err instanceof Prisma.PrismaClientKnownRequestError && DB_UNAVAILABLE.has(err.code));

/** Every error response has the shape { error: "<code>" }. */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost) {
    const req = host.switchToHttp().getRequest<Request>();
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) return;
    if (err instanceof ApiError) return void res.status(err.getStatus()).json(err.getResponse());
    if (err instanceof HttpException)
      return void res.status(err.getStatus()).json({ error: CODES[err.getStatus()] ?? 'error' });
    if (isDatabaseUnavailable(err)) {
      // Temporary outage: 503 tells clients and load balancers to retry later.
      (req.log ?? logger).warn({ err: (err as Error).name }, 'database unavailable');
      return void res.status(503).json({ error: 'service_unavailable' });
    }
    (req.log ?? logger).error({ err }, 'unhandled error');
    res.status(500).json({ error: 'internal_error' });
  }
}
