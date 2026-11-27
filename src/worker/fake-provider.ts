import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../config';
import { JobType, normalizeInput } from '../entities/job.entity';
import { Logger } from '../shared/logger';
import { AiProvider, ProviderError } from './provider';

/**
 * Fake provider used by the application. Waits with timers (never blocks the event loop) and
 * logs current / max observed concurrent calls.
 */
export class FakeAiProvider implements AiProvider {
  private inFlight = 0;
  private maxInFlight = 0;
  private readonly flakyCalls = new Map<string, number>();
  calls = 0;

  constructor(private readonly delays = { normalMs: config.fakeNormalMs, slowMs: config.fakeSlowMs }) {}

  async generate(type: JobType, input: string, signal: AbortSignal, log: Logger): Promise<string> {
    const n = normalizeInput(input);
    this.calls++;
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    log.info({ providerInFlight: this.inFlight, providerMaxInFlight: this.maxInFlight }, 'provider call started');
    try {
      if (n.startsWith('fail')) throw new ProviderError('permanent', 'provider_rejected');
      if (n.startsWith('hang')) {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      if (n.startsWith('flaky')) {
        const c = (this.flakyCalls.get(n) ?? 0) + 1;
        this.flakyCalls.set(n, c);
        if (c <= 2) {
          await sleep(this.delays.normalMs, undefined, { signal });
          throw new ProviderError('transient', 'provider_unavailable');
        }
      }
      await sleep(n.startsWith('slow') ? this.delays.slowMs : this.delays.normalMs, undefined, { signal });
      return `${type === 'summary' ? 'Özet' : 'Çeviri'}: ${n}`;
    } finally {
      this.inFlight--;
      log.info({ providerInFlight: this.inFlight, providerMaxInFlight: this.maxInFlight }, 'provider call finished');
    }
  }
}
