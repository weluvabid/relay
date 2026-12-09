import assert from 'node:assert/strict';
import test from 'node:test';

import { boardNotFoundError, getSyncExitCode, getVerificationExitCode } from '../src/helpers.ts';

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

await test('verification command returns a non-zero exit code for operational failures', () => {
  assert.equal(
    getVerificationExitCode({
      providers: [{ provider: 'greenhouse', failed: 2 }],
    }),
    1,
  );
  assert.equal(
    getVerificationExitCode({
      providers: [null, {}, { failed: '1' }, { failed: 0, verified: 10 }],
    }),
    undefined,
  );
  assert.equal(getVerificationExitCode(undefined), undefined);
  assert.equal(getVerificationExitCode(null), undefined);
  assert.equal(getVerificationExitCode({}), undefined);
  assert.equal(getVerificationExitCode({ providers: null }), undefined);
  assert.equal(
    getVerificationExitCode({
      dryRun: true,
      providers: [{ provider: 'greenhouse', selected: 10 }],
    }),
    undefined,
  );
});
