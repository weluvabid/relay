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
import { InMemoryBoardRegistry, parseCareerBoardUrl } from '@relay/discovery';
import type { ATSProvider, JobDraft } from '@relay/domain';

import { IngestionService, InMemoryIngestionStore } from '../src/index.ts';

const timestamp = '2026-12-06T12:00:00.000Z';
const signal = new AbortController().signal;

function job(provider: ATSProvider, boardId: string, externalId: string): JobDraft {
  const url = `https://${boardId}.example/jobs/${externalId}`;

  return {
    source: {
      provider,
      boardId,
      externalId,
      canonicalUrl: url,
    },
    title: `Job ${externalId}`,
    employmentType: 'UNKNOWN',
    locations: [],
    applicationUrl: url,
  };
}

function adapter(
  provider: ATSProvider,
  fetchJobs: (
    board: BoardConfig,
    cursor: string | undefined,
    context: AdapterExecutionContext,
  ) => Promise<AdapterPage>,
): ATSAdapter {
  return {
    provider,
    capabilities: {
      access: 'public',
      pagination: 'cursor',
      supportsBoardVerification: true,
    },
    verifyBoard: async (board: BoardInput): Promise<BoardVerification> => ({
      provider,
      boardId: board.boardId,
      status: 'verified',
      checkedAt: timestamp,
      jobCount: 0,
    }),
    fetchJobs,
  };
}

async function verifiedBoard(
  registry: InMemoryBoardRegistry,
  provider: ATSProvider,
  boardId: string,
): Promise<void> {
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
    jobCount: 0,
  });
}

function createService(
  adapters: readonly ATSAdapter[],
  registry: InMemoryBoardRegistry,
  store: InMemoryIngestionStore,
  options: ConstructorParameters<typeof IngestionService>[0]['options'] = {},
  overrides: Partial<
    Pick<ConstructorParameters<typeof IngestionService>[0], 'now' | 'random' | 'sleep'>
  > = {},
): IngestionService {
  return new IngestionService({
    adapters,
    registry,
    store,
    options,
    now: () => new Date(timestamp),
    random: () => 0,
    sleep: async () => undefined,
    ...overrides,
  });
}

await test('Workday adapter receives provider ID while jobs persist under tenant-scoped identity', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();
  const candidate = parseCareerBoardUrl(
    'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite',
  );

  assert.ok(candidate);

  const board = await registry.upsertCandidate(candidate);

  await registry.recordVerification('workday', board.boardId, {
    provider: 'workday',
    boardId: board.boardId,
    status: 'verified',
    checkedAt: timestamp,
    jobCount: 1,
  });

  let adapterBoardId: string | undefined;
  let adapterCareerSiteUrl: string | undefined;
  const workday = adapter('workday', async (input) => {
    adapterBoardId = input.boardId;
    adapterCareerSiteUrl = input.careerSiteUrl;

    return { jobs: [job('workday', input.boardId, 'job-1')] };
  });
  const service = createService([workday], registry, store);
  const result = await service.syncBoard({ provider: 'workday', boardId: board.boardId }, signal);
  const storedJobs = await store.listJobs({ provider: 'workday', boardId: board.boardId });

  assert.equal(result.status, 'succeeded');
  assert.equal(adapterBoardId, 'NVIDIAExternalCareerSite');
  assert.equal(
    adapterCareerSiteUrl,
    'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite',
  );
  assert.equal(storedJobs.length, 1);
  assert.equal(storedJobs[0]?.source.boardId, board.boardId);
});

