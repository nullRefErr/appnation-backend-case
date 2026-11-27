/**
 * In-process counting semaphore: at most `max` tasks run at once, the rest wait in FIFO order.
 * A finishing task hands its slot directly to the next waiter.
 */
export class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active < this.max) this.active++;
    else await new Promise<void>((resolve) => this.waiters.push(resolve));
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  /** Hands the slot to the next waiter (`active` unchanged) or frees it. */
  private release() {
    const next = this.waiters.shift();
    if (next) next();
    else this.active--;
  }
}
