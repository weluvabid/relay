import type { Server } from 'node:http';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import pino from 'pino';
import * as z from 'zod';

import { WebhookDispatcher } from '@relay/delivery';
import { PostgresWebhookStore, createPrismaClient } from '@relay/persistence';

import { closeMetricsServer, createWorkerMetrics, startWorkerMetricsServer } from './metrics.ts';

const EnvironmentSchema = z.object({
  WORKER_ID: z.string().trim().min(1).default(`${hostname()}-${process.pid}`),
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60_000).default(1_000),
  WORKER_ERROR_BACKOFF_MAX_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
  WEBHOOK_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),
  WEBHOOK_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(8),
  WORKER_METRICS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  WORKER_METRICS_HOST: z.string().trim().min(1).default('127.0.0.1'),
  WORKER_METRICS_PORT: z.coerce.number().int().min(0).max(65_535).default(9464),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

const configuredLogLevel = z
  .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
  .safeParse(process.env.LOG_LEVEL ?? 'info');

const logger = pino({
  level: configuredLogLevel.success ? configuredLogLevel.data : 'info',
  base: { service: 'relay-worker' },
  redact: {
    paths: [
      'secret',
      'password',
      'token',
      'authorization',
      'DATABASE_URL',
      'DIRECT_URL',
      '*.secret',
      '*.password',
      '*.token',
      '*.authorization',
    ],
    censor: '[REDACTED]',
  },
});

async function main(): Promise<void> {
  const environment = EnvironmentSchema.parse(process.env);
  const workerLogger = logger.child({ workerId: environment.WORKER_ID });
  const prisma = createPrismaClient();
  const shutdown = new AbortController();
  let metricsServer: Server | undefined = undefined;

  const requestShutdown = (signal: NodeJS.Signals): void => {
    if (!shutdown.signal.aborted) {
      workerLogger.info({ signal }, 'Webhook worker shutdown requested');
      shutdown.abort(new DOMException(`Worker received ${signal}`, 'AbortError'));
    }
  };

  const onSigint = (): void => requestShutdown('SIGINT');
  const onSigterm = (): void => requestShutdown('SIGTERM');

  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  try {
    await prisma.$connect();
    const store = new PostgresWebhookStore(prisma);
    const metrics = createWorkerMetrics(store, workerLogger);
    const dispatcher = new WebhookDispatcher(store, {
      workerId: environment.WORKER_ID,
      batchSize: environment.WEBHOOK_BATCH_SIZE,
      concurrency: environment.WEBHOOK_CONCURRENCY,
      onDeliveryResult: ({
        outcome,
        deliveryId,
        eventId,
        subscriptionId,
        durationMilliseconds,
      }) => {
        metrics.deliveries.labels(outcome).inc();
        metrics.deliveryDuration.labels(outcome).observe(durationMilliseconds / 1_000);

        const fields = {
          outcome,
          deliveryId,
          eventId,
          subscriptionId,
          durationMilliseconds,
        };

        if (outcome === 'delivered') {
          workerLogger.debug(fields, 'Webhook delivery completed');
        } else {
          workerLogger.warn(fields, 'Webhook delivery requires attention');
        }
      },
    });
    let consecutiveFailures = 0;

    if (environment.WORKER_METRICS_ENABLED) {
      metricsServer = await startWorkerMetricsServer(
        environment.WORKER_METRICS_HOST,
        environment.WORKER_METRICS_PORT,
        metrics.registry,
        workerLogger,
      );
    }

    workerLogger.info(
      {
        metricsHost: environment.WORKER_METRICS_HOST,
        metricsEnabled: environment.WORKER_METRICS_ENABLED,
        metricsPort: environment.WORKER_METRICS_PORT,
        pollIntervalMs: environment.WORKER_POLL_INTERVAL_MS,
        concurrency: environment.WEBHOOK_CONCURRENCY,
      },
      'Webhook worker started',
    );

    while (!shutdown.signal.aborted) {
      const startedAt = performance.now();

      try {
        const result = await dispatcher.runOnce(shutdown.signal);

        consecutiveFailures = 0;
        const outcome = 'success';

        metrics.iterations.labels(outcome).inc();
        metrics.iterationDuration.labels(outcome).observe((performance.now() - startedAt) / 1_000);
        metrics.lastSuccessfulIteration.set(Date.now() / 1_000);

        if (result.eventsDispatched > 0 || result.deliveriesClaimed > 0) {
          workerLogger.info(result, 'Webhook batch processed');
        }
      } catch (error) {
        if (shutdown.signal.aborted) {
          break;
        }

        consecutiveFailures += 1;
        metrics.iterations.labels('error').inc();
        metrics.iterationDuration.labels('error').observe((performance.now() - startedAt) / 1_000);
        const backoffCeiling = Math.min(
          environment.WORKER_ERROR_BACKOFF_MAX_MS,
          environment.WORKER_POLL_INTERVAL_MS * 2 ** Math.min(consecutiveFailures - 1, 16),
        );
        const retryInMs = Math.floor(backoffCeiling * (0.5 + Math.random() * 0.5));

        workerLogger.error(
          { err: error, consecutiveFailures, retryInMs },
          'Webhook dispatch iteration failed',
        );

        try {
          await delay(retryInMs, undefined, { signal: shutdown.signal });
        } catch (delayError) {
          if (!(delayError instanceof Error) || delayError.name !== 'AbortError') {
            throw delayError;
          }
        }

        continue;
      }

      try {
        await delay(environment.WORKER_POLL_INTERVAL_MS, undefined, {
          signal: shutdown.signal,
        });
      } catch (error) {
        if (!(error instanceof Error) || error.name !== 'AbortError') {
          throw error;
        }
      }
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);

    try {
      await closeMetricsServer(metricsServer);
    } catch (error) {
      workerLogger.error({ err: error }, 'Worker metrics server shutdown failed');
      process.exitCode = 1;
    }

    try {
      await prisma.$disconnect();
    } catch (error) {
      workerLogger.error({ err: error }, 'Worker database shutdown failed');
      process.exitCode = 1;
    }

    workerLogger.info('Webhook worker stopped');
  }
}

await main().catch((error: unknown) => {
  logger.fatal({ err: error }, 'Webhook worker failed to start or stopped unexpectedly');
  process.exitCode = 1;
});
