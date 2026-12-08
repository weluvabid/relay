import type { Server } from 'node:http';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import * as z from 'zod';

import { WebhookDispatcher } from '@relay/delivery';
import { createRelayLogger } from '@relay/observability';
import {
  PostgresIngestionStore,
  PostgresWebhookStore,
  createPrismaClient,
  parseWebhookSecretPreviousKeys,
} from '@relay/persistence';

import { connectWithRetry, createBoundedShutdownController } from './lifecycle.ts';
import { closeMetricsServer, createWorkerMetrics, startWorkerMetricsServer } from './metrics.ts';

const EnvironmentSchema = z.object({
  WORKER_ID: z.string().trim().min(1).default(`${hostname()}-${process.pid}`),
  WEBHOOK_SECRET_ENCRYPTION_KEY: z.string().trim().min(43),
  WEBHOOK_SECRET_ENCRYPTION_KEY_ID: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,64}$/u)
    .default('primary'),
  WEBHOOK_SECRET_ENCRYPTION_PREVIOUS_KEYS: z.string().default(''),
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60_000).default(1_000),
  WORKER_ERROR_BACKOFF_MAX_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
  WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  WORKER_MAINTENANCE_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(10_000)
    .max(3_600_000)
    .default(60_000),
  SYNC_RUN_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  WEBHOOK_DELIVERY_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  OUTBOX_EVENT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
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

const logger = createRelayLogger('worker', {
  level: process.env.LOG_LEVEL ?? 'info',
});

