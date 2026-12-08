import { PrismaPg } from '@prisma/adapter-pg';
import * as z from 'zod';

import { PrismaClient } from '../generated/prisma/client.ts';

export type RelayPrismaClient = PrismaClient;

const DatabasePoolMaxSchema = z.coerce.number().int().min(1).max(100).default(5);

export function createPrismaClient(
  connectionString: string | undefined = process.env.DATABASE_URL,
  options: { readonly maxConnections?: number; readonly allowExitOnIdle?: boolean } = {},
): PrismaClient {
  if (connectionString === undefined || connectionString.trim().length === 0) {
    throw new Error('DATABASE_URL must be configured before creating the Prisma client');
  }

  const maxConnections = DatabasePoolMaxSchema.parse(
    options.maxConnections ?? process.env.DATABASE_POOL_MAX,
  );
  const adapter = new PrismaPg({
    connectionString,
    max: maxConnections,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
    allowExitOnIdle: options.allowExitOnIdle ?? false,
  });

  return new PrismaClient({ adapter });
}
