import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';

import pino from 'pino';
import { Registry } from '@prometheus-io/client';

import type { PostgresWebhookStore } from '@relay/persistence';

import {
  closeMetricsServer,
  createWorkerMetrics,
  startWorkerMetricsServer,
} from '../src/metrics.ts';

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

await test('worker exposes iteration progress and failure state metrics', async () => {
  const logger = pino({ level: 'silent' });
  const store = {
    async getQueueDepths() {
      return { outboxPending: 2, outboxDeadLettered: 1, deliveriesPending: 3 };
    },
  } as unknown as PostgresWebhookStore;
  const metrics = createWorkerMetrics(store, logger);

  metrics.iterationInProgress.set(1);
  metrics.iterationStartedAt.set(1_800_000_000);
  metrics.lastProgressAt.set(1_800_000_001);
  metrics.lastSuccessfulIteration.set(1_799_999_999);
  metrics.consecutiveFailures.set(2);

  const exposition = await metrics.registry.metrics();

  assert.match(exposition, /relay_worker_iteration_in_progress(?:\{[^}]*\})? 1/);
  assert.match(
    exposition,
    /relay_worker_iteration_started_timestamp_seconds(?:\{[^}]*\})? 1800000000/,
  );
  assert.match(exposition, /relay_worker_last_progress_timestamp_seconds(?:\{[^}]*\})? 1800000001/);
  assert.match(
    exposition,
    /relay_worker_last_successful_iteration_timestamp_seconds(?:\{[^}]*\})? 1799999999/,
  );
  assert.match(exposition, /relay_worker_consecutive_failures(?:\{[^}]*\})? 2/);
  assert.match(exposition, /relay_queue_pending\{[^}]*queue="outbox"[^}]*\} 2/);
  assert.match(exposition, /relay_queue_pending\{[^}]*queue="outbox_dead_lettered"[^}]*\} 1/);
  assert.match(exposition, /relay_queue_pending\{[^}]*queue="webhook_delivery"[^}]*\} 3/);
});