await test('syncs all pages sequentially and records successful board state', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'lever', 'acme');

  const cursors: Array<string | undefined> = [];
  const lever = adapter('lever', async (_board, cursor) => {
    cursors.push(cursor);

    if (cursor === undefined) {
      return { jobs: [job('lever', 'acme', 'one')], nextCursor: 'page-2' };
    }

    assert.equal(cursor, 'page-2');

    return { jobs: [job('lever', 'acme', 'two')] };
  });

  const service = createService([lever], registry, store);
  const result = await service.syncBoard({ provider: 'lever', boardId: 'acme' }, signal);

  assert.equal(result.status, 'succeeded');
  assert.equal(result.run?.status, 'succeeded');
  assert.equal(result.run?.pagesFetched, 2);
  assert.equal(result.run?.jobsFetched, 2);
  assert.equal(result.run?.nextCursor, undefined);
  assert.deepEqual(cursors, [undefined, 'page-2']);
  assert.equal((await store.listJobs({ provider: 'lever', boardId: 'acme' })).length, 2);

  const board = await registry.get('lever', 'acme');

  assert.equal(board?.lastSuccessfulSyncAt, timestamp);
  assert.equal(board?.jobCount, 2);
});

await test('shared store prevents duplicate board syncs across service instances', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'lever', 'shared-board');

  let releaseFetch: (() => void) | undefined;
  let fetchStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    fetchStarted = resolve;
  });
  const blockedFetch = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  const lever = adapter('lever', async () => {
    fetchStarted?.();
    await blockedFetch;

    return { jobs: [job('lever', 'shared-board', 'one')] };
  });
  const firstService = createService([lever], registry, store);
  const secondService = createService([lever], registry, store);
  const firstSync = firstService.syncBoard({ provider: 'lever', boardId: 'shared-board' }, signal);

  await started;
  const competing = await secondService.syncBoard(
    { provider: 'lever', boardId: 'shared-board' },
    signal,
  );

  assert.equal(competing.status, 'failed');
  assert.equal(competing.failure?.code, 'SYNC_ALREADY_RUNNING');
  releaseFetch?.();
  assert.equal((await firstSync).status, 'succeeded');
});

await test('successful sync reconciles missing jobs while failed sync preserves them', async () => {
  const store = new InMemoryIngestionStore();
  const firstRun = await store.createRun({
    provider: 'lever',
    boardId: 'lifecycle',
    startedAt: timestamp,
  });

  await store.commitPage(firstRun.id, {
    leaseGeneration: firstRun.leaseGeneration,
    jobs: [job('lever', 'lifecycle', 'one'), job('lever', 'lifecycle', 'two')],
    committedAt: timestamp,
  });
  await store.finishRun(firstRun.id, {
    leaseGeneration: firstRun.leaseGeneration,
    status: 'succeeded',
    completedAt: timestamp,
  });
  assert.equal((await store.listJobs({ boardId: 'lifecycle' })).length, 2);

  const failedRun = await store.createRun({
    provider: 'lever',
    boardId: 'lifecycle',
    startedAt: timestamp,
  });

  await store.commitPage(failedRun.id, {
    leaseGeneration: failedRun.leaseGeneration,
    jobs: [job('lever', 'lifecycle', 'one')],
    committedAt: timestamp,
  });
  await store.finishRun(failedRun.id, {
    leaseGeneration: failedRun.leaseGeneration,
    status: 'failed',
    completedAt: timestamp,
    failure: { code: 'UPSTREAM_UNAVAILABLE', message: 'Provider unavailable', retryable: true },
  });
  assert.equal((await store.listJobs({ boardId: 'lifecycle' })).length, 2);

  const successfulRun = await store.createRun({
    provider: 'lever',
    boardId: 'lifecycle',
    startedAt: timestamp,
  });

  await store.commitPage(successfulRun.id, {
    leaseGeneration: successfulRun.leaseGeneration,
    jobs: [job('lever', 'lifecycle', 'one')],
    committedAt: timestamp,
  });
  await store.finishRun(successfulRun.id, {
    leaseGeneration: successfulRun.leaseGeneration,
    status: 'succeeded',
    completedAt: timestamp,
  });
  assert.deepEqual(
    (await store.listJobs({ boardId: 'lifecycle' })).map(({ source }) => source.externalId),
    ['one'],
  );

  const emptyRun = await store.createRun({
    provider: 'lever',
    boardId: 'lifecycle',
    startedAt: timestamp,
  });

  await store.commitPage(emptyRun.id, {
    leaseGeneration: emptyRun.leaseGeneration,
    jobs: [],
    committedAt: timestamp,
  });
  await assert.rejects(
    store.finishRun(emptyRun.id, {
      leaseGeneration: emptyRun.leaseGeneration,
      status: 'succeeded',
      completedAt: timestamp,
    }),
    /empty sync/u,
  );
  await store.finishRun(emptyRun.id, {
    leaseGeneration: emptyRun.leaseGeneration,
    status: 'failed',
    completedAt: timestamp,
    failure: {
      code: 'EMPTY_SYNC_RESULT',
      message: 'Provider returned an empty snapshot',
      retryable: true,
    },
  });
  assert.deepEqual(
    (await store.listJobs({ boardId: 'lifecycle' })).map(({ source }) => source.externalId),
    ['one'],
  );
});

