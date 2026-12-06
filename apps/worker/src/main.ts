import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import * as z from 'zod';

import { WebhookDispatcher } from '@relay/delivery';
import { PostgresWebhookStore, createPrismaClient } from '@relay/persistence';

const EnvironmentSchema = z.object({
  WORKER_ID: z.string().trim().min(1).default(`${hostname()}-${process.pid}`),
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60_000).default(1_000),
  WEBHOOK_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),
  WEBHOOK_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(8),
});

async function main(): Promise<void> {
  const environment = EnvironmentSchema.parse(process.env);
  const prisma = createPrismaClient();
  const store = new PostgresWebhookStore(prisma);
  const dispatcher = new WebhookDispatcher(store, {
    workerId: environment.WORKER_ID,
    batchSize: environment.WEBHOOK_BATCH_SIZE,
    concurrency: environment.WEBHOOK_CONCURRENCY,
  });
  const shutdown = new AbortController();

  process.once('SIGINT', () => shutdown.abort());
  process.once('SIGTERM', () => shutdown.abort());

  try {
    await prisma.$connect();

    while (!shutdown.signal.aborted) {
      try {
        const result = await dispatcher.runOnce();

        if (result.eventsDispatched > 0 || result.deliveriesClaimed > 0) {
          process.stdout.write(
            `${JSON.stringify({ level: 'info', message: 'Webhook batch processed', ...result })}\n`,
          );
        }
      } catch (error) {
        process.stderr.write(
          `${JSON.stringify({
            level: 'error',
            message: 'Webhook dispatch iteration failed',
            error: error instanceof Error ? error.message : String(error),
          })}\n`,
        );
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
    await prisma.$disconnect();
  }
}

await main();
