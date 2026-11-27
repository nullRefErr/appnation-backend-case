import Redis from 'ioredis';
import { config } from '../config';
import { logger } from './logger';

/**
 * Cache connection: fails fast instead of queueing commands while Redis is down,
 * so callers can degrade to "no cache" rather than hang.
 */
export function createCacheRedis(): Redis {
  const r = new Redis(config.redisUrl, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout: 1000,
  });
  r.on('error', (err) => logger.warn({ jobId: null, err: err.message }, 'cache redis error'));
  return r;
}

/**
 * BullMQ connection options from REDIS_URL (redis:// or rediss://, optional user:password, /db).
 * Workers need maxRetriesPerRequest=null (BullMQ requirement).
 */
export const bullConnection = (forWorker: boolean) => {
  const u = new URL(config.redisUrl);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0,
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    tls: u.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest: forWorker ? null : 1,
    // Producers fail fast when Redis is down; the reconciler re-enqueues later.
    enableOfflineQueue: forWorker,
  };
};
