import assert from 'node:assert/strict';
import test from 'node:test';

import { Semaphore } from '../src/concurrency.ts';

function deferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });

  return { promise, resolve };
}

await test('Semaphore validates its permit limit', () => {
  assert.throws(() => new Semaphore(0), RangeError);
  assert.throws(() => new Semaphore(Number.POSITIVE_INFINITY), RangeError);
  assert.doesNotThrow(() => new Semaphore(1));
});

await test('Semaphore preserves FIFO order and transfers permits without changing capacity', async () => {
  const semaphore = new Semaphore(1);
  const firstGate = deferred();
  const order: number[] = [];
  const first = semaphore.run(new AbortController().signal, async () => {
    order.push(1);
    await firstGate.promise;
  });
  const second = semaphore.run(new AbortController().signal, async () => {
    order.push(2);
  });
  const third = semaphore.run(new AbortController().signal, async () => {
    order.push(3);
  });

  firstGate.resolve(undefined);
  await Promise.all([first, second, third]);
  assert.deepEqual(order, [1, 2, 3]);
});

await test('Semaphore removes cancelled waiters without consuming permits', async () => {
  const semaphore = new Semaphore(1);
  const gate = deferred();
  const first = semaphore.run(new AbortController().signal, async () => gate.promise);
  const cancelled = new AbortController();
  const waiting = semaphore.run(cancelled.signal, async () => assert.fail('cancelled task ran'));
  const next = semaphore.run(new AbortController().signal, async () => 'next');

  cancelled.abort();
  await assert.rejects(waiting, { code: 'ABORTED' });
  gate.resolve(undefined);
  await first;
  assert.equal(await next, 'next');
});

await test('Semaphore releases its permit after successful and failed operations', async () => {
  const semaphore = new Semaphore(1);

  await semaphore.run(new AbortController().signal, async () => 'done');
  await assert.rejects(
    semaphore.run(new AbortController().signal, async () => {
      throw new Error('operation failed');
    }),
    /operation failed/,
  );
  assert.equal(await semaphore.run(new AbortController().signal, async () => 'again'), 'again');
});
