import { Module, OnApplicationShutdown } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { Queue } from 'bullmq';
import { IdempotencyRepository } from '../repositories/idempotency.repository';
import { JobExportRepository } from '../repositories/job-export.repository';
import { JobRepository } from '../repositories/job.repository';
import { LedgerRepository } from '../repositories/ledger.repository';
import { UserRepository } from '../repositories/user.repository';
import { CreditService } from '../services/credit.service';
import { JobDispatcher } from '../services/job-dispatcher';
import { JobService } from '../services/job.service';
import { Pool } from 'pg';
import { createPgPool } from '../shared/pg';
import { createPrisma } from '../shared/prisma';
import { createQueue } from '../shared/queue';
import { CreditsController } from './credits.controller';
import { JobsController } from './jobs.controller';

export interface AppOptions {
  databaseUrl?: string;
  redisUrl?: string;
  queueName?: string;
}

/** Plain factories wire repositories -> services; the worker reuses the same classes without Nest. */
export function buildAppModule(opts: AppOptions = {}) {
  @Module({
    controllers: [JobsController, CreditsController],
    providers: [
      { provide: PrismaClient, useFactory: () => createPrisma(opts.databaseUrl) },
      { provide: Queue, useFactory: () => createQueue(opts.queueName, opts.redisUrl) },
      { provide: JobRepository, useFactory: (p: PrismaClient) => new JobRepository(p), inject: [PrismaClient] },
      { provide: UserRepository, useFactory: (p: PrismaClient) => new UserRepository(p), inject: [PrismaClient] },
      { provide: LedgerRepository, useFactory: (p: PrismaClient) => new LedgerRepository(p), inject: [PrismaClient] },
      { provide: IdempotencyRepository, useFactory: () => new IdempotencyRepository() },
      { provide: Pool, useFactory: () => createPgPool(opts.databaseUrl) },
      {
        provide: JobDispatcher,
        useFactory: (q: Queue, j: JobRepository) => new JobDispatcher(q, j),
        inject: [Queue, JobRepository],
      },
      { provide: JobExportRepository, useFactory: (pool: Pool) => new JobExportRepository(pool), inject: [Pool] },
      {
        provide: JobService,
        useFactory: (p, j, u, l, i, e) => new JobService(p, j, u, l, i, e),
        inject: [
          PrismaClient,
          JobRepository,
          UserRepository,
          LedgerRepository,
          IdempotencyRepository,
          JobExportRepository,
        ],
      },
      {
        provide: CreditService,
        useFactory: (p, u, j, l, i) => new CreditService(p, u, j, l, i),
        inject: [PrismaClient, UserRepository, JobRepository, LedgerRepository, IdempotencyRepository],
      },
    ],
  })
  class AppModule implements OnApplicationShutdown {
    constructor(
      private readonly prisma: PrismaClient,
      private readonly queue: Queue,
      private readonly pool: Pool,
    ) {}
    async onApplicationShutdown() {
      await Promise.allSettled([this.prisma.$disconnect(), this.queue.close(), this.pool.end()]);
    }
  }
  return AppModule;
}