await test('retries retryable provider failures with bounded attempts', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'ashby', 'acme');

  let attempts = 0;
  const delays: number[] = [];
  const ashby = adapter('ashby', async () => {
    attempts += 1;

    if (attempts < 3) {
      throw new AdapterError('ashby', 'fetch-jobs', 'RATE_LIMITED', 'Rate limited', {
        retryAfterMs: 25,
      });
    }

    return { jobs: [job('ashby', 'acme', 'one')] };
  });

  const service = createService(
    [ashby],
    registry,
    store,
    { maxAttemptsPerPage: 3 },
    {
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    },
  );

  const result = await service.syncBoard({ provider: 'ashby', boardId: 'acme' }, signal);

  assert.equal(result.status, 'succeeded');
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [25, 25]);
});

await test('does not retry non-retryable failures', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'greenhouse', 'acme');

  let attempts = 0;
  const greenhouse = adapter('greenhouse', async () => {
    attempts += 1;
    throw new AdapterError(
      'greenhouse',
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Malformed provider response',
    );
  });

  const service = createService([greenhouse], registry, store);
  const result = await service.syncBoard({ provider: 'greenhouse', boardId: 'acme' }, signal);

  assert.equal(result.status, 'failed');
  assert.equal(result.failure?.code, 'INVALID_RESPONSE');
  assert.equal(attempts, 1);
});

await test('retains committed pages after a later page fails without marking the board synced', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'lever', 'acme');

  const lever = adapter('lever', async (_board, cursor) => {
    if (cursor === undefined) {
      return { jobs: [job('lever', 'acme', 'one')], nextCursor: 'page-2' };
    }

    throw new AdapterError('lever', 'fetch-jobs', 'INVALID_RESPONSE', 'Second page failed');
  });

  const service = createService([lever], registry, store);
  const result = await service.syncBoard({ provider: 'lever', boardId: 'acme' }, signal);

  assert.equal(result.status, 'failed');
  assert.equal(result.run?.status, 'failed');
  assert.equal(result.run?.pagesFetched, 1);
  assert.equal(result.run?.jobsFetched, 1);
  assert.equal(result.run?.nextCursor, 'page-2');
  assert.equal((await store.listJobs({ provider: 'lever', boardId: 'acme' })).length, 1);

  const board = await registry.get('lever', 'acme');

  assert.equal(board?.lastSuccessfulSyncAt, undefined);
});

await test('rejects repeated pagination cursors instead of looping indefinitely', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'lever', 'acme');

  const lever = adapter('lever', async () => ({
    jobs: [job('lever', 'acme', 'one')],
    nextCursor: 'same-cursor',
  }));

  const service = createService([lever], registry, store);
  const result = await service.syncBoard({ provider: 'lever', boardId: 'acme' }, signal);

  assert.equal(result.status, 'failed');
  assert.equal(result.failure?.code, 'INVALID_PAGE');
  assert.equal(result.run?.pagesFetched, 1);
});

await test('enforces a maximum page count and preserves the checkpoint', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'lever', 'acme');

  const lever = adapter('lever', async (_board, cursor) => ({
    jobs: [job('lever', 'acme', cursor ?? 'one')],
    nextCursor: cursor === undefined ? 'page-2' : 'page-3',
  }));

  const service = createService([lever], registry, store, { maxPagesPerBoard: 1 });
  const result = await service.syncBoard({ provider: 'lever', boardId: 'acme' }, signal);

  assert.equal(result.status, 'failed');
  assert.equal(result.failure?.code, 'PAGE_LIMIT_EXCEEDED');
  assert.equal(result.run?.pagesFetched, 1);
  assert.equal(result.run?.nextCursor, 'page-2');
});

