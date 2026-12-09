import assert from 'node:assert/strict';
import test from 'node:test';

import { AdapterError } from '@relay/adapter-sdk';
import type {
  ATSAdapter,
  AdapterExecutionContext,
  AdapterPage,
  BoardConfig,
  BoardInput,
  BoardVerification,
} from '@relay/adapter-sdk';
import { InMemoryBoardRegistry } from '@relay/discovery';
import type { DiscoveryCandidate } from '@relay/discovery';
import type { ATSProvider, JobDraft } from '@relay/domain';
import { InMemoryIngestionStore } from '@relay/ingestion';

import { RelayApplication } from '../src/index.ts';

const timestamp = '2026-12-06T12:00:00.000Z';

function createJob(provider: ATSProvider, boardId: string, externalId: string): JobDraft {
  const url = `https://${boardId}.example/jobs/${externalId}`;

  return {
    source: { provider, boardId, externalId, canonicalUrl: url },
    title: `Job ${externalId}`,
    employmentType: 'UNKNOWN',
    locations: [],
    applicationUrl: url,
  };
}

function createAdapter(provider: ATSProvider, jobs: readonly JobDraft[] = []): ATSAdapter {
  return {
    provider,
    capabilities: {
      access: 'public',
      pagination: 'none',
      supportsBoardVerification: true,
    },
    async verifyBoard(board: BoardInput): Promise<BoardVerification> {
      return {
        provider,
        boardId: board.boardId,
        status: 'verified',
        checkedAt: timestamp,
        jobCount: jobs.length,
      };
    },
    async fetchJobs(
      board: BoardConfig,
      _cursor: string | undefined,
      _context: AdapterExecutionContext,
    ): Promise<AdapterPage> {
      return {
        jobs: jobs.filter(
          (job) => job.source.provider === board.provider && job.source.boardId === board.boardId,
        ),
      };
    },
  };
}

function createApplication(adapters: readonly ATSAdapter[] = [createAdapter('ashby')]) {
  const boardRegistry = new InMemoryBoardRegistry();
  const ingestionStore = new InMemoryIngestionStore();
  const application = new RelayApplication({
    adapters,
    boardRegistry,
    ingestionStore,
  });

  return { application, boardRegistry, ingestionStore };
}

await test('board application discovers, imports, verifies and queries boards', async () => {
  const { application } = createApplication([createAdapter('ashby')]);

  const discovered = await application.boards.discoverUrl(
    'https://jobs.ashbyhq.com/acme/senior-engineer',
    { companyName: 'Acme' },
  );

  assert.equal(discovered?.provider, 'ashby');
  assert.equal(discovered?.boardId, 'acme');
  assert.equal(discovered?.status, 'candidate');
  assert.equal(discovered?.companyName, 'Acme');

  const verified = await application.boards.verifyBoard('ashby', 'acme', {
    signal: new AbortController().signal,
  });

  assert.equal(verified.status, 'verified');
  assert.equal(verified.lastVerificationStatus, 'verified');

  const listed = await application.boards.listBoards({ status: 'verified' });

  assert.equal(listed.length, 1);
  assert.equal((await application.boards.getBoard('ashby', 'acme'))?.status, 'verified');

  const imported: DiscoveryCandidate = {
    provider: 'greenhouse',
    boardId: 'globex',
    sourceUrl: 'https://boards.greenhouse.io/globex',
    source: 'import',
    discoveredAt: timestamp,
  };
  const importedBoards = await application.boards.importCandidates([imported]);

  assert.equal(importedBoards.length, 1);
  assert.equal(importedBoards[0]?.provider, 'greenhouse');
  assert.equal(await application.boards.discoverUrl('https://careers.example.com/jobs'), undefined);
  assert.deepEqual(await application.boards.getWorkspaceStats(), {
    totalBoards: 2,
    verifiedBoards: 1,
    indexedJobs: 0,
  });
  assert.deepEqual(
    (await application.boards.listBoards({ order: 'provider' })).map((board) => board.provider),
    ['ashby', 'greenhouse'],
  );
});

await test('board verification fails explicitly when the provider adapter is not registered', async () => {
  const { application } = createApplication([createAdapter('ashby')]);

  await application.boards.discoverUrl('https://boards.greenhouse.io/acme');

  await assert.rejects(
    application.boards.verifyBoard('greenhouse', 'acme', {
      signal: new AbortController().signal,
    }),
    (error: unknown) =>
      error instanceof AdapterError &&
      error.code === 'UNSUPPORTED_OPERATION' &&
      error.provider === 'greenhouse',
  );
});

await test('application composition rejects duplicate provider adapters', () => {
  assert.throws(
    () => createApplication([createAdapter('ashby'), createAdapter('ashby')]),
    /Duplicate adapter registration for ashby/u,
  );
});

await test('job application syncs verified boards and exposes persisted run and job queries', async () => {
  const job = createJob('lever', 'acme', 'role-1');
  const { application, boardRegistry } = createApplication([createAdapter('lever', [job])]);

  await application.boards.importCandidates([
    {
      provider: 'lever',
      boardId: 'acme',
      sourceUrl: 'https://jobs.lever.co/acme',
      source: 'manual',
      discoveredAt: timestamp,
    },
    {
      provider: 'lever',
      boardId: 'candidate',
      sourceUrl: 'https://jobs.lever.co/candidate',
      source: 'manual',
      discoveredAt: timestamp,
    },
  ]);

  await boardRegistry.recordVerification('lever', 'acme', {
    provider: 'lever',
    boardId: 'acme',
    status: 'verified',
    checkedAt: timestamp,
  });

  const results = await application.jobs.syncVerifiedBoards(new AbortController().signal);

  assert.equal(results.length, 1);
  assert.equal(results[0]?.status, 'succeeded');

  const runId = results[0]?.run?.id;

  assert.ok(runId);
  assert.equal((await application.jobs.getSyncRun(runId))?.status, 'succeeded');
  assert.equal((await application.jobs.listSyncRuns({ provider: 'lever' })).length, 1);

  const storedJobs = await application.jobs.listJobs({ provider: 'lever', boardId: 'acme' });

  assert.equal(storedJobs.length, 1);
  assert.equal(storedJobs[0]?.source.externalId, 'role-1');

  const board = await application.boards.getBoard('lever', 'acme');

  assert.equal(board?.jobCount, 1);
  const lastSuccessfulSyncAt = board?.lastSuccessfulSyncAt;

  assert.ok(lastSuccessfulSyncAt);
  assert.ok(Number.isFinite(Date.parse(lastSuccessfulSyncAt)));
});

await test('job application preserves per-board results for explicit multi-board sync', async () => {
  const firstJob = createJob('ashby', 'first', 'one');
  const secondJob = createJob('ashby', 'second', 'two');
  const { application, boardRegistry } = createApplication([
    createAdapter('ashby', [firstJob, secondJob]),
  ]);

  for (const boardId of ['first', 'second']) {
    await application.boards.discoverUrl(`https://jobs.ashbyhq.com/${boardId}`);
    await boardRegistry.recordVerification('ashby', boardId, {
      provider: 'ashby',
      boardId,
      status: 'verified',
      checkedAt: timestamp,
    });
  }

  const results = await application.jobs.syncBoards(
    [
      { provider: 'ashby', boardId: 'first' },
      { provider: 'ashby', boardId: 'second' },
    ],
    new AbortController().signal,
  );

  assert.deepEqual(
    results.map(({ boardId, status }) => ({ boardId, status })),
    [
      { boardId: 'first', status: 'succeeded' },
      { boardId: 'second', status: 'succeeded' },
    ],
  );
});
