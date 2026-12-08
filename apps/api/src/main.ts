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
  parseWebhookSecretPreviousKeys,
} from '@relay/persistence';

import { createApiServer } from './server.ts';
import { resolveApiAuthToken } from './auth.ts';
import { closeWithDeadline } from './lifecycle.ts';

const EnvironmentSchema = z.object({
  HOST: z.string().min(1).default('127.0.0.1'),
  API_AUTH_TOKEN: z.string().trim().min(32).optional(),
  API_AUTH_MODE: z.enum(['auto', 'disabled']).default('auto'),
  WEBHOOK_SECRET_ENCRYPTION_KEY: z.string().trim().min(43),
  WEBHOOK_SECRET_ENCRYPTION_KEY_ID: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,64}$/u)
    .default('primary'),
  WEBHOOK_SECRET_ENCRYPTION_PREVIOUS_KEYS: z.string().default(''),
  API_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(30_000).default(30_000),
  RELAY_SEARCH_CURSOR_SECRET: z.string().trim().min(32),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

const logger = createRelayLogger('api', {
  level: process.env.LOG_LEVEL ?? 'info',
});

async function main(): Promise<void> {
  const environment = EnvironmentSchema.parse(process.env);

  const apiAuthToken = resolveApiAuthToken(
    environment.HOST,
    environment.API_AUTH_MODE,
    environment.API_AUTH_TOKEN,
  );

  const adapters = createDefaultAdapters();
  const prisma = createPrismaClient();
  let server: ReturnType<typeof createApiServer> | undefined;

  try {
    await prisma.$connect();

    const boardRegistry = new PostgresBoardRegistry(prisma, {
      processRole: 'api',
      onTransactionDiagnostic: (event) => {
        if (event.phase === 'recovered') {
          logger.info(event, 'Database transaction recovered after retry');
        } else {
          logger.warn(event, 'Database transaction conflict');
        }
      },
    });
    const ingestionStore = new PostgresIngestionStore(prisma, {
      searchCursorSecret: environment.RELAY_SEARCH_CURSOR_SECRET,
    });
    const webhookStore = new PostgresWebhookStore(
      prisma,
      environment.WEBHOOK_SECRET_ENCRYPTION_KEY,
      {
        activeKeyId: environment.WEBHOOK_SECRET_ENCRYPTION_KEY_ID,
        previousKeys: parseWebhookSecretPreviousKeys(
          environment.WEBHOOK_SECRET_ENCRYPTION_PREVIOUS_KEYS,
        ),
      },
    );
    const application = new RelayApplication({
      adapters,
      boardRegistry,
      ingestionStore,
      webhookStore,
    });

    server = createApiServer(application, {
      ...(apiAuthToken === undefined ? {} : { authToken: apiAuthToken }),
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
        const activeServer = server;

        if (activeServer !== undefined) {
          await closeWithDeadline(
            () => activeServer.close(),
            environment.API_SHUTDOWN_TIMEOUT_MS,
            () => {
              logger.fatal(
                { timeoutMs: environment.API_SHUTDOWN_TIMEOUT_MS },
                'API shutdown deadline exceeded; terminating process',
              );
              process.exit(1);
            },
          );
        }
      } catch (error) {
        server?.log.error({ err: error }, 'Relay API shutdown failed');
        process.exit(1);
      }
    };

    process.once('SIGINT', async () => {
      await shutdown('SIGINT');
    });
    process.once('SIGTERM', async () => {
      await shutdown('SIGTERM');
    });
  } catch (error) {
    const activeServer = server;

    if (activeServer !== undefined) {
      await closeWithDeadline(
        () => activeServer.close(),
        environment.API_SHUTDOWN_TIMEOUT_MS,
        () => {
          logger.fatal('API startup cleanup exceeded its shutdown deadline');
          process.exit(1);
        },
      ).catch((closeError: unknown) => {
        logger.error({ err: closeError }, 'Relay API cleanup after startup failure failed');
        process.exit(1);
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
