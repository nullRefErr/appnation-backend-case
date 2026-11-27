import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import { Request, Response } from 'express';
import { ApiError } from '../models/errors';
import { logger } from '../shared/logger';

const CODES: Record<number, string> = { 400: 'bad_request', 404: 'not_found', 413: 'payload_too_large' };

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
    (req.log ?? logger).error({ err }, 'unhandled error');
    res.status(500).json({ error: 'internal_error' });
  }
}
