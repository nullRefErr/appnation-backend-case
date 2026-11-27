import type Redis from 'ioredis';
import { createHash, randomUUID } from 'node:crypto';
import { config } from '../config';
import { JobType, normalizeInput } from '../entities/job.entity';
import { Logger } from '../shared/logger';
import { ProviderError } from './provider';

const RELEASE_LOCK = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const EXTEND_LOCK = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;

export interface CacheResult {
  value: string;
  source: 'cache' | 'provider';
}

export interface ResultCacheOptions {
  /** Successful results are kept this long. */
  ttlSeconds: number;
  /** Permanent provider errors are kept this long (negative cache). */
  errorTtlSeconds: number;
  /**
   * Single-flight lock lifetime. Kept short and extended by the leader every lockTtlMs/3 while
   * the provider call runs (heartbeat), so a crashed leader's lock frees up within lockTtlMs.
   */
  lockTtlMs: number;
  /** A follower gives up waiting and calls the provider itself after this long. */
  maxWaitMs: number;
  /**
   * Safety net while waiting for the leader: re-check Redis this often even without a
   * notification (covers a leader that died without publishing, or a missed message).
   */
  recheckMs: number;
}

interface Channel {
  ready: Promise<unknown>;
  wakers: Set<() => void>;
}

/**
 * Result cache with cross-process single-flight, built on Redis:
 *  - hit            => return the cached value
 *  - cached error   => throw the cached permanent error (no provider call)
 *  - miss           => SET lock NX PX. The leader calls the provider, stores the result (or a
 *                      permanent error), releases the lock and PUBLISHes on `<key>:done`.
 *                      Followers SUBSCRIBE to that channel and sleep until notified
 *                      (no busy polling), then re-read the cache.
 * Any Redis error degrades to "no cache": compute directly, never crash.
 */
export class ResultCache {
  private readonly opts: ResultCacheOptions;
  private readonly channels = new Map<string, Channel>();

  /**
   * @param redis      regular connection (GET/SET/PUBLISH)
   * @param subscriber dedicated connection in subscriber mode (Redis requires a separate one)
   */
  constructor(
    private readonly redis: Redis | null,
    private readonly subscriber: Redis | null,
    opts: Partial<ResultCacheOptions> = {},
  ) {
    this.opts = {
      ttlSeconds: config.cacheTtlSeconds,
      errorTtlSeconds: config.errorCacheTtlSeconds,
      lockTtlMs: config.cacheLockTtlMs,
      maxWaitMs: config.providerTimeoutMs + 5000,
      recheckMs: 1000,
      ...opts,
    };
    subscriber?.on('message', (channel: string) => this.channels.get(channel)?.wakers.forEach((wake) => wake()));
  }

  static key(type: JobType, input: string) {
    return `result:${type}:${createHash('sha256').update(normalizeInput(input)).digest('hex')}`;
  }

  async getOrCompute(type: JobType, input: string, compute: () => Promise<string>, log: Logger): Promise<CacheResult> {
    const { redis, subscriber } = this;
    if (!redis || !subscriber) return { value: await compute(), source: 'provider' };
    const key = ResultCache.key(type, input);
    const k = { value: key, error: `${key}:err`, lock: `${key}:lock`, done: `${key}:done` };
    const deadline = Date.now() + this.opts.maxWaitMs;

    for (;;) {
      const token = randomUUID();
      let acquired: boolean;
      try {
        const [hit, cachedError] = await redis.mget(k.value, k.error);
        if (hit !== null) return { value: hit, source: 'cache' };
        if (cachedError !== null) {
          log.info({ code: cachedError }, 'permanent error served from cache');
          throw new ProviderError('permanent', cachedError);
        }
        acquired = (await redis.set(k.lock, token, 'PX', this.opts.lockTtlMs, 'NX')) === 'OK';
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        log.warn({ err: (err as Error).message }, 'cache unavailable, continuing without cache');
        return { value: await compute(), source: 'provider' };
      }

      if (acquired) return this.lead(redis, k, token, compute, log);

      if (Date.now() > deadline) {
        log.warn('cache lock wait exceeded, calling provider directly');
        return { value: await compute(), source: 'provider' };
      }
      try {
        await this.waitForLeader(redis, subscriber, k, Math.min(this.opts.recheckMs, deadline - Date.now()));
      } catch (err) {
        log.warn({ err: (err as Error).message }, 'cache unavailable while waiting, continuing without cache');
        return { value: await compute(), source: 'provider' };
      }
    }
  }

  /** Leader: call the provider once, store the outcome, then wake the followers. */
  private async lead(
    redis: Redis,
    k: { value: string; error: string; lock: string; done: string },
    token: string,
    compute: () => Promise<string>,
    log: Logger,
  ): Promise<CacheResult> {
    // Heartbeat: keep the lock only as long as this process is alive and still computing.
    const heartbeat = setInterval(
      () => {
        redis.eval(EXTEND_LOCK, 1, k.lock, token, this.opts.lockTtlMs).catch(() => undefined);
      },
      Math.max(Math.floor(this.opts.lockTtlMs / 3), 50),
    );
    try {
      const value = await compute();
      await redis
        .set(k.value, value, 'EX', this.opts.ttlSeconds)
        .catch((err) => log.warn({ err: (err as Error).message }, 'cache write failed'));
      return { value, source: 'provider' };
    } catch (err) {
      // Negative cache: the same input would fail the same way; don't call the provider again.
      // Transient errors are NOT cached, so followers take over and retry.
      if (err instanceof ProviderError && err.kind === 'permanent') {
        await redis.set(k.error, err.code, 'EX', this.opts.errorTtlSeconds).catch(() => undefined);
      }
      throw err;
    } finally {
      clearInterval(heartbeat);
      await redis.eval(RELEASE_LOCK, 1, k.lock, token).catch(() => undefined);
      await redis.publish(k.done, '1').catch(() => undefined);
    }
  }

  /**
   * Follower: subscribe first, then re-check (so a PUBLISH between our first read and the
   * subscription is not lost), then sleep until notified or `maxWaitMs` passes.
   */
  private async waitForLeader(
    redis: Redis,
    subscriber: Redis,
    k: { value: string; error: string; lock: string; done: string },
    maxWaitMs: number,
  ): Promise<void> {
    let ch = this.channels.get(k.done);
    if (!ch) {
      ch = { ready: subscriber.subscribe(k.done), wakers: new Set() };
      this.channels.set(k.done, ch);
    }
    let wake!: () => void;
    const woken = new Promise<void>((resolve) => (wake = resolve));
    const timer = setTimeout(wake, Math.max(maxWaitMs, 0));
    ch.wakers.add(wake);
    try {
      await ch.ready;
      const [hit, cachedError, lock] = await redis.mget(k.value, k.error, k.lock);
      if (hit !== null || cachedError !== null || lock === null) return; // leader already finished
      await woken;
    } finally {
      clearTimeout(timer);
      ch.wakers.delete(wake);
      if (ch.wakers.size === 0 && this.channels.get(k.done) === ch) {
        this.channels.delete(k.done);
        subscriber.unsubscribe(k.done).catch(() => undefined);
      }
    }
  }
}