await test('syncs only verified boards when invoked as a scheduled cycle', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'ashby', 'verified-board');
  await registry.upsertCandidate({
    provider: 'ashby',
    boardId: 'candidate-board',
    sourceUrl: 'https://candidate-board.example/careers',
    source: 'manual',
    discoveredAt: timestamp,
  });

  const fetchedBoards: string[] = [];
  const ashby = adapter('ashby', async (board) => {
    fetchedBoards.push(board.boardId);

    return { jobs: [] };
  });

  const service = createService([ashby], registry, store);
  const results = await service.syncVerifiedBoards(signal);

  assert.equal(results.length, 1);
  assert.equal(results[0]?.boardId, 'verified-board');
  assert.deepEqual(fetchedBoards, ['verified-board']);
});

await test('requires a verified board before ingestion', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await registry.upsertCandidate({
    provider: 'ashby',
    boardId: 'candidate',
    sourceUrl: 'https://candidate.example/careers',
    source: 'manual',
    discoveredAt: timestamp,
  });

  const ashby = adapter('ashby', async () => ({ jobs: [] }));
  const service = createService([ashby], registry, store);
  const result = await service.syncBoard({ provider: 'ashby', boardId: 'candidate' }, signal);

  assert.equal(result.status, 'failed');
  assert.equal(result.failure?.code, 'SYNC_NOT_ALLOWED');
  assert.equal((await store.listRuns()).length, 0);
});

await test('batch sync isolates board failures and enforces per-provider concurrency', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'ashby', 'one');
  await verifiedBoard(registry, 'ashby', 'two');
  await verifiedBoard(registry, 'greenhouse', 'three');

  let activeAshby = 0;
  let maximumActiveAshby = 0;

  const ashby = adapter('ashby', async () => {
    activeAshby += 1;
    maximumActiveAshby = Math.max(maximumActiveAshby, activeAshby);
    await new Promise((resolve) => setTimeout(resolve, 5));
    activeAshby -= 1;

    return { jobs: [] };
  });

  const greenhouse = adapter('greenhouse', async () => {
    throw new AdapterError('greenhouse', 'fetch-jobs', 'BOARD_NOT_FOUND', 'Board disappeared');
  });

  const service = createService([ashby, greenhouse], registry, store, {
    maxConcurrentBoards: 3,
    maxConcurrentPerProvider: 1,
  });

  const results = await service.syncBoards(
    [
      { provider: 'ashby', boardId: 'one' },
      { provider: 'ashby', boardId: 'two' },
      { provider: 'greenhouse', boardId: 'three' },
    ],
    signal,
  );

  assert.deepEqual(
    results.map((result) => result.status),
    ['succeeded', 'succeeded', 'failed'],
  );
  assert.equal(maximumActiveAshby, 1);
  assert.equal((await store.listRuns()).length, 3);
});

await test('enforces the global board concurrency limit across providers', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'ashby', 'one');
  await verifiedBoard(registry, 'greenhouse', 'two');

  let active = 0;
  let maximumActive = 0;
  const fetch = async () => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;

    return { jobs: [] };
  };

  const service = createService(
    [adapter('ashby', fetch), adapter('greenhouse', fetch)],
    registry,
    store,
    { maxConcurrentBoards: 1, maxConcurrentPerProvider: 2 },
  );

  const results = await service.syncBoards(
    [
      { provider: 'ashby', boardId: 'one' },
      { provider: 'greenhouse', boardId: 'two' },
    ],
    signal,
  );

  assert.deepEqual(
    results.map((result) => result.status),
    ['succeeded', 'succeeded'],
  );
  assert.equal(maximumActive, 1);
});

