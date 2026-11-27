import { PrismaClient } from '@prisma/client';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../config';
import { assertDatabaseReachable, lifecycle } from '../shared/health';
import { logger } from '../shared/logger';
import { createApp } from './app';

async function main() {
  const app = await createApp();
  await assertDatabaseReachable(app.get(PrismaClient), logger);
  await app.listen(config.port, '0.0.0.0');
  const server: Server = app.getHttpServer();
  logger.info({ requestId: null, port: (server.address() as AddressInfo).port }, 'api listening');

  /**
   * Graceful shutdown (SIGTERM from docker stop / Kubernetes):
   *  1. readiness turns 503 so the load balancer stops sending new requests (drain delay)
   *  2. stop accepting connections and let in-flight requests finish (e.g. a running CSV export)
   *  3. after SHUTDOWN_TIMEOUT_MS, cut what is still open (an export's cursor is closed on abort)
   *  4. close DB, Redis and queue connections (module shutdown hooks), then exit
   */
  async function shutdown(signal: string) {
    if (lifecycle.shuttingDown) return;
    lifecycle.shuttingDown = true;
    logger.info({ requestId: null, signal }, 'shutting down: readiness off, draining in-flight requests');
    await sleep(config.shutdownDrainDelayMs);
    const closed = app.close();
    const graceful = await Promise.race([closed.then(() => true), sleep(config.shutdownTimeoutMs).then(() => false)]);
    if (!graceful) {
      server.closeAllConnections();
      await Promise.race([closed, sleep(5000)]).catch(() => undefined);
    }
    logger.info({ requestId: null, graceful }, 'api stopped');
    process.exit(0);
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ requestId: null, err: (err as Error).message }, 'api failed to start');
  process.exit(1);
});
