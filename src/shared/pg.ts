import { Pool } from 'pg';
import { config } from '../config';
import { logger } from './logger';

/**
 * Plain `pg` pool, used only where Prisma cannot help: streaming with a server-side cursor.
 * Small on purpose: each running export holds one connection, so this also caps concurrent exports.
 */
export function createPgPool(max = config.exportMaxConcurrency): Pool {
  const u = new URL(config.databaseUrl);
  u.searchParams.delete('connection_limit'); // Prisma-only parameter
  const pool = new Pool({ connectionString: u.toString(), max, connectionTimeoutMillis: 5000 });
  // An idle pooled connection can die (DB restart, pg_terminate_backend). Without a listener
  // pg-pool's 'error' event is an uncaught exception that kills the API.
  pool.on('error', (err) => logger.warn({ requestId: null, err: err.message }, 'idle pg connection error'));
  return pool;
}
