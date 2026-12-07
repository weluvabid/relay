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