await test('cancellation marks the run cancelled and does not update successful sync state', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'ashby', 'acme');

  const controller = new AbortController();
  const ashby = adapter('ashby', async () => {
    controller.abort();
    throw new AdapterError('ashby', 'fetch-jobs', 'ABORTED', 'Caller cancelled');
  });

  const service = createService([ashby], registry, store);
  const result = await service.syncBoard({ provider: 'ashby', boardId: 'acme' }, controller.signal);

  assert.equal(result.status, 'cancelled');
  assert.equal(result.run?.status, 'cancelled');

  const board = await registry.get('ashby', 'acme');

  assert.equal(board?.lastSuccessfulSyncAt, undefined);
});

await test('coalesces concurrent requests for the same board and cancellation scope', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'ashby', 'acme');

  let releaseFetch: (() => void) | undefined;
  let fetchCalls = 0;
  const fetchGate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  const release = releaseFetch;

  if (release === undefined) {
    throw new Error('Fetch gate was not initialized');
  }

  const ashby = adapter('ashby', async () => {
    fetchCalls += 1;
    await fetchGate;

    return { jobs: [] };
  });

  const service = createService([ashby], registry, store);
  const first = service.syncBoard({ provider: 'ashby', boardId: 'acme' }, signal);

  await new Promise((resolve) => setImmediate(resolve));

  const second = service.syncBoard({ provider: 'ashby', boardId: 'acme' }, signal);

  release();

  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(firstResult.status, 'succeeded');
  assert.equal(secondResult.status, 'succeeded');
  assert.equal(fetchCalls, 1);
  assert.equal((await store.listRuns()).length, 1);
});

await test('does not coalesce requests with different cancellation scopes', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'ashby', 'acme');

  let releaseFetch: (() => void) | undefined;
  const fetchGate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  const release = releaseFetch;

  if (release === undefined) {
    throw new Error('Fetch gate was not initialized');
  }

  const ashby = adapter('ashby', async () => {
    await fetchGate;

    return { jobs: [] };
  });

  const service = createService([ashby], registry, store);
  const first = service.syncBoard({ provider: 'ashby', boardId: 'acme' }, signal);

  await new Promise((resolve) => setImmediate(resolve));

  const second = await service.syncBoard(
    { provider: 'ashby', boardId: 'acme' },
    new AbortController().signal,
  );

  assert.equal(second.status, 'failed');
  assert.equal(second.failure?.code, 'SYNC_ALREADY_RUNNING');

  release();
  assert.equal((await first).status, 'succeeded');
});

await test('counts unique external jobs across pages rather than duplicate observations', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'lever', 'acme');

  const lever = adapter('lever', async (_board, cursor) => ({
    jobs: [job('lever', 'acme', 'same-job')],
    ...(cursor === undefined ? { nextCursor: 'page-2' } : {}),
  }));

  const service = createService([lever], registry, store);
  const result = await service.syncBoard({ provider: 'lever', boardId: 'acme' }, signal);

  assert.equal(result.status, 'succeeded');
  assert.equal(result.run?.jobsFetched, 2);
  assert.equal(result.run?.uniqueJobsFetched, 1);
  assert.equal((await store.listJobs({ provider: 'lever', boardId: 'acme' })).length, 1);

  const board = await registry.get('lever', 'acme');

  assert.equal(board?.jobCount, 1);
});

await test('rejects pagination cursors from adapters declaring no pagination', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'ashby', 'acme');

  const base = adapter('ashby', async () => ({
    jobs: [job('ashby', 'acme', 'one')],
    nextCursor: 'unexpected',
  }));
  const ashby: ATSAdapter = {
    ...base,
    capabilities: {
      ...base.capabilities,
      pagination: 'none',
    },
  };

  const service = createService([ashby], registry, store);
  const result = await service.syncBoard({ provider: 'ashby', boardId: 'acme' }, signal);

  assert.equal(result.status, 'failed');
  assert.equal(result.failure?.code, 'INVALID_PAGE');
  assert.equal(result.run?.pagesFetched, 0);
});