async function main(): Promise<void> {
  const environment = EnvironmentSchema.parse(process.env);
  const workerLogger = logger.child({ workerId: environment.WORKER_ID });
  const prisma = createPrismaClient();
  const shutdown = createBoundedShutdownController(
    environment.WORKER_SHUTDOWN_TIMEOUT_MS,
    () => {
      workerLogger.fatal(
        { timeoutMs: environment.WORKER_SHUTDOWN_TIMEOUT_MS },
        'Worker shutdown deadline exceeded; terminating so leases can recover',
      );
      process.exit(1);
    },
    (signal) => workerLogger.info({ signal }, 'Webhook worker shutdown requested'),
  );
  let metricsServer: Server | undefined;

  const requestShutdown = (signal: NodeJS.Signals): void => {
    shutdown.request(signal);
  };

  const onSigint = (): void => requestShutdown('SIGINT');
  const onSigterm = (): void => requestShutdown('SIGTERM');

  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    await connectWithRetry(() => prisma.$connect(), {
      signal: shutdown.signal,
      maxAttempts: 8,
      baseDelayMilliseconds: 250,
      maxDelayMilliseconds: 10_000,
    });

    const secretCipherOptions = {
      activeKeyId: environment.WEBHOOK_SECRET_ENCRYPTION_KEY_ID,
      previousKeys: parseWebhookSecretPreviousKeys(
        environment.WEBHOOK_SECRET_ENCRYPTION_PREVIOUS_KEYS,
      ),
    };
    const store = new PostgresWebhookStore(
      prisma,
      environment.WEBHOOK_SECRET_ENCRYPTION_KEY,
      secretCipherOptions,
    );
    const ingestionStore = new PostgresIngestionStore(prisma);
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
        const now = Date.now() / 1_000;

        metrics.deliveries.labels(outcome).inc();
        metrics.deliveryDuration.labels(outcome).observe(durationMilliseconds / 1_000);
        metrics.lastProgressAt.set(now);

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
    let lastMaintenanceAt = 0;
    let secretRotationInProgress = false;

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
        shutdownTimeoutMs: environment.WORKER_SHUTDOWN_TIMEOUT_MS,
      },
      'Webhook worker started',
    );

    while (!shutdown.signal.aborted) {
      const startedAt = performance.now();
      const startedAtSeconds = Date.now() / 1_000;

      metrics.iterationInProgress.set(1);
      metrics.iterationStartedAt.set(startedAtSeconds);
      metrics.lastProgressAt.set(startedAtSeconds);

      try {
        const result = await dispatcher.runOnce(shutdown.signal);

        const now = Date.now();

        if (now - lastMaintenanceAt >= environment.WORKER_MAINTENANCE_INTERVAL_MS) {
          const syncRetentionBefore = new Date(
            now - environment.SYNC_RUN_RETENTION_DAYS * 86_400_000,
          ).toISOString();
          const deliveryRetentionBefore = new Date(
            now - environment.WEBHOOK_DELIVERY_RETENTION_DAYS * 86_400_000,
          ).toISOString();
          const eventRetentionBefore = new Date(
            now - environment.OUTBOX_EVENT_RETENTION_DAYS * 86_400_000,
          ).toISOString();
          const [deletedRuns, webhookHistory, rotatedSecrets] = await Promise.all([
            ingestionStore.pruneRuns({ olderThan: syncRetentionBefore, limit: 500 }),
            store.pruneHistory({
              deliveriesBefore: deliveryRetentionBefore,
              eventsBefore: eventRetentionBefore,
              limit: 500,
            }),
            store.rotateStoredSecrets(500),
          ]);

          const remainingSecrets = await store.countSecretsNeedingRotation();

          lastMaintenanceAt = now;
          const rotationWasPending = secretRotationInProgress;

          secretRotationInProgress = remainingSecrets > 0;

          if (remainingSecrets === 0 && (rotationWasPending || rotatedSecrets > 0)) {
            workerLogger.info('Webhook secret key rotation completed');
          }

          if (
            deletedRuns > 0 ||
            webhookHistory.deliveriesDeleted > 0 ||
            webhookHistory.eventsDeleted > 0 ||
            rotatedSecrets > 0 ||
            remainingSecrets > 0
          ) {
            workerLogger.info(
              { deletedRuns, rotatedSecrets, remainingSecrets, ...webhookHistory },
              'Relay retention and key rotation maintenance completed',
            );
          }
        }

        consecutiveFailures = 0;
        metrics.consecutiveFailures.set(0);
        metrics.iterations.labels('success').inc();
        metrics.iterationDuration
          .labels('success')
          .observe((performance.now() - startedAt) / 1_000);
        metrics.lastSuccessfulIteration.set(Date.now() / 1_000);

        if (result.eventsDispatched > 0 || result.deliveriesClaimed > 0) {
          workerLogger.info(result, 'Webhook batch processed');
          continue;
        }
      } catch (error) {
        if (shutdown.signal.aborted) {
          if (!(error instanceof Error) || error.name !== 'AbortError') {
            consecutiveFailures += 1;
            metrics.consecutiveFailures.set(consecutiveFailures);
            metrics.iterations.labels('error').inc();
            metrics.iterationDuration
              .labels('error')
              .observe((performance.now() - startedAt) / 1_000);
            workerLogger.error(
              { err: error, consecutiveFailures },
              'Webhook dispatch could not persist all outcomes during shutdown',
            );
          }

          break;
        }

        consecutiveFailures += 1;
        metrics.consecutiveFailures.set(consecutiveFailures);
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

        metrics.iterationInProgress.set(0);
        metrics.lastProgressAt.set(Date.now() / 1_000);

        try {
          await delay(retryInMs, undefined, { signal: shutdown.signal });
        } catch (delayError) {
          if (!(delayError instanceof Error) || delayError.name !== 'AbortError') {
            throw delayError;
          }
        }

        continue;
      } finally {
        metrics.iterationInProgress.set(0);
        metrics.lastProgressAt.set(Date.now() / 1_000);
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
    shutdown.armDeadline();

    const cleanupResults = await Promise.allSettled([
      closeMetricsServer(metricsServer),
      prisma.$disconnect(),
    ]);

    for (const result of cleanupResults) {
      if (result.status === 'rejected') {
        workerLogger.error({ err: result.reason }, 'Worker shutdown cleanup failed');
        process.exitCode = 1;
      }
    }

    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    shutdown.dispose();

    workerLogger.info('Webhook worker stopped');
  }
}

await main().catch((error: unknown) => {
  if (error instanceof Error && error.name === 'AbortError') {
    logger.info('Webhook worker startup or dispatch cancelled during shutdown');

    return;
  }

  logger.fatal({ err: error }, 'Webhook worker failed to start or stopped unexpectedly');
  process.exitCode = 1;
});
