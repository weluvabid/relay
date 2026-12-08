import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isLoopbackHost,
  isPublicApiPath,
  isValidBearerToken,
  resolveApiAuthToken,
} from '../src/auth.ts';

await test('loopback host detection only exempts local interfaces', () => {
  for (const host of ['localhost', 'LOCALHOST', '127.0.0.1', '127.12.0.1', '::1', '[::1]']) {
    assert.equal(isLoopbackHost(host), true, host);
  }

  for (const host of ['0.0.0.0', '0.0.0.1', '192.168.1.10', '10.0.0.2', '::', 'example.test']) {
    assert.equal(isLoopbackHost(host), false, host);
  }
});

await test('bearer authentication compares equal-length tokens in constant time', () => {
  const token = '0123456789abcdef0123456789abcdef';

  assert.equal(isValidBearerToken(`Bearer ${token}`, token), true);
  assert.equal(isValidBearerToken(`bearer ${token}`, token), true);
  assert.equal(isValidBearerToken(`Bearer ${token}x`, token), false);
  assert.equal(isValidBearerToken(undefined, token), false);
});

await test('only liveness and readiness paths bypass API authentication', () => {
  assert.equal(isPublicApiPath('/health/live'), true);
  assert.equal(isPublicApiPath('/health/ready?probe=1'), true);
  assert.equal(isPublicApiPath('/health'), false);
  assert.equal(isPublicApiPath('/metrics'), false);
  assert.equal(isPublicApiPath('/graphql'), false);
});

await test('API auth defaults to tokenless loopback and keeps non-loopback protected', () => {
  assert.equal(resolveApiAuthToken('127.0.0.1', 'auto', undefined), undefined);
  assert.equal(
    resolveApiAuthToken('127.0.0.1', 'auto', '0123456789abcdef0123456789abcdef'),
    '0123456789abcdef0123456789abcdef',
  );
  assert.throws(
    () => resolveApiAuthToken('0.0.0.0', 'auto', undefined),
    /API_AUTH_TOKEN.*required/u,
  );
  assert.equal(resolveApiAuthToken('0.0.0.0', 'disabled', undefined), undefined);
});
