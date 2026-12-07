import { IngestionError } from './errors.ts';
import type { SyncOptions } from './types.ts';

export const DEFAULT_SYNC_OPTIONS: Required<SyncOptions> = {
  maxConcurrentBoards: 4,
  maxConcurrentPerProvider: 2,
  maxPagesPerBoard: 1_000,
  maxAttemptsPerPage: 3,
  retryBaseDelayMs: 250,
  retryMaxDelayMs: 5_000,
};

export function validateSyncOptions(options: Required<SyncOptions>): void {
  const positiveOptions: readonly [string, number][] = [
    ['maxConcurrentBoards', options.maxConcurrentBoards],
    ['maxConcurrentPerProvider', options.maxConcurrentPerProvider],
    ['maxPagesPerBoard', options.maxPagesPerBoard],
    ['maxAttemptsPerPage', options.maxAttemptsPerPage],
    ['retryBaseDelayMs', options.retryBaseDelayMs],
    ['retryMaxDelayMs', options.retryMaxDelayMs],
  ];

  for (const [name, value] of positiveOptions) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`${name} must be a positive safe integer`);
    }
  }

  if (options.retryMaxDelayMs < options.retryBaseDelayMs) {
    throw new RangeError('retryMaxDelayMs must be greater than or equal to retryBaseDelayMs');
  }

  if (options.retryMaxDelayMs > 2_147_483_647) {
    throw new RangeError('retryMaxDelayMs must not exceed the Node.js timer limit');
  }
}

export async function abortableSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw new IngestionError('ABORTED', 'Retry delay was cancelled', false);
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);

    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new IngestionError('ABORTED', 'Retry delay was cancelled', false));
    };

    signal.addEventListener('abort', onAbort, { once: true });
  });
}
