import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';

import pino from 'pino';
import { Registry } from '@prometheus-io/client';

import { closeMetricsServer, startWorkerMetricsServer } from '../src/metrics.ts';

await test('worker metrics endpoint serves Prometheus exposition and closes cleanly', async () => {
  const registry = new Registry();
  const logger = pino({ level: 'silent' });
  const server = await startWorkerMetricsServer('127.0.0.1', 0, registry, logger);

  assert.ok(server);
  const address = server.address();

  assert.ok(address && typeof address !== 'string');

  try {
    const responsePromise = new Promise<{ statusCode: number | undefined; body: string }>(
      (resolve, reject) => {
        const outgoing = request(
          { host: '127.0.0.1', port: address.port, path: '/metrics', method: 'GET' },
          (incoming) => {
            let body = '';

            incoming.setEncoding('utf8');
            incoming.on('data', (chunk: string) => (body += chunk));
            incoming.on('end', () => resolve({ statusCode: incoming.statusCode, body }));
          },
        );

        outgoing.on('error', reject);
        outgoing.end();
      },
    );
    const response = await responsePromise;

    assert.equal(response.statusCode, 200);
    assert.equal(response.body.trim(), '');
  } finally {
    await closeMetricsServer(server);
    assert.equal(server.listening, false);
  }
});
