import { Prisma, PrismaClient } from '@prisma/client';
import { config } from '../config';

export const createPrisma = () => new PrismaClient({ datasourceUrl: config.databaseUrl });

/** Either the root client or an interactive-transaction client; repositories accept both. */
export type Db = PrismaClient | Prisma.TransactionClient;
