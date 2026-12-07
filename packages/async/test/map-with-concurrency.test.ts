import assert from 'node:assert/strict';
import test from 'node:test';

import { mapWithConcurrency } from '../src/index.ts';

await test('mapWithConcurrency preserves input order and respects the worker bound', async () => {
  let active = 0;
  let maximum = 0;
  const result = await mapWithConcurrency([3, 2, 1, 0], 2, async (value) => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, value === 3 ? 8 : 1));
    active -= 1;

    return value * 2;
  });

  assert.deepEqual(result, [6, 4, 2, 0]);
  assert.equal(maximum, 2);
});

await test('mapWithConcurrency accepts undefined input values and empty input', async () => {
  const result = await mapWithConcurrency([undefined, 'x'], 1, async (value) => String(value));

  assert.deepEqual(result, ['undefined', 'x']);
  assert.deepEqual(await mapWithConcurrency([], 4, async (value) => value), []);
});

await test('mapWithConcurrency rejects invalid concurrency and propagates mapper failures', async () => {
  await assert.rejects(
    mapWithConcurrency([1], 0, async (value) => value),
    RangeError,
  );
  await assert.rejects(
    mapWithConcurrency([1, 2], 2, async (value) => {
      if (value === 2) throw new Error('mapper failed');

      return value;
    }),
    /mapper failed/,
  );
});

await test('mapWithConcurrency stops scheduling after failure and drains active work', async () => {
  const started: number[] = [];
  let active = 0;
  let maximum = 0;
  let drained = false;

  await assert.rejects(
    mapWithConcurrency([0, 1, 2, 3, 4], 2, async (value, _index, signal) => {
      started.push(value);
      active += 1;
      maximum = Math.max(maximum, active);

      try {
        if (value === 0) {
          await new Promise((resolve) => setTimeout(resolve, 2));
          throw new Error('first failure');
        }

        await new Promise((resolve) => {
          if (signal.aborted) {
            resolve(undefined);

            return;
          }

          signal.addEventListener('abort', () => resolve(undefined), { once: true });
        });
        drained = true;

        return value;
      } finally {
        active -= 1;
      }
    }),
    /first failure/,
  );

  assert.deepEqual(started, [0, 1]);
  assert.equal(maximum, 2);
  assert.equal(active, 0);
  assert.equal(drained, true);
});

await test('mapWithConcurrency stops scheduling and drains when the caller aborts', async () => {
  const controller = new AbortController();
  const started: number[] = [];

  const pending = mapWithConcurrency(
    [0, 1, 2],
    2,
    async (value, _index, signal) => {
      started.push(value);
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();

          return;
        }

        signal.addEventListener('abort', () => resolve(), { once: true });
      });

      return value;
    },
    { signal: controller.signal },
  );

  controller.abort(new Error('caller cancelled'));
  await assert.rejects(pending, /caller cancelled/);
  assert.deepEqual(started, [0, 1]);
});

await test('mapWithConcurrency preserves an undefined mapper rejection as the first failure', async () => {
  await assert.rejects(
    mapWithConcurrency([0, 1], 2, async (value) => {
      if (value === 0) throw undefined;

      await new Promise((resolve) => setTimeout(resolve, 1));

      return value;
    }),
    (error: unknown) => error === undefined,
  );
});
