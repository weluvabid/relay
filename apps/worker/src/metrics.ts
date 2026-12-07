import { createServer } from 'node:http';
import type { Server } from 'node:http';

import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from '@prometheus-io/client';
import type { Logger } from 'pino';

import type { PostgresWebhookStore } from '@relay/persistence';

export interface WorkerMetrics {
  readonly registry: Registry;
  readonly iterations: Counter<'outcome'>;
  readonly deliveries: Counter<'outcome'>;
  readonly iterationDuration: Histogram<'outcome'>;
  readonly deliveryDuration: Histogram<'outcome'>;
  readonly lastSuccessfulIteration: Gauge<never>;
  readonly iterationInProgress: Gauge<never>;
  readonly iterationStartedAt: Gauge<never>;
  readonly lastProgressAt: Gauge<never>;
  readonly consecutiveFailures: Gauge<never>;
}

export function createWorkerMetrics(store: PostgresWebhookStore, logger: Logger): WorkerMetrics {
  const registry = new Registry();

  registry.setDefaultLabels({ service: 'relay-worker' });
  collectDefaultMetrics({ register: registry, prefix: 'relay_worker_' });

  const iterations = new Counter({
    name: 'relay_worker_iterations_total',
    help: 'Total webhook worker iterations by outcome.',
    labelNames: ['outcome'] as const,
    registers: [registry],
  });
  const deliveries = new Counter({
    name: 'relay_webhook_deliveries_total',
    help: 'Webhook delivery outcomes recorded by the worker.',
    labelNames: ['outcome'] as const,
    registers: [registry],
  });
  const iterationDuration = new Histogram({
    name: 'relay_worker_iteration_duration_seconds',
    help: 'Webhook worker iteration duration in seconds.',
    labelNames: ['outcome'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [registry],
  });
  const deliveryDuration = new Histogram({
    name: 'relay_webhook_delivery_duration_seconds',
    help: 'Webhook delivery attempt duration in seconds.',
    labelNames: ['outcome'] as const,
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [registry],
  });
  const lastSuccessfulIteration = new Gauge({
    name: 'relay_worker_last_successful_iteration_timestamp_seconds',
    help: 'Unix timestamp of the last successful worker iteration.',
    registers: [registry],
  });

  lastSuccessfulIteration.set(0);

  const iterationInProgress = new Gauge({
    name: 'relay_worker_iteration_in_progress',
    help: 'Whether a worker dispatch iteration is currently running.',
    registers: [registry],
  });
  const iterationStartedAt = new Gauge({
    name: 'relay_worker_iteration_started_timestamp_seconds',
    help: 'Unix timestamp when the current or most recent iteration started.',
    registers: [registry],
  });
  const lastProgressAt = new Gauge({
    name: 'relay_worker_last_progress_timestamp_seconds',
    help: 'Unix timestamp when the worker last started or completed meaningful work.',
    registers: [registry],
  });
  const consecutiveFailures = new Gauge({
    name: 'relay_worker_consecutive_failures',
    help: 'Number of consecutive failed dispatch iterations.',
    registers: [registry],
  });

  iterationInProgress.set(0);
  iterationStartedAt.set(0);
  lastProgressAt.set(0);
  consecutiveFailures.set(0);

  const queueDepthCollectionErrors = new Counter({
    name: 'relay_queue_depth_collection_errors_total',
    help: 'Queue-depth metric collection failures.',
    registers: [registry],
  });
  const queueDepth = new Gauge({
    name: 'relay_queue_pending',
    help: 'Number of items by durable queue state.',
    labelNames: ['queue'] as const,
    registers: [registry],
    async collect() {
      try {
        const depths = await store.getQueueDepths();

        this.set({ queue: 'outbox' }, depths.outboxPending);
        this.set({ queue: 'outbox_dead_lettered' }, depths.outboxDeadLettered);
        this.set({ queue: 'webhook_delivery' }, depths.deliveriesPending);
      } catch (error) {
        queueDepthCollectionErrors.inc();
        logger.warn({ err: error }, 'Unable to collect durable queue depths');
      }
    },
  });

  queueDepth.labels('outbox').set(0);
  queueDepth.labels('outbox_dead_lettered').set(0);
  queueDepth.labels('webhook_delivery').set(0);

  return {
    registry,
    iterations,
    deliveries,
    iterationDuration,
    deliveryDuration,
    lastSuccessfulIteration,
    iterationInProgress,
    iterationStartedAt,
    lastProgressAt,
    consecutiveFailures,
  };
}

export async function startWorkerMetricsServer(
  host: string,
  port: number,
  registry: Registry,
  logger: Logger,
): Promise<Server> {
  const server = createServer(async (request, response) => {
    if (request.method !== 'GET' || request.url !== '/metrics') {
      response.writeHead(404).end();

      return;
    }

    try {
      const body = await registry.metrics();

      response.writeHead(200, { 'content-type': registry.contentType });
      response.end(body);
    } catch (error) {
      logger.error({ err: error }, 'Unable to collect worker metrics');
      response.writeHead(500).end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  return server;
}

export function closeMetricsServer(server: Server | undefined): Promise<void> {
  if (server === undefined || !server.listening) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
