import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RELAY_FASTIFY_REDACTION_PATHS,
  RELAY_LOG_REDACTION_PATHS,
  RELAY_REDACTION_CENSOR,
  normalizeLogLevel,
} from '../src/index.ts';

await test('shared logger redaction covers credentials and database connection strings', () => {
  const paths: readonly string[] = RELAY_LOG_REDACTION_PATHS;

  for (const path of [
    'secret',
    'password',
    'token',
    'authorization',
    'DATABASE_URL',
    'DIRECT_URL',
  ]) {
    assert.ok(paths.includes(path));
  }

  assert.equal(RELAY_REDACTION_CENSOR, '[REDACTED]');
});

await test('Fastify redaction additionally covers request and response credential headers', () => {
  assert.ok(RELAY_FASTIFY_REDACTION_PATHS.includes('req.headers.authorization'));
  assert.ok(RELAY_FASTIFY_REDACTION_PATHS.includes('req.headers.cookie'));
  assert.ok(RELAY_FASTIFY_REDACTION_PATHS.includes('res.headers.set-cookie'));
});

await test('invalid log levels fall back to info consistently', () => {
  assert.equal(normalizeLogLevel('verbose'), 'info');
  assert.equal(normalizeLogLevel(undefined), 'info');
  assert.equal(normalizeLogLevel('debug'), 'debug');
});
