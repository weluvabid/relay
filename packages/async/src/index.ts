export interface MapWithConcurrencyOptions {
  /** Stops scheduling new items and is forwarded to active mapper calls. */
  readonly signal?: AbortSignal;
}

/**
 * Map inputs with a fixed worker pool while preserving input order.
 *
 * On the first mapper failure, no additional items are scheduled. Active mapper
 * calls receive an aborted signal and are drained before the original failure is
 * rethrown. A mapper that ignores its signal is allowed to finish; this helper
 * never abandons in-flight promises or creates unhandled rejections.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number, signal: AbortSignal) => Promise<R>,
  options: MapWithConcurrencyOptions = {},
): Promise<R[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError('Concurrency must be a positive safe integer');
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
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let hasFailure = false;
  let firstFailure: unknown;

  const worker = async (): Promise<void> => {
    while (!signal.aborted) {
      const index = nextIndex;

      if (index >= items.length) return;

      nextIndex = index + 1;

      try {
        results[index] = await mapper(items[index] as T, index, signal);
      } catch (error) {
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

  if (hasFailure) {
    throw firstFailure;
  }

  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException('Operation aborted', 'AbortError');
  }

  return results;
}
