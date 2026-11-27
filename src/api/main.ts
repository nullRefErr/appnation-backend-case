import { PrismaClient } from '@prisma/client';
import { config } from '../config';
import { assertDatabaseReachable } from '../shared/health';
import { logger } from '../shared/logger';
import { createApp } from './app';

async function main() {
  const app = await createApp();
  await assertDatabaseReachable(app.get(PrismaClient), logger);
  await app.listen(config.port, '0.0.0.0');
  logger.info({ requestId: null, port: config.port }, 'api listening');
}

main().catch((err) => {
  logger.fatal({ requestId: null, err: (err as Error).message }, 'api failed to start');
  process.exit(1);
});
