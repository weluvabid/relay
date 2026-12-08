import assert from 'node:assert/strict';
import test from 'node:test';

import { closeWithDeadline } from '../src/lifecycle.ts';

await test('API shutdown resolves when Fastify closes within its deadline', async () => {
  let closed = false;

  await closeWithDeadline(
    async () => {
      closed = true;
    },
    100,
    () => assert.fail('deadline must not fire'),
  );

  assert.equal(closed, true);
});

await test('API shutdown invokes the deadline handler when close hangs', async () => {
  let deadlineReached = false;

  await assert.rejects(
    closeWithDeadline(
      () => new Promise<void>(() => undefined),
      5,
      () => {
        deadlineReached = true;
      },
    ),
    /API shutdown exceeded 5ms/u,
  );

  assert.equal(deadlineReached, true);
});

await test('API shutdown rejects invalid deadlines', async () => {
  await assert.rejects(
    closeWithDeadline(
      async () => undefined,
      0,
      () => undefined,
    ),
    /positive safe integer/u,
  );
});
