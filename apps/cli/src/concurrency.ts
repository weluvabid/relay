export async function mapSettledWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number, signal: AbortSignal) => Promise<R>,
  signal: AbortSignal,
): Promise<PromiseSettledResult<R>[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError('Concurrency must be a positive safe integer');
  }

  if (signal.aborted) {
    throw signal.reason ?? new DOMException('Operation aborted', 'AbortError');
  }

  const results = new Array<PromiseSettledResult<R>>(items.length);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (!signal.aborted) {
      const index = nextIndex;

      if (index >= items.length) {
        return;
      }

      nextIndex = index + 1;

      try {
        const value = await mapper(items[index] as T, index, signal);

        results[index] = { status: 'fulfilled', value };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));

  if (signal.aborted) {
    throw signal.reason ?? new DOMException('Operation aborted', 'AbortError');
  }

  return results;
}
