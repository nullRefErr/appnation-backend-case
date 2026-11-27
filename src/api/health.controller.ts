import { Controller, Get, Res } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { Response } from 'express';
import Redis from 'ioredis';
import { readiness } from '../shared/health';

/** Kubernetes probes. No X-User-Id needed; not request-logged (see app.ts). */
@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly redis: Redis,
  ) {}

  /** Liveness: the process is up and serving HTTP. No dependency checks (a DB outage must not restart pods). */
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Readiness (also GET /health): database reachable and not shutting down; Redis reported. */
  @Get(['', 'ready'])
  async ready(@Res({ passthrough: true }) res: Response) {
    const report = await readiness(this.prisma, this.redis);
    res.status(report.httpStatus);
    return report.body;
  }
}
