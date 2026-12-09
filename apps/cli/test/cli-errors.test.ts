import assert from 'node:assert/strict';
import test from 'node:test';

import { boardNotFoundError, getSyncExitCode } from '../src/helpers.ts';

await test('unknown board errors identify the board and show recovery commands', () => {
  const error = boardNotFoundError('greenhouse', 'unknown-board');

  assert.equal(error.code, 'BOARD_NOT_FOUND');
  assert.equal(error.exitCode, 3);
  assert.match(error.message, /greenhouse\/unknown-board/u);
  assert.match(error.message, /relay boards discover/u);
  assert.match(error.message, /relay boards list --provider greenhouse/u);
});

await test('successful sync results preserve the success exit code', () => {
  assert.equal(
    getSyncExitCode({ provider: 'greenhouse', boardId: 'stripe', status: 'succeeded' }),
    undefined,
  );
});

await test('failed sync results return a non-zero operational exit code', () => {
  assert.equal(
    getSyncExitCode({
      provider: 'greenhouse',
      boardId: 'stripe',
      status: 'failed',
      failure: { code: 'UPSTREAM_TIMEOUT', message: 'Request timed out', retryable: true },
    }),
    1,
  );
});

await test('mixed verified-board sync results fail the command when any board fails', () => {
  assert.equal(
    getSyncExitCode([
      { provider: 'greenhouse', boardId: 'stripe', status: 'succeeded' },
      { provider: 'ashby', boardId: 'openai', status: 'failed' },
    ]),
    1,
  );
});

await test('cancelled sync results use the interruption exit code', () => {
  assert.equal(
    getSyncExitCode({ provider: 'greenhouse', boardId: 'stripe', status: 'cancelled' }),
    130,
  );
});
