import assert from 'node:assert/strict';
import test from 'node:test';

import { mapSettledWithConcurrency } from '../src/concurrency.ts';

await test('settled concurrency preserves input order and enforces the worker limit', async () => {
  let active = 0;
  let maximumActive = 0;

  const results = await mapSettledWithConcurrency(
    [30, 10, 20, 5],
    2,
    async (delay, _index, signal) => {
      assert.equal(signal.aborted, false);
      active += 1;
      maximumActive = Math.max(maximumActive, active);

      try {
        await new Promise((resolve) => setTimeout(resolve, delay));

        return delay;
      } finally {
        active -= 1;
      }
    },
    new AbortController().signal,
  );

  assert.equal(maximumActive, 2);
  assert.deepEqual(
    results.map((result) => (result.status === 'fulfilled' ? result.value : undefined)),
    [30, 10, 20, 5],
  );
});

await test('settled concurrency records failures and continues scheduling', async () => {
  const failure = new Error('verification failed');
  const results = await mapSettledWithConcurrency(
    [1, 2, 3],
    2,
    async (value) => {
      if (value === 2) {
        throw failure;
      }

      return value * 10;
    },
    new AbortController().signal,
  );

  assert.deepEqual(results, [
    { status: 'fulfilled', value: 10 },
    { status: 'rejected', reason: failure },
    { status: 'fulfilled', value: 30 },
  ]);
});

await test('settled concurrency stops scheduling and drains active work on cancellation', async () => {
  const controller = new AbortController();
  let started = 0;
  let resolveStarted!: () => void;
  const bothWorkersStarted = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  const operation = mapSettledWithConcurrency(
    [1, 2, 3, 4],
    2,
    async () => {
      started += 1;

      if (started === 2) {
        resolveStarted();
      }

      await new Promise((resolve) => setTimeout(resolve, 10));

      return started;
    },
    controller.signal,
  );

  await bothWorkersStarted;
  controller.abort(new Error('cancelled'));

  await assert.rejects(operation, /cancelled/u);
  assert.equal(started, 2);
});
