import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AdapterError,
  AdapterCapabilitiesSchema,
  AdapterPageSchema,
  BoardConfigSchema,
  BoardVerificationSchema,
} from '../src/index.ts';

await test('adapter errors carry provider and operation context', () => {
  const error = new AdapterError(
    'greenhouse',
    'fetch-jobs',
    'RATE_LIMITED',
    'Provider rate limit reached',
    { statusCode: 429, retryAfterMs: 2_000 },
  );

  assert.equal(error.provider, 'greenhouse');
  assert.equal(error.operation, 'fetch-jobs');
  assert.equal(error.code, 'RATE_LIMITED');
  assert.equal(error.retryable, true);
  assert.equal(error.statusCode, 429);
  assert.equal(error.retryAfterMs, 2_000);
});

await test('permanent adapter failures are not marked retryable', () => {
  const error = new AdapterError(
    'ashby',
    'verify-board',
    'BOARD_NOT_FOUND',
    'Board does not exist',
  );

  assert.equal(error.retryable, false);
});

await test('adapter boundary schemas validate board inputs and capabilities', () => {
  assert.equal(
    BoardConfigSchema.safeParse({
      provider: 'greenhouse',
      boardId: 'acme',
      careerSiteUrl: 'https://boards.greenhouse.io/acme',
    }).success,
    true,
  );
  assert.equal(
    BoardConfigSchema.safeParse({ provider: 'greenhouse', boardId: '  ' }).success,
    false,
  );
  assert.equal(
    AdapterCapabilitiesSchema.safeParse({
      access: 'credentialed',
      pagination: 'cursor',
      supportsBoardVerification: true,
    }).success,
    true,
  );
});

await test('adapter result schemas distinguish empty boards from failed verification', () => {
  assert.equal(
    BoardVerificationSchema.safeParse({
      provider: 'ashby',
      boardId: 'acme',
      status: 'verified',
      checkedAt: '2026-12-06T10:00:00Z',
      jobCount: 0,
    }).success,
    true,
  );
  assert.equal(
    BoardVerificationSchema.safeParse({
      provider: 'ashby',
      boardId: 'acme',
      status: 'not-found',
      checkedAt: '2026-12-06T10:00:00Z',
    }).success,
    true,
  );
  assert.equal(AdapterPageSchema.safeParse({ jobs: [], nextCursor: '' }).success, false);
});
