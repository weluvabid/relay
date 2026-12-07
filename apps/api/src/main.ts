import * as z from 'zod';

import { createDefaultAdapters } from '@relay/adapter-catalog';
import {
  createRelayLogger,
  RELAY_FASTIFY_REDACTION_PATHS,
  RELAY_REDACTION_CENSOR,
} from '@relay/observability';
import { RelayApplication } from '@relay/application';
import {
  PostgresBoardRegistry,
  PostgresIngestionStore,
  PostgresWebhookStore,
  createPrismaClient,
} from '@relay/persistence';

import { createApiServer } from './server.ts';
import { isLoopbackHost } from './auth.ts';

const EnvironmentSchema = z.object({
  HOST: z.string().min(1).default('127.0.0.1'),
  API_AUTH_TOKEN: z.string().trim().min(32).optional(),
  WEBHOOK_SECRET_ENCRYPTION_KEY: z.string().trim().min(43),
  RELAY_SEARCH_CURSOR_SECRET: z.string().trim().min(32),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

const logger = createRelayLogger('api', {
  level: process.env.LOG_LEVEL ?? 'info',
});

async function main(): Promise<void> {
  const environment = EnvironmentSchema.parse(process.env);

  if (!isLoopbackHost(environment.HOST) && environment.API_AUTH_TOKEN === undefined) {
    throw new Error(
      'API_AUTH_TOKEN (at least 32 characters) is required when API HOST is not loopback',
    );
  }

  const adapters = createDefaultAdapters();
  const prisma = createPrismaClient();
  let server: ReturnType<typeof createApiServer> | undefined;

  try {
    await prisma.$connect();

    const boardRegistry = new PostgresBoardRegistry(prisma);
    const ingestionStore = new PostgresIngestionStore(prisma, {
      searchCursorSecret: environment.RELAY_SEARCH_CURSOR_SECRET,
    });
    const webhookStore = new PostgresWebhookStore(
      prisma,
      environment.WEBHOOK_SECRET_ENCRYPTION_KEY,
    );
    const application = new RelayApplication({
      adapters,
      boardRegistry,
      ingestionStore,
      webhookStore,
    });

    server = createApiServer(application, {
      ...(environment.API_AUTH_TOKEN === undefined
        ? {}
        : { authToken: environment.API_AUTH_TOKEN }),
      logger: {
        level: environment.LOG_LEVEL,
        redact: { paths: [...RELAY_FASTIFY_REDACTION_PATHS], censor: RELAY_REDACTION_CENSOR },
      },
      readinessCheck: async () => {
        await prisma.$queryRaw`SELECT 1`;
      },
    });

    server.addHook('onClose', async () => {
      await prisma.$disconnect();
    });

    await server.listen({ host: environment.HOST, port: environment.PORT });
    server.log.info({ host: environment.HOST, port: environment.PORT }, 'Relay API started');

    let shuttingDown = false;
    const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
      if (shuttingDown) {
        return;
      }

      shuttingDown = true;
      server?.log.info({ signal }, 'Shutting down Relay API');

      try {
        await server?.close();
      } catch (error) {
        server?.log.error({ err: error }, 'Relay API shutdown failed');
        process.exitCode = 1;
      }
    };

    process.once('SIGINT', async () => {
      await shutdown('SIGINT');
    });
    process.once('SIGTERM', async () => {
      await shutdown('SIGTERM');
    });
  } catch (error) {
    if (server !== undefined) {
      await server.close().catch((closeError: unknown) => {
        logger.error({ err: closeError }, 'Relay API cleanup after startup failure failed');
      });
    } else {
      await prisma.$disconnect().catch((disconnectError: unknown) => {
        logger.error({ err: disconnectError }, 'Database cleanup after startup failure failed');
      });
    }

    throw error;
  }
}

await main().catch((error: unknown) => {
  logger.fatal({ err: error }, 'Relay API failed to start or stopped unexpectedly');
  process.exitCode = 1;
});
