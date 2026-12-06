import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import type { ATSProvider, JobDraft } from '@relay/domain';

import { PostgresBoardRegistry, PostgresIngestionStore, createPrismaClient } from '../src/index.ts';

const databaseUrl = process.env.RELAY_TEST_DATABASE_URL;

await test(
  'PostgreSQL persistence preserves page idempotency and partial-sync data',
  { skip: databaseUrl === undefined || databaseUrl.trim().length === 0 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const registry = new PostgresBoardRegistry(prisma);
    const store = new PostgresIngestionStore(prisma);
    const provider: ATSProvider = 'lever';
    const boardId = `relay-test-${randomUUID()}`;
    const timestamp = new Date().toISOString();

    const makeJob = (externalId: string): JobDraft => {
      const url = `https://${boardId}.example/jobs/${externalId}`;

      return {
        source: { provider, boardId, externalId, canonicalUrl: url },
        title: `Job ${externalId}`,
        employmentType: 'UNKNOWN',
        locations: [],
        applicationUrl: url,
      };
    };

    try {
      await registry.upsertCandidate({
        provider,
        boardId,
        sourceUrl: `https://${boardId}.example/careers`,
        source: 'manual',
        discoveredAt: timestamp,
      });

      await registry.recordVerification(provider, boardId, {
        provider,
        boardId,
        status: 'verified',
        checkedAt: timestamp,
      });

      const run = await store.createRun({ provider, boardId, startedAt: timestamp });
      const firstJob = makeJob('one');
      const secondJob = makeJob('two');

      const firstPage = await store.commitPage(run.id, {
        jobs: [firstJob],
        nextCursor: 'page-2',
        committedAt: timestamp,
      });
      const replayedPage = await store.commitPage(run.id, {
        jobs: [firstJob],
        nextCursor: 'page-2',
        committedAt: timestamp,
      });

      assert.equal(replayedPage.pagesFetched, firstPage.pagesFetched);
      assert.equal(replayedPage.jobsFetched, firstPage.jobsFetched);

      const completedPage = await store.commitPage(run.id, {
        cursor: 'page-2',
        jobs: [firstJob, secondJob],
        committedAt: timestamp,
      });

      assert.equal(completedPage.pagesFetched, 2);
      assert.equal(completedPage.jobsFetched, 3);
      assert.equal(completedPage.uniqueJobsFetched, 2);

      const succeeded = await store.finishRun(run.id, {
        status: 'succeeded',
        completedAt: timestamp,
      });

      assert.equal(succeeded.status, 'succeeded');
      assert.equal((await store.listJobs({ provider, boardId })).length, 2);

      const failedRun = await store.createRun({ provider, boardId, startedAt: timestamp });

      await store.commitPage(failedRun.id, {
        jobs: [makeJob('partial')],
        committedAt: timestamp,
      });

      await store.finishRun(failedRun.id, {
        status: 'failed',
        completedAt: timestamp,
        failure: { code: 'UPSTREAM_UNAVAILABLE', message: 'Provider unavailable', retryable: true },
      });

      assert.equal((await store.listJobs({ provider, boardId })).length, 3);
    } finally {
      try {
        await prisma.syncRun.deleteMany({ where: { provider, boardId } });
        await prisma.job.deleteMany({ where: { provider, boardId } });
        await prisma.board.deleteMany({ where: { provider, boardId } });
      } finally {
        await prisma.$disconnect();
      }
    }
  },
);
