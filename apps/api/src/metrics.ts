import { collectDefaultMetrics, Counter, Histogram, Registry } from '@prometheus-io/client';
import type { FastifyContextConfig, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export interface ApiMetrics {
  readonly registry: Registry;
  recordSyncOutcome(status: 'succeeded' | 'failed' | 'cancelled'): void;
  recordSyncDuration(
    operation: 'single' | 'batch',
    status: 'succeeded' | 'failed' | 'cancelled' | 'completed',
    durationMilliseconds: number,
  ): void;
}

export function registerApiMetrics(server: FastifyInstance): ApiMetrics {
  const registry = new Registry();

  registry.setDefaultLabels({ service: 'relay-api' });
  collectDefaultMetrics({ register: registry, prefix: 'relay_api_' });

  const requests = new Counter({
    name: 'relay_http_requests_total',
    help: 'Total number of completed HTTP requests.',
    labelNames: ['method', 'route', 'status_code'] as const,
    registers: [registry],
  });
  const syncRuns = new Counter({
    name: 'relay_sync_runs_total',
    help: 'Total sync runs by terminal outcome.',
    labelNames: ['status'] as const,
    registers: [registry],
  });
  const syncDuration = new Histogram({
    name: 'relay_sync_duration_seconds',
    help: 'Duration of sync operations in seconds.',
    labelNames: ['operation', 'status'] as const,
    buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
    registers: [registry],
  });
  const duration = new Histogram({
    name: 'relay_http_request_duration_seconds',
    help: 'HTTP request duration in seconds.',
    labelNames: ['method', 'route', 'status_code'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const startedAt = new WeakMap<FastifyRequest, number>();

  server.addHook('onRequest', async (request) => {
    startedAt.set(request, performance.now());
  });

  server.addHook('onResponse', async (request, reply) => {
    if (request.routeOptions.url === '/metrics') {
      return;
    }

    const start = startedAt.get(request);

    if (start === undefined) {
      return;
    }

    const labels = {
      method: request.method,
      route: request.routeOptions.url ?? 'unmatched',
      status_code: String(reply.statusCode),
    };

    requests.inc(labels);
    duration.observe(labels, (performance.now() - start) / 1_000);
    startedAt.delete(request);
  });

  server.get(
    '/metrics',
    {
      logLevel: 'silent',
      config: { pressureHandler: () => undefined } as FastifyContextConfig & {
        pressureHandler: () => undefined;
      },
    },
    async (_request, reply: FastifyReply) => {
      reply.header('content-type', registry.contentType);

      return reply.send(await registry.metrics());
    },
  );

  return {
    registry,
    recordSyncOutcome(status) {
      syncRuns.labels(status).inc();
    },
    recordSyncDuration(operation, status, durationMilliseconds) {
      syncDuration.labels(operation, status).observe(durationMilliseconds / 1_000);
    },
  };
}
