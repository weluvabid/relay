import { IngestionError } from './errors.ts';

interface SemaphoreWaiter {
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
}

/** FIFO semaphore with cancellation-aware waiters and idempotent release handles. */
export class Semaphore {
  private active = 0;
  private readonly waiters: SemaphoreWaiter[] = [];
  private readonly limit: number;

  constructor(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('Semaphore limit must be a positive safe integer');
    }

    this.limit = limit;
  }

  async run<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    const release = await this.acquire(signal);

    try {
      return await operation();
    } finally {
      release();
    }
  }

  private acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) {
      return Promise.reject(new IngestionError('ABORTED', 'Concurrency wait was cancelled', false));
    }

    if (this.active < this.limit) {
      this.active += 1;

      return Promise.resolve(this.createRelease());
    }

    return new Promise((resolve, reject) => {
      const waiter: SemaphoreWaiter = {
        resolve: () => resolve(this.createRelease()),
        reject,
        signal,
        onAbort: () => {
          const index = this.waiters.indexOf(waiter);

          if (index !== -1) this.waiters.splice(index, 1);

          reject(new IngestionError('ABORTED', 'Concurrency wait was cancelled', false));
        },
      };

      this.waiters.push(waiter);
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    });
  }

  private createRelease(): () => void {
    let released = false;

    return () => {
      if (released) return;

      released = true;

      while (this.waiters.length > 0) {
        const waiter = this.waiters.shift();

        if (waiter === undefined) continue;

        waiter.signal.removeEventListener('abort', waiter.onAbort);

        if (waiter.signal.aborted) {
          waiter.reject(new IngestionError('ABORTED', 'Concurrency wait was cancelled', false));
          continue;
        }

        waiter.resolve();

        return;
      }

      this.active -= 1;
    };
  }
}
