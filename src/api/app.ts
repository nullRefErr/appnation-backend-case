import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import express, { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import pinoHttp from 'pino-http';
import { logger } from '../shared/logger';
import { AppOptions, buildAppModule } from './app.module';
import { ApiExceptionFilter } from './exception.filter';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export async function createApp(opts: AppOptions = {}) {
  const app = await NestFactory.create<NestExpressApplication>(buildAppModule(opts), {
    logger: false,
    bodyParser: false,
  });
  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        // A client-sent X-Request-Id is kept for correlation, but only if it is short and plain:
        // it ends up in logs and in the jobs table.
        const sent = req.headers['x-request-id'];
        const id = typeof sent === 'string' && SAFE_REQUEST_ID.test(sent) ? sent : randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      customAttributeKeys: { reqId: 'requestId' },
      quietReqLogger: true, // req.log is bound to { requestId } only
      autoLogging: { ignore: (req) => req.url?.startsWith('/health') ?? false }, // probes every few seconds
      serializers: { req: (r) => ({ method: r.method, url: r.url }), res: (r) => ({ statusCode: r.statusCode }) },
    }),
  );
  app.use(express.json({ limit: '256kb' }));
  // Body-parser errors happen before Nest routing; keep the { error } shape for them too.
  app.use((err: { status?: number }, _req: Request, res: Response, next: NextFunction) => {
    if (!err) return next();
    const status = err.status && err.status < 500 ? err.status : 400;
    res.status(status).json({ error: status === 413 ? 'payload_too_large' : 'invalid_json' });
  });
  app.useGlobalFilters(new ApiExceptionFilter());
  app.enableShutdownHooks();
  return app;
}
