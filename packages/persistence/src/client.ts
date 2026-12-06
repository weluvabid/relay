import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../generated/prisma/client.ts';

export type RelayPrismaClient = PrismaClient;

export function createPrismaClient(
  connectionString: string | undefined = process.env.DATABASE_URL,
): PrismaClient {
  if (connectionString === undefined || connectionString.trim().length === 0) {
    throw new Error('DATABASE_URL must be configured before creating the Prisma client');
  }

  const adapter = new PrismaPg({
    connectionString,
    max: 5,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
  });

  return new PrismaClient({ adapter });
}