await test('rejects adapter pages containing jobs from another board', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'ashby', 'acme');

  const ashby = adapter('ashby', async () => ({
    jobs: [job('ashby', 'another-board', 'unexpected')],
  }));

  const service = createService([ashby], registry, store);
  const result = await service.syncBoard({ provider: 'ashby', boardId: 'acme' }, signal);

  assert.equal(result.status, 'failed');
  assert.equal(result.failure?.code, 'INVALID_PAGE');
  assert.equal(result.run?.pagesFetched, 0);
  assert.equal((await store.listJobs()).length, 0);
});

await test('stale sync runs resume from their persisted page checkpoint', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'lever', 'stale-board');
  const staleAt = new Date(Date.parse(timestamp) - 10 * 60_000).toISOString();
  const staleRun = await store.createRun({
    provider: 'lever',
    boardId: 'stale-board',
    startedAt: staleAt,
  });

  await store.commitPage(staleRun.id, {
    leaseGeneration: staleRun.leaseGeneration,
    jobs: [job('lever', 'stale-board', 'first-page-job')],
    nextCursor: 'resume-page-2',
    committedAt: staleAt,
  });

  let resumedCursor: string | undefined;
  const service = createService(
    [
      adapter('lever', async (_board, cursor) => {
        resumedCursor = cursor;

        return { jobs: [] };
      }),
    ],
    registry,
    store,
  );

  const result = await service.syncBoard({ provider: 'lever', boardId: 'stale-board' }, signal);

  assert.equal(resumedCursor, 'resume-page-2');
  assert.equal(result.status, 'succeeded');
  assert.equal(result.run?.id, staleRun.id);
  assert.equal(result.run?.pagesFetched, 2);
});

await test('stale sync resume is bounded to the requested board and retention removes terminal history', async () => {
  const store = new InMemoryIngestionStore();
  const staleRun = await store.createRun({
    provider: 'ashby',
    boardId: 'abandoned-one',
    startedAt: '2026-12-06T10:00:00.000Z',
  });
  const freshRun = await store.createRun({
    provider: 'lever',
    boardId: 'still-active',
    startedAt: '2026-12-06T11:30:00.000Z',
  });

  const resumed = await store.resumeStaleRun({
    provider: 'ashby',
    boardId: 'abandoned-one',
    staleBefore: '2026-12-06T11:00:00.000Z',
    claimedAt: timestamp,
  });

  assert.equal(resumed?.id, staleRun.id);
  assert.equal(resumed?.leaseGeneration, staleRun.leaseGeneration + 1);
  await assert.rejects(
    store.commitPage(staleRun.id, {
      leaseGeneration: staleRun.leaseGeneration,
      jobs: [],
      committedAt: timestamp,
    }),
    /lease was lost/u,
  );
  await assert.rejects(
    store.finishRun(staleRun.id, {
      leaseGeneration: staleRun.leaseGeneration,
      status: 'succeeded',
      completedAt: timestamp,
    }),
    /lease was lost/u,
  );
  assert.equal((await store.getRun(staleRun.id))?.status, 'running');
  assert.equal(
    await store.resumeStaleRun({
      provider: 'lever',
      boardId: 'still-active',
      staleBefore: '2026-12-06T11:00:00.000Z',
      claimedAt: timestamp,
    }),
    undefined,
  );
  assert.equal((await store.getRun(freshRun.id))?.status, 'running');

  const expiredRun = await store.createRun({
    provider: 'greenhouse',
    boardId: 'expired-history',
    startedAt: '2020-01-01T00:00:00.000Z',
  });
  const abandonedRun = await store.createRun({
    provider: 'greenhouse',
    boardId: 'abandoned-history',
    startedAt: '2020-01-01T00:00:00.000Z',
  });

  await store.finishRun(expiredRun.id, {
    leaseGeneration: expiredRun.leaseGeneration,
    status: 'succeeded',
    completedAt: '2020-01-01T00:01:00.000Z',
  });

  assert.equal(await store.pruneRuns({ olderThan: '2021-01-01T00:00:00.000Z', limit: 10 }), 2);
  assert.equal(await store.getRun(expiredRun.id), undefined);
  assert.equal(await store.getRun(abandonedRun.id), undefined);
  assert.equal((await store.getRun(staleRun.id)) !== undefined, true);
});

