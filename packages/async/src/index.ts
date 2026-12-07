export type MapWithConcurrencyErrorMode = 'fail-fast' | 'settled';

export interface MapWithConcurrencyOptions {
  /** Stops scheduling new items and is forwarded to active mapper calls. */
  readonly signal?: AbortSignal;
  /** Defaults to fail-fast; settled mode records mapper failures and continues. */
  readonly errorMode?: MapWithConcurrencyErrorMode;
}

type Mapper<T, R> = (item: T, index: number, signal: AbortSignal) => Promise<R>;

export function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: Mapper<T, R>,
  options: MapWithConcurrencyOptions & { readonly errorMode: 'settled' },
): Promise<PromiseSettledResult<R>[]>;
export function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: Mapper<T, R>,
  options?: MapWithConcurrencyOptions & { readonly errorMode?: 'fail-fast' },
): Promise<R[]>;
export function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: Mapper<T, R>,
  options: MapWithConcurrencyOptions,
): Promise<R[] | PromiseSettledResult<R>[]>;
/**
 * Map inputs with a fixed worker pool while preserving input order.
 *
 * Fail-fast mode stops scheduling on the first mapper failure, aborts the
 * signal passed to active mappers, drains all active work, and rethrows the
 * original failure. Settled mode records each mapper outcome and continues
 * scheduling the remaining inputs. Caller cancellation stops scheduling in
 * either mode, aborts active mapper signals, drains active work, and rejects.
 *
 * A mapper that ignores its signal is allowed to finish; this helper never
 * abandons in-flight promises or creates unhandled rejections.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: Mapper<T, R>,
  options: MapWithConcurrencyOptions = {},
): Promise<R[] | PromiseSettledResult<R>[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError('Concurrency must be a positive safe integer');
  }

  const errorMode = options.errorMode ?? 'fail-fast';

  if (errorMode !== 'fail-fast' && errorMode !== 'settled') {
    throw new TypeError('errorMode must be either fail-fast or settled');
  }

  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException('Operation aborted', 'AbortError');
  }

  if (items.length === 0) return [];

  const controller = new AbortController();
  const signal =
    options.signal === undefined
      ? controller.signal
      : AbortSignal.any([options.signal, controller.signal]);
  const failFastResults = new Array<R>(items.length);
  const settledResults = new Array<PromiseSettledResult<R>>(items.length);
  let nextIndex = 0;
  let hasFailure = false;
  let firstFailure: unknown;

  const worker = async (): Promise<void> => {
    while (!signal.aborted) {
      const index = nextIndex;

      if (index >= items.length) return;

      nextIndex = index + 1;

      try {
        const value = await mapper(items[index] as T, index, signal);

        if (errorMode === 'settled') {
          settledResults[index] = { status: 'fulfilled', value };
        } else {
          failFastResults[index] = value;
        }
      } catch (error) {
        if (errorMode === 'settled') {
          settledResults[index] = { status: 'rejected', reason: error };
          continue;
        }

        if (!hasFailure) {
          hasFailure = true;
          firstFailure = error;
          controller.abort(error);
        }

        return;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));

  // Explicit caller cancellation takes precedence over mapper errors caused by
  // the propagated abort signal.
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException('Operation aborted', 'AbortError');
  }

  if (hasFailure) {
    throw firstFailure;
  }

  return errorMode === 'settled' ? settledResults : failFastResults;
}
