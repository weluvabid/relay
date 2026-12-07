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

await test('Semaphore preserves its concurrency invariant across generated workloads', async () => {
  for (let limit = 1; limit <= 8; limit += 1) {
    const semaphore = new Semaphore(limit);
    let active = 0;
    let maximumActive = 0;
    const completed = new Set<number>();

    await Promise.all(
      Array.from({ length: 41 }, (_, index) =>
        semaphore.run(new AbortController().signal, async () => {
          active += 1;
          maximumActive = Math.max(maximumActive, active);

          // Deterministic variation forces permits to be released in a non-uniform order.
          await Promise.resolve();

          if ((index + limit) % 3 === 0) await Promise.resolve();

          assert.equal(completed.has(index), false);
          completed.add(index);
          active -= 1;
        }),
      ),
    );

    assert.ok(maximumActive <= limit, `limit ${limit} exceeded: ${maximumActive}`);
    assert.equal(active, 0);
    assert.equal(completed.size, 41);
  }
});
