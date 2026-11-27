import { JobType } from '../entities/job.entity';
import { Logger } from '../shared/logger';

export type ProviderErrorKind = 'transient' | 'permanent';

export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    readonly code: string,
  ) {
    super(code);
  }
}

export interface AiProvider {
  /** Must reject (or stop) when `signal` is aborted. `log` is job-scoped (carries jobId). */
  generate(type: JobType, input: string, signal: AbortSignal, log: Logger): Promise<string>;
}

/**
 * Calls the provider with a hard timeout. A timeout is a transient error. Races against the abort
 * signal so even a provider that ignores the signal cannot hold the slot past the timeout.
 */
export async function callWithTimeout(
  provider: AiProvider,
  type: JobType,
  input: string,
  timeoutMs: number,
  log: Logger,
) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const aborted = new Promise<never>((_, reject) =>
    ac.signal.addEventListener('abort', () => reject(new ProviderError('transient', 'provider_timeout')), {
      once: true,
    }),
  );
  try {
    return await Promise.race([provider.generate(type, input, ac.signal, log), aborted]);
  } catch (err) {
    if (ac.signal.aborted) throw new ProviderError('transient', 'provider_timeout');
    if (err instanceof ProviderError) throw err;
    throw new ProviderError('transient', 'provider_error'); // unknown provider failure => retryable
  } finally {
    clearTimeout(timer);
  }
}
