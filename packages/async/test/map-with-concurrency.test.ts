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

await test('mapWithConcurrency settled mode collects failures and preserves input order', async () => {
  const started: number[] = [];
  let active = 0;
  let maximumActive = 0;
  const result = await mapWithConcurrency(
    [0, 1, 2, 3, 4],
    2,
    async (value) => {
      started.push(value);
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await Promise.resolve();
      active -= 1;

      if (value === 1 || value === 3) {
        throw new Error(`failure ${value}`);
      }

      return value * 10;
    },
    { errorMode: 'settled' },
  );

  assert.deepEqual(started, [0, 1, 2, 3, 4]);
  assert.equal(maximumActive, 2);
  assert.equal(active, 0);
  assert.deepEqual(result, [
    { status: 'fulfilled', value: 0 },
    { status: 'rejected', reason: new Error('failure 1') },
    { status: 'fulfilled', value: 20 },
    { status: 'rejected', reason: new Error('failure 3') },
    { status: 'fulfilled', value: 40 },
  ]);
});

await test('mapWithConcurrency settled mode preserves undefined rejection reasons', async () => {
  const result = await mapWithConcurrency(
    [0, 1],
    2,
    async (value) => {
      if (value === 0) throw undefined;

      return value;
    },
    { errorMode: 'settled' },
  );

  assert.equal(result[0]?.status, 'rejected');

  if (result[0]?.status === 'rejected') {
    assert.equal(result[0].reason, undefined);
  }

  assert.deepEqual(result[1], { status: 'fulfilled', value: 1 });
});

await test('mapWithConcurrency fail-fast drains mappers that ignore the abort signal', async () => {
  let releaseFailure!: () => void;
  let releaseActive!: () => void;
  let observeAbort!: () => void;
  const failureGate = new Promise<void>((resolve) => {
    releaseFailure = resolve;
  });
  const activeGate = new Promise<void>((resolve) => {
    releaseActive = resolve;
  });
  const abortObserved = new Promise<void>((resolve) => {
    observeAbort = resolve;
  });
  const started: number[] = [];
  let completed = false;

  const pending = mapWithConcurrency([0, 1, 2], 2, async (value, _index, signal) => {
    started.push(value);

    if (value === 0) {
      await failureGate;
      throw new Error('primary failure');
    }

    signal.addEventListener('abort', observeAbort, { once: true });
    await activeGate;

    return value;
  });

  void pending
    .finally(() => {
      completed = true;
    })
    .catch(() => undefined);

  releaseFailure();
  await abortObserved;
  await Promise.resolve();

  assert.deepEqual(started, [0, 1]);
  assert.equal(completed, false);

  releaseActive();
  await assert.rejects(pending, /primary failure/u);
  assert.equal(completed, true);
});

await test('mapWithConcurrency rejects caller cancellation in settled mode after draining active work', async () => {
  const controller = new AbortController();
  const started: number[] = [];
  let releaseActive!: () => void;
  const activeGate = new Promise<void>((resolve) => {
    releaseActive = resolve;
  });
  let drained = false;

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
      await activeGate;
      drained = true;

      return value;
    },
    { errorMode: 'settled', signal: controller.signal },
  );

  controller.abort(new Error('caller cancelled'));
  await Promise.resolve();
  assert.deepEqual(started, [0, 1]);
  releaseActive();

  await assert.rejects(pending, /caller cancelled/u);
  assert.equal(drained, true);
});

await test('mapWithConcurrency rejects unsupported error modes', async () => {
  await assert.rejects(
    mapWithConcurrency([1], 1, async (value) => value, {
      errorMode: 'ignore' as 'fail-fast',
    }),
    /errorMode must be either fail-fast or settled/u,
  );
});
