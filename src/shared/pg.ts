import { Pool } from 'pg';
import { config } from '../config';

/**
 * Plain `pg` pool, used only where Prisma cannot help: streaming with a server-side cursor.
 * Small on purpose: each running export holds one connection, so this also caps concurrent exports.
 */
export function createPgPool(max = config.exportMaxConcurrency): Pool {
  const u = new URL(config.databaseUrl);
  u.searchParams.delete('connection_limit'); // Prisma-only parameter
  return new Pool({ connectionString: u.toString(), max, connectionTimeoutMillis: 5000 });
}
