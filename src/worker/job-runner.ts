import { config } from '../config';
import { JobRepository } from '../repositories/job.repository';
import { CreditService } from '../services/credit.service';
import { Logger } from '../shared/logger';
import { Semaphore } from '../shared/semaphore';
import { AiProvider, callWithTimeout, ProviderError } from './provider';
import { ResultCache } from './result-cache';

export interface RunnerDeps {
  jobs: JobRepository;
  credits: CreditService;
  cache: ResultCache;
  provider: AiProvider;
  log: Logger;
  timeoutMs?: number;
  maxJobRuns?: number;
  /** Caps concurrent provider calls in this process. The timeout starts after a slot is taken. */
  providerSlots?: Semaphore;
}

export type RunOutcome = 'completed' | 'failed' | 'skipped';

/**
 * Processes one attempt of a job. Safe to run more than once for the same job (crash recovery,
 * duplicate delivery, two workers): settlement is a guarded status transition + unique ledger index,
 * so credits are captured or released at most once.
 *
 * Throws ProviderError on a transient error when attempts remain => the queue retries with backoff.
 */
export async function runJob(
  deps: RunnerDeps,
  jobId: string,
  attempt: number,
  maxAttempts: number,
): Promise<RunOutcome> {
  const job = await deps.jobs.claim(jobId);
  if (!job) {
    deps.log.info({ jobId }, 'job already terminal, skipping');
    return 'skipped';
  }
  // Every line of this run (incl. cache and provider logs) carries the creating request's id.
  const log = deps.log.child({ jobId, requestId: job.requestId });
  // claim() already counted this run. Normal flow uses at most maxAttempts runs; more means the job
  // keeps getting recovered after crashes/stalls => stop before calling the provider and refund.
  const maxRuns = deps.maxJobRuns ?? config.maxJobRuns;
  if (job.attempts > maxRuns) {
    const settled = await deps.credits.releaseOnFailure(jobId, 'max_attempts_exceeded');
    log.error({ runs: job.attempts, maxRuns, settled }, 'job exceeded max runs, failed and credits released');
    return 'failed';
  }
  log.info({ attempt, maxAttempts, run: job.attempts, type: job.type }, 'attempt started');

  try {
    const { value, source } = await deps.cache.getOrCompute(
      job.type,
      job.input,
      () => {
        const call = () =>
          callWithTimeout(deps.provider, job.type, job.input, deps.timeoutMs ?? config.providerTimeoutMs, log);
        return deps.providerSlots ? deps.providerSlots.run(call) : call();
      },
      log,
    );
    const settled = await deps.credits.captureOnSuccess(jobId, value);
    log.info({ attempt, source, settled }, settled ? 'job completed, credits captured' : 'job was already settled');
    return 'completed';
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err; // infra error (DB etc.): the worker parks and retries it
    if (err.kind === 'transient' && attempt < maxAttempts) {
      log.warn({ attempt, maxAttempts, code: err.code }, 'transient provider error, will retry');
      throw err;
    }
    const settled = await deps.credits.releaseOnFailure(jobId, err.code);
    log.warn({ attempt, code: err.code, kind: err.kind, settled }, 'job failed, credits released');
    return 'failed';
  }
}
