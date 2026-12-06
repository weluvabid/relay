import assert from 'node:assert/strict';
import test from 'node:test';

import {
  connectWithRetry,
  createBoundedShutdownController,
  isTransientDatabaseError,
} from '../src/lifecycle.ts';

await test('database startup retries transient PostgreSQL connectivity failures', async () => {
  const controller = new AbortController();
  let attempts = 0;
  const waits: number[] = [];

  await connectWithRetry(
    async () => {
      attempts += 1;

      if (attempts < 3) {
        throw Object.assign(new Error('database unavailable'), { errorCode: 'P1001' });
      }
    },
    {
      signal: controller.signal,
      random: () => 0,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
      },
    },
  );

  assert.equal(attempts, 3);
  assert.deepEqual(waits, [125, 250]);
});

await test('database startup fails fast for authentication and configuration failures', async () => {
  const controller = new AbortController();
  let attempts = 0;
  const error = Object.assign(new Error('invalid database credentials'), { code: 'P1000' });

  await assert.rejects(
    connectWithRetry(
      async () => {
        attempts += 1;
        throw error;
      },
      {
        signal: controller.signal,
        sleep: async () => {
          assert.fail('non-transient database errors must not be retried');
        },
      },
    ),
    error,
  );

  assert.equal(attempts, 1);
});

await test('database startup stops retrying when shutdown aborts the backoff', async () => {
  const controller = new AbortController();
  let attempts = 0;

  await assert.rejects(
    connectWithRetry(
      async () => {
        attempts += 1;
        throw Object.assign(new Error('database unavailable'), { code: 'P1001' });
      },
      {
        signal: controller.signal,
        sleep: async (_milliseconds, signal) => {
          controller.abort(new DOMException('shutdown', 'AbortError'));
          signal.throwIfAborted();
        },
      },
    ),
    { name: 'AbortError' },
  );

  assert.equal(attempts, 1);
});

await test('transient database error classification follows nested causes', () => {
  assert.equal(
    isTransientDatabaseError(
      new Error('connection failed', {
        cause: Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }),
      }),
    ),
    true,
  );
  assert.equal(isTransientDatabaseError(new Error('invalid credentials')), false);
});

await test('shutdown requests are idempotent and abort active work once', () => {
  const requests: NodeJS.Signals[] = [];
  let deadlineCalls = 0;
  const shutdown = createBoundedShutdownController(
    1_000,
    () => {
      deadlineCalls += 1;
    },
    (signal) => requests.push(signal),
  );

  assert.equal(shutdown.request('SIGTERM'), true);
  assert.equal(shutdown.signal.aborted, true);
  assert.equal(shutdown.request('SIGINT'), false);
  assert.deepEqual(requests, ['SIGTERM']);
  shutdown.dispose();
  assert.equal(deadlineCalls, 0);
});

await test('shutdown deadline fires when graceful cleanup cannot finish', async () => {
  let resolveDeadline: (() => void) | undefined;
  const deadlineReached = new Promise<void>((resolve) => {
    resolveDeadline = resolve;
  });
  const shutdown = createBoundedShutdownController(5, () => resolveDeadline?.());

  shutdown.request('SIGTERM');
  await deadlineReached;
  shutdown.dispose();
});

await test('database startup fails after the configured transient retry budget', async () => {
  const controller = new AbortController();
  let attempts = 0;
  let waits = 0;

  await assert.rejects(
    connectWithRetry(
      async () => {
        attempts += 1;
        throw Object.assign(new Error('database unavailable'), { code: 'P1001' });
      },
      {
        signal: controller.signal,
        maxAttempts: 4,
        random: () => 0,
        sleep: async () => {
          waits += 1;
        },
      },
    ),
    /database unavailable/,
  );

  assert.equal(attempts, 4);
  assert.equal(waits, 3);
});
