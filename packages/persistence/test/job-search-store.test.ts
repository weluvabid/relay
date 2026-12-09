import assert from 'node:assert/strict';
import test from 'node:test';

import type { PrismaClient } from '../generated/prisma/client.ts';
import { PostgresJobSearchStore } from '../src/job-search-store.ts';

await test('job search uses a bounded interactive transaction timeout', async () => {
  let capturedOptions: { readonly maxWait?: number; readonly timeout?: number } | undefined;

  const prisma = {
    $transaction: async (
      callback: (transaction: never) => Promise<unknown>,
      options?: { readonly maxWait?: number; readonly timeout?: number },
    ) => {
      capturedOptions = options;

      return callback({
        $queryRaw: async () => [],
      } as never);
    },
  } as unknown as PrismaClient;

  const store = new PostgresJobSearchStore(prisma);

  await store.searchJobs({ query: 'frontend', limit: 20 });

  assert.deepEqual(capturedOptions, {
    maxWait: 5_000,
    timeout: 20_000,
  });
});
