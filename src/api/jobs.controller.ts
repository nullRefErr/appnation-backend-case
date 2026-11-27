import { Body, Controller, Get, Headers, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Request, Response } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseCreateJobRequest } from '../models/create-job.model';
import { ApiError } from '../models/errors';
import { toJobResponse } from '../models/job-response.model';
import { isUuid, parseListJobsQuery } from '../models/list-jobs.model';
import { enqueue, QueuePayload } from '../shared/queue';
import { JobService } from '../services/job.service';
import { UserId } from './user-id.decorator';
import { QUEUE } from './tokens';

@Controller('v1/jobs')
export class JobsController {
  constructor(
    private readonly jobs: JobService,
    @Inject(QUEUE) private readonly queue: Queue<QueuePayload>,
  ) {}

  @Post()
  async create(
    @UserId() userId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!key?.trim() || key.length > 255) throw new ApiError(400, 'missing_idempotency_key');
    const parsed = parseCreateJobRequest(body);
    const out = await this.jobs.create(userId, key.trim(), parsed, String(req.id));
    if (out.createdJobId) {
      req.log.info({ jobId: out.createdJobId, type: parsed.type }, 'job created, credits reserved');
      // After commit. If Redis is down, enqueued_at stays NULL and the reconciler enqueues it later.
      if (await enqueue(this.queue, out.createdJobId, req.log)) await this.jobs.markEnqueued(out.createdJobId, req.log);
    } else {
      req.log.info({ status: out.response.status }, 'job create replied without creating');
    }
    res.status(out.response.status);
    return out.response.body;
  }

  // Declared before ':id' so it is not captured by the param route.
  @Get('export.csv')
  async export(@UserId() userId: string, @Req() req: Request, @Res() res: Response) {
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', 'attachment; filename="jobs.csv"');
    const started = Date.now();
    try {
      // highWaterMark 1: buffer at most one batch ahead of the socket => backpressure-driven fetching.
      await pipeline(Readable.from(this.jobs.exportCsv(userId), { highWaterMark: 1 }), res);
      req.log.info({ ms: Date.now() - started }, 'export finished');
    } catch (err) {
      const msg = (err as Error).message;
      if (!res.headersSent) {
        // Failed before the first byte (e.g. all export connections busy, DB down).
        req.log.warn({ err: msg }, 'export could not start');
        res.status(503).json({ error: 'export_unavailable' });
        return;
      }
      // Client disconnect => pipeline destroys the source => generator closed => cursor closed.
      req.log.warn({ ms: Date.now() - started, err: msg }, 'export aborted');
    }
  }

  @Get(':id')
  async get(@UserId() userId: string, @Param('id') id: string) {
    const job = isUuid(id) ? await this.jobs.get(userId, id) : null;
    if (!job) throw new ApiError(404, 'not_found'); // also for other users' jobs: don't leak existence
    return toJobResponse(job);
  }

  @Get()
  async list(@UserId() userId: string, @Query() query: Record<string, string | undefined>) {
    const { items, nextCursor } = await this.jobs.list(userId, parseListJobsQuery(query));
    return { items: items.map(toJobResponse), nextCursor };
  }
}
