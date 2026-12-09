import assert from 'node:assert/strict';
import test from 'node:test';

import type { SyncBoardResult } from '@relay/ingestion';

import { classifySyncFailure, summarizeSyncFailures } from '../src/sync-failures.ts';

function failed(
  code: NonNullable<SyncBoardResult['failure']>['code'],
  message: string,
  retryable = false,
): SyncBoardResult {
  return {
    provider: 'greenhouse',
    boardId: 'example',
    status: 'failed',
    failure: { code, message, retryable },
  };
}

await test('classifies missing boards including legacy HTTP 404 messages', () => {
  assert.equal(
    classifySyncFailure(failed('BOARD_NOT_FOUND', 'Board not found')).category,
    'board_unavailable',
  );
  assert.equal(
    classifySyncFailure(failed('UPSTREAM_UNAVAILABLE', 'Upstream returned HTTP 404')).category,
    'board_unavailable',
  );
});

await test('classifies provider, data-quality and safety failures distinctly', () => {
  assert.equal(
    classifySyncFailure(failed('AUTH_REQUIRED', 'Credentials required')).category,
    'authentication',
  );
  assert.equal(
    classifySyncFailure(failed('RATE_LIMITED', 'Too many requests', true)).category,
    'rate_limited',
  );
  assert.equal(
    classifySyncFailure(failed('UPSTREAM_TIMEOUT', 'Request timed out', true)).category,
    'upstream_unavailable',
  );
  assert.equal(
    classifySyncFailure(failed('INVALID_RESPONSE', 'Provider job could not be normalized'))
      .category,
    'data_quality',
  );
  assert.equal(
    classifySyncFailure(failed('PAGE_LIMIT_EXCEEDED', 'Board exceeded page ceiling')).category,
    'pagination_limit',
  );
  assert.equal(
    classifySyncFailure(failed('EMPTY_SYNC_RESULT', 'Refusing to deactivate existing jobs'))
      .category,
    'empty_sync_guard',
  );
});

await test('summarizes failure categories without losing the original failure records', () => {
  const failures = [
    classifySyncFailure(failed('BOARD_NOT_FOUND', 'Missing')),
    classifySyncFailure(failed('UPSTREAM_UNAVAILABLE', 'HTTP 404')),
    classifySyncFailure(failed('INVALID_RESPONSE', 'Malformed record')),
  ];

  assert.deepEqual(summarizeSyncFailures(failures), [
    { category: 'board_unavailable', label: 'Board missing or unavailable', count: 2 },
    { category: 'data_quality', label: 'Invalid provider data / normalization', count: 1 },
  ]);
  assert.equal(failures[2]?.message, 'Malformed record');
});
