import * as z from 'zod';

import { createAshbyAdapter } from '@relay/adapter-ashby';
import { createGreenhouseAdapter } from '@relay/adapter-greenhouse';
import { createLeverAdapter } from '@relay/adapter-lever';
import { createPinpointAdapter } from '@relay/adapter-pinpoint';
import { createRecruiteeAdapter } from '@relay/adapter-recruitee';
import { createSmartRecruitersAdapter } from '@relay/adapter-smartrecruiters';
import { createTeamtailorAdapter } from '@relay/adapter-teamtailor';
import { createWorkableAdapter } from '@relay/adapter-workable';
import { createWorkdayAdapter } from '@relay/adapter-workday';
import { RelayApplication } from '@relay/application';
import {
  PostgresBoardRegistry,
  PostgresIngestionStore,
  PostgresWebhookStore,
  createPrismaClient,
} from '@relay/persistence';

import { createApiServer } from './server.ts';

const EnvironmentSchema = z.object({
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
});

async function main(): Promise<void> {
  const environment = EnvironmentSchema.parse(process.env);
  const prisma = createPrismaClient();

  await prisma.$connect();

  const boardRegistry = new PostgresBoardRegistry(prisma);
  const ingestionStore = new PostgresIngestionStore(prisma);
  const webhookStore = new PostgresWebhookStore(prisma);
  const application = new RelayApplication({
    adapters: [
      createAshbyAdapter(),
      createGreenhouseAdapter(),
      createLeverAdapter(),
      createWorkdayAdapter(),
      createSmartRecruitersAdapter(),
      createWorkableAdapter(),
      createRecruiteeAdapter(),
      createTeamtailorAdapter(),
      createPinpointAdapter(),
    ],
    boardRegistry,
    ingestionStore,
    webhookStore,
  });
  const server = createApiServer(application);

  server.addHook('onClose', async () => {
    await prisma.$disconnect();
  });

  try {
    await server.listen({ host: environment.HOST, port: environment.PORT });
  } catch (error) {
    server.log.error(error);
    await server.close();
    throw error;
  }

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    server.log.info({ signal }, 'Shutting down Relay API');

    try {
      await server.close();
    } catch (error) {
      server.log.error(error, 'Relay API shutdown failed');
      process.exitCode = 1;
    }
  };

  process.once('SIGINT', async () => {
    await shutdown('SIGINT');
  });
  process.once('SIGTERM', async () => {
    await shutdown('SIGTERM');
  });
}

await main();
