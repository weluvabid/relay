import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeSearchLimit, normalizeSearchQuery } from '../src/index.ts';

await test('search query normalization applies NFC, whitespace folding, and UTF-8 byte bounds', () => {
  assert.equal(normalizeSearchQuery('  Senior\t\nEngineer  '), 'Senior Engineer');
  assert.equal(normalizeSearchQuery('Cafe\u0301'), 'Café');
  assert.equal(normalizeSearchQuery('é'.repeat(128)).length, 128);
  assert.throws(() => normalizeSearchQuery('é'.repeat(129)), /1–256 UTF-8 bytes/u);
  assert.throws(() => normalizeSearchQuery(' \t\n '), /1–256 UTF-8 bytes/u);
});

await test('search limits share the same bounded default contract', () => {
  assert.equal(normalizeSearchLimit(), 20);
  assert.equal(normalizeSearchLimit(50), 50);
  assert.throws(() => normalizeSearchLimit(0), /between 1 and 50/u);
  assert.throws(() => normalizeSearchLimit(51), /between 1 and 50/u);
  assert.throws(() => normalizeSearchLimit(1.5), /between 1 and 50/u);
});