await test('in-memory page replay rejects conflicting payloads', async () => {
  const store = new InMemoryIngestionStore();
  const run = await store.createRun({
    provider: 'ashby',
    boardId: 'acme',
    startedAt: timestamp,
  });
  const page = {
    leaseGeneration: run.leaseGeneration,
    jobs: [job('ashby', 'acme', 'one')],
    nextCursor: 'page-2',
    committedAt: timestamp,
  };

  await store.commitPage(run.id, page);
  const duplicate = await store.commitPage(run.id, page);

  assert.equal(duplicate.pagesFetched, 1);
  assert.equal(duplicate.jobsFetched, 1);
  assert.equal((await store.listJobs()).length, 1);

  await assert.rejects(
    store.commitPage(run.id, { ...page, nextCursor: 'different-page' }),
    /Conflicting replay for sync page/u,
  );
  await assert.rejects(
    store.commitPage(run.id, { ...page, jobs: [job('ashby', 'acme', 'different-job')] }),
    /Conflicting replay for sync page/u,
  );

  assert.equal((await store.getRun(run.id))?.pagesFetched, 1);
  assert.equal((await store.listJobs()).length, 1);
});

await test('generated cursor chains preserve checkpoint order and page idempotency', async () => {
  const store = new InMemoryIngestionStore();
  const provider: ATSProvider = 'lever';
  const boardId = 'generated-cursor-board';
  const run = await store.createRun({ provider, boardId, startedAt: timestamp });

  for (let page = 0; page < 24; page += 1) {
    const cursor = page === 0 ? undefined : `cursor-${page}`;
    const nextCursor = page === 23 ? undefined : `cursor-${page + 1}`;
    const pageJobs = [
      job(provider, boardId, `job-${page}-a`),
      job(provider, boardId, `job-${page}-b`),
    ];
    const input = {
      leaseGeneration: run.leaseGeneration,
      ...(cursor === undefined ? {} : { cursor }),
      jobs: pageJobs,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      committedAt: timestamp,
    };
    const committed = await store.commitPage(run.id, input);
    const replayed = await store.commitPage(run.id, input);

    assert.equal(replayed.pagesFetched, committed.pagesFetched);
    assert.equal(replayed.jobsFetched, committed.jobsFetched);
    assert.equal(replayed.uniqueJobsFetched, committed.uniqueJobsFetched);
    assert.equal(committed.pagesFetched, page + 1);

    if (nextCursor !== undefined) {
      await assert.rejects(
        store.commitPage(run.id, {
          leaseGeneration: run.leaseGeneration,
          cursor: `skipped-${page}`,
          jobs: [],
          committedAt: timestamp,
        }),
        /Unexpected sync cursor/u,
      );
    }
  }

  const completed = await store.finishRun(run.id, {
    leaseGeneration: run.leaseGeneration,
    status: 'succeeded',
    completedAt: timestamp,
  });

  assert.equal(completed.pagesFetched, 24);
  assert.equal(completed.jobsFetched, 48);
  assert.equal(completed.uniqueJobsFetched, 48);
  assert.equal((await store.listJobs({ provider, boardId })).length, 48);
});

await test('a reclaimed sync fences the previous service before it can commit a late page', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();
  const boardId = 'lease-race-board';

  await verifiedBoard(registry, 'lever', boardId);

  let nowMilliseconds = Date.parse(timestamp);
  let fetchCount = 0;
  let signalOldFetchStarted: () => void = () => undefined;
  let releaseOldFetch: () => void = () => undefined;
  const oldFetchStarted = new Promise<void>((resolve) => {
    signalOldFetchStarted = resolve;
  });
  const oldFetchGate = new Promise<void>((resolve) => {
    releaseOldFetch = resolve;
  });

  const lever = adapter('lever', async () => {
    fetchCount += 1;

    if (fetchCount === 1) {
      signalOldFetchStarted();
      await oldFetchGate;

      return { jobs: [job('lever', boardId, 'stale-owner-job')] };
    }

    return { jobs: [job('lever', boardId, 'new-owner-job')] };
  });
  const oldService = createService(
    [lever],
    registry,
    store,
    {},
    {
      now: () => new Date(nowMilliseconds),
    },
  );
  const newService = createService(
    [lever],
    registry,
    store,
    {},
    {
      now: () => new Date(nowMilliseconds),
    },
  );
  const oldSync = oldService.syncBoard({ provider: 'lever', boardId }, signal);

  await oldFetchStarted;
  nowMilliseconds += 6 * 60_000;

  const newResult = await newService.syncBoard({ provider: 'lever', boardId }, signal);

  releaseOldFetch();
  const oldResult = await oldSync;

  assert.equal(newResult.status, 'succeeded');
  assert.equal(newResult.run?.leaseGeneration, 2);
  assert.equal(oldResult.status, 'failed');
  assert.match(oldResult.failure?.message ?? '', /lease was lost/u);
  assert.deepEqual(
    (await store.listJobs({ provider: 'lever', boardId })).map(({ source }) => source.externalId),
    ['new-owner-job'],
  );
});

