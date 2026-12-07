import assert from 'node:assert/strict';
import test from 'node:test';

import { createSearchCursorCodec, fingerprintSearchInput } from '../src/search-cursor.ts';

const secret = 'relay-search-cursor-test-secret-at-least-32-bytes';
const position = {
  score: 1.25,
  publishedAt: '2026-12-07T10:00:00.000Z',
  provider: 'ashby',
  boardId: 'acme',
  externalId: 'role-1',
} as const;

await test('search cursor round-trips a relevance position', () => {
  const codec = createSearchCursorCodec(secret, { now: () => 1_000_000 });
  const fingerprint = fingerprintSearchInput({ query: 'staff engineer', provider: 'ashby' });
  const token = codec.encode(fingerprint, position);

  assert.deepEqual(codec.decode(token, fingerprint), position);
});

await test('search cursor rejects tampering and query/filter mismatch', () => {
  const codec = createSearchCursorCodec(secret, { now: () => 1_000_000 });
  const fingerprint = fingerprintSearchInput({ query: 'staff engineer' });
  const token = codec.encode(fingerprint, position);
  const [payload, signature] = token.split('.');
  const tamperedSignature = Buffer.from(signature ?? '', 'base64url');

  tamperedSignature[0] = (tamperedSignature[0] ?? 0) ^ 1;

  assert.throws(
    () => codec.decode(`${payload}.${tamperedSignature.toString('base64url')}`, fingerprint),
    /signature/u,
  );
  assert.throws(
    () => codec.decode(token, fingerprintSearchInput({ query: 'principal engineer' })),
    /does not match/u,
  );
});

await test('search cursor rejects expired, malformed, and oversized tokens', () => {
  let now = 1_000_000;
  const codec = createSearchCursorCodec(secret, { ttlMs: 1_000, now: () => now });
  const fingerprint = fingerprintSearchInput({ query: 'engineer' });
  const token = codec.encode(fingerprint, position);

  now += 1_000;
  assert.throws(() => codec.decode(token, fingerprint), /expired/u);
  assert.throws(() => codec.decode('not-a-cursor', fingerprint), /malformed/u);
  assert.throws(() => codec.decode('a'.repeat(2_049), fingerprint), /malformed/u);
});

await test('search cursor validates secret strength and cursor lifetime', () => {
  assert.throws(() => createSearchCursorCodec('short'), /at least 32/u);
  assert.throws(() => createSearchCursorCodec(secret, { ttlMs: 100 }), /TTL/u);
});

await test('search fingerprints are stable across object key order and omit undefined fields', () => {
  assert.equal(
    fingerprintSearchInput({ query: 'engineer', filters: { country: 'IN', remote: true } }),
    fingerprintSearchInput({ filters: { remote: true, country: 'IN' }, query: 'engineer' }),
  );
  assert.equal(
    fingerprintSearchInput({ query: 'engineer', omitted: undefined }),
    fingerprintSearchInput({ query: 'engineer' }),
  );
});
