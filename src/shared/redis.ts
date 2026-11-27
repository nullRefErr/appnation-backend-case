import Redis from 'ioredis';
import { config } from '../config';
import { logger } from './logger';

/**
 * Cache connection: fails fast instead of queueing commands while Redis is down,
 * so callers can degrade to "no cache" rather than hang.
 */
export function createCacheRedis(url = config.redisUrl): Redis {
  const r = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout: 1000,
    lazyConnect: false,
  });
  r.on('error', (err) => logger.warn({ jobId: null, err: err.message }, 'cache redis error'));
  return r;
}

/** BullMQ connection options. Workers need maxRetriesPerRequest=null (BullMQ requirement). */
export const bullConnection = (url = config.redisUrl, forWorker = false) => {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0,
    maxRetriesPerRequest: forWorker ? null : 1,
    // Producers fail fast when Redis is down; the reconciler re-enqueues later.
    enableOfflineQueue: forWorker,
  };
};