await test('cancellation after a provider response but before page commit leaves no partial writes', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();
  const boardId = 'cancel-before-commit';

  await verifiedBoard(registry, 'ashby', boardId);

  const controller = new AbortController();
  const ashby = adapter('ashby', async () => {
    controller.abort();

    return { jobs: [job('ashby', boardId, 'must-not-commit')] };
  });
  const service = createService([ashby], registry, store);
  const result = await service.syncBoard({ provider: 'ashby', boardId }, controller.signal);

  assert.equal(result.status, 'cancelled');
  assert.equal(result.run?.status, 'cancelled');
  assert.equal(result.run?.pagesFetched, 0);
  assert.equal((await store.listJobs({ provider: 'ashby', boardId })).length, 0);
});

await test('cancellation after a committed page preserves the checkpoint without marking sync successful', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();
  const boardId = 'cancel-after-page';

  await verifiedBoard(registry, 'ashby', boardId);

  const controller = new AbortController();
  const ashby = adapter('ashby', async (_board, cursor) => {
    if (cursor === undefined) {
      return {
        jobs: [job('ashby', boardId, 'committed-before-cancel')],
        nextCursor: 'next-page',
      };
    }

    controller.abort();
    throw new AdapterError('ashby', 'fetch-jobs', 'ABORTED', 'Caller cancelled');
  });
  const service = createService([ashby], registry, store);
  const result = await service.syncBoard({ provider: 'ashby', boardId }, controller.signal);

  assert.equal(result.status, 'cancelled');
  assert.equal(result.run?.status, 'cancelled');
  assert.equal(result.run?.pagesFetched, 1);
  assert.equal(result.run?.nextCursor, 'next-page');
  assert.deepEqual(
    (await store.listJobs({ provider: 'ashby', boardId })).map(({ source }) => source.externalId),
    ['committed-before-cancel'],
  );
  assert.equal((await registry.get('ashby', boardId))?.lastSuccessfulSyncAt, undefined);
});

await test('verified-board sync reports each completed result without changing result ordering', async () => {
  const registry = new InMemoryBoardRegistry();
  const store = new InMemoryIngestionStore();

  await verifiedBoard(registry, 'lever', 'alpha');
  await verifiedBoard(registry, 'lever', 'bravo');

  const lever = adapter('lever', async () => ({ jobs: [] }));
  const service = createService([lever], registry, store, {
    maxConcurrentBoards: 2,
    maxConcurrentPerProvider: 2,
  });
  const completed: Array<{
    readonly index: number;
    readonly boardId: string;
    readonly status: string;
  }> = [];

  const results = await service.syncVerifiedBoards(signal, (result, index) => {
    completed.push({ index, boardId: result.boardId, status: result.status });
  });

  assert.equal(completed.length, 2);
  assert.deepEqual(completed.map(({ index }) => index).sort(), [0, 1]);
  assert.deepEqual(new Set(completed.map(({ boardId }) => boardId)), new Set(['alpha', 'bravo']));
  assert.ok(completed.every(({ status }) => status === 'succeeded'));
  assert.equal(results.length, 2);
  assert.deepEqual(
    results.map(({ boardId }) => boardId),
    ['alpha', 'bravo'],
  );
});
