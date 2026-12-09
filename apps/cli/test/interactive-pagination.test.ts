import assert from 'node:assert/strict';
import test from 'node:test';

import { getArrayPage } from '../src/interactive/pagination.ts';

await test('returns stable pages with correct boundaries', () => {
  const values = Array.from({ length: 25 }, (_, index) => index + 1);

  const first = getArrayPage(values, 0, 10);

  assert.deepEqual(first.items, values.slice(0, 10));
  assert.equal(first.startIndex, 0);
  assert.equal(first.totalPages, 3);
  assert.equal(first.hasPrevious, false);
  assert.equal(first.hasNext, true);

  const last = getArrayPage(values, 2, 10);

  assert.deepEqual(last.items, [21, 22, 23, 24, 25]);
  assert.equal(last.startIndex, 20);
  assert.equal(last.hasPrevious, true);
  assert.equal(last.hasNext, false);
});

await test('clamps page indexes and handles empty collections', () => {
  const values = [1, 2, 3];

  assert.equal(getArrayPage(values, -5, 2).page, 0);
  assert.equal(getArrayPage(values, 100, 2).page, 1);
  assert.equal(getArrayPage(values, Number.NaN, 2).page, 0);
  assert.deepEqual(getArrayPage([], 0, 10), {
    items: [],
    page: 0,
    pageSize: 10,
    totalItems: 0,
    totalPages: 0,
    startIndex: 0,
    hasPrevious: false,
    hasNext: false,
  });
});

await test('rejects invalid page sizes', () => {
  assert.throws(() => getArrayPage([1], 0, 0), RangeError);
  assert.throws(() => getArrayPage([1], 0, 1.5), RangeError);
});
