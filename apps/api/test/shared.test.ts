import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isNullish,
  normalizePageLimit,
  normalizePageOffset,
  pageResponse,
} from '../src/shared/index.ts';

await test('shared pagination uses limit+1 rows to calculate hasMore and returns only the requested page', () => {
  assert.deepEqual(pageResponse(['a', 'b', 'c'], 2, 4), {
    data: ['a', 'b'],
    page: { limit: 2, offset: 4, hasMore: true },
  });
  assert.deepEqual(pageResponse(['a'], 2, 0), {
    data: ['a'],
    page: { limit: 2, offset: 0, hasMore: false },
  });
});

await test('shared pagination rejects invalid bounds instead of emitting inconsistent metadata', () => {
  assert.throws(() => pageResponse([], 0, 0), RangeError);
  assert.throws(() => pageResponse([], 1, -1), RangeError);
  assert.throws(() => pageResponse([], Number.MAX_SAFE_INTEGER + 1, 0), RangeError);
});

await test('isNullish distinguishes nullish values without treating other falsy values as absent', () => {
  assert.equal(isNullish(null), true);
  assert.equal(isNullish(undefined), true);
  assert.equal(isNullish(false), false);
  assert.equal(isNullish(0), false);
  assert.equal(isNullish(''), false);
});

await test('shared pagination normalization applies one bounded contract', () => {
  assert.equal(normalizePageLimit(undefined), 50);
  assert.equal(normalizePageLimit(null), 50);
  assert.equal(normalizePageLimit(100), 100);
  assert.equal(normalizePageOffset(undefined), 0);
  assert.equal(normalizePageOffset(null), 0);
  assert.equal(normalizePageOffset(1_000_000), 1_000_000);

  assert.throws(() => normalizePageLimit(0), RangeError);
  assert.throws(() => normalizePageLimit(101), RangeError);
  assert.throws(() => normalizePageOffset(-1), RangeError);
  assert.throws(() => normalizePageOffset(1_000_001), RangeError);
});
