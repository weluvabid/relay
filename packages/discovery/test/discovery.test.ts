import assert from 'node:assert/strict';
import test from 'node:test';

import { AdapterError } from '@relay/adapter-sdk';
import type {
  ATSAdapter,
  AdapterExecutionContext,
  AdapterPage,
  BoardInput,
  BoardVerification,
} from '@relay/adapter-sdk';
import type { ATSProvider } from '@relay/domain';

import {
  applyBoardVerification,
  BoardDiscoveryService,
  InMemoryBoardRegistry,
  createBoardKey,
  parseCareerBoardUrl,
  CompanyEnrichmentSchema,
} from '../src/index.ts';

const context: AdapterExecutionContext = {
  signal: new AbortController().signal,
};

const checkedAt = '2026-12-06T10:00:00.000Z';

await test('exports the board verification transition for persistence adapters', () => {
  assert.equal(typeof applyBoardVerification, 'function');
});

await test('career URL parsing identifies all nine ATS providers', async () => {
  const cases: readonly {
    readonly url: string;
    readonly provider: ATSProvider;
    readonly boardId: string;
  }[] = [
    {
      url: 'https://jobs.ashbyhq.com/acme/senior-engineer',
      provider: 'ashby',
      boardId: 'acme',
    },
    {
      url: 'https://boards.greenhouse.io/acme/jobs/123',
      provider: 'greenhouse',
      boardId: 'acme',
    },
    {
      url: 'https://boards.greenhouse.io/embed/job_board?for=acme',
      provider: 'greenhouse',
      boardId: 'acme',
    },
    {
      url: 'https://jobs.eu.lever.co/acme/abc123',
      provider: 'lever',
      boardId: 'acme',
    },
    {
      url: 'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite/job/123',
      provider: 'workday',
      boardId: 'workday~nvidia~NVIDIAExternalCareerSite',
    },
    {
      url: 'https://careers.smartrecruiters.com/acme',
      provider: 'smartrecruiters',
      boardId: 'acme',
    },
    {
      url: 'https://apply.workable.com/acme/j/ABC123',
      provider: 'workable',
      boardId: 'acme',
    },
    {
      url: 'https://acme.recruitee.com/o/platform-engineer',
      provider: 'recruitee',
      boardId: 'acme',
    },
    {
      url: 'https://acme.teamtailor.com/jobs/123',
      provider: 'teamtailor',
      boardId: 'acme',
    },
    {
      url: 'https://acme.pinpointhq.com/postings/123',
      provider: 'pinpoint',
      boardId: 'acme',
    },
  ];

  for (const item of cases) {
    const candidate = parseCareerBoardUrl(item.url);

    assert.equal(candidate?.provider, item.provider, item.url);
    assert.equal(candidate?.boardId, item.boardId, item.url);
  }
});

await test('Workday discovery keeps the tenant career-site base URL', async () => {
  const candidate = parseCareerBoardUrl(
    'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite/job/Pune/123',
  );

  assert.equal(candidate?.provider, 'workday');
  assert.equal(candidate?.boardId, 'workday~nvidia~NVIDIAExternalCareerSite');
  assert.equal(candidate?.providerBoardId, 'NVIDIAExternalCareerSite');
  assert.equal(
    candidate?.careerSiteUrl,
    'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite',
  );
});

await test('Workday site slugs containing hyphens are not mistaken for locale prefixes', async () => {
  const candidate = parseCareerBoardUrl('https://acme.wd1.myworkdayjobs.com/Acme-Careers');

  assert.equal(candidate?.providerBoardId, 'Acme-Careers');
  assert.equal(candidate?.boardId, 'workday~acme~Acme-Careers');
});

await test('Workday board identity is tenant-scoped while provider IDs remain unchanged', async () => {
  const first = parseCareerBoardUrl(
    'https://nvidia.wd5.myworkdayjobs.com/en-US/ExternalCareerSite',
  );
  const second = parseCareerBoardUrl('https://acme.wd5.myworkdayjobs.com/en-US/ExternalCareerSite');

  assert.equal(first?.providerBoardId, 'ExternalCareerSite');
  assert.equal(second?.providerBoardId, 'ExternalCareerSite');
  assert.notEqual(first?.boardId, second?.boardId);
});

await test('Workday tenants with the same site ID remain separate registry entries', async () => {
  const registry = new InMemoryBoardRegistry();
  const discovery = new BoardDiscoveryService(registry);

  const records = await discovery.discoverMany([
    'https://nvidia.wd5.myworkdayjobs.com/en-US/ExternalCareerSite',
    'https://acme.wd5.myworkdayjobs.com/en-US/ExternalCareerSite',
  ]);

  assert.equal(records.length, 2);
  assert.notEqual(records[0]?.boardId, records[1]?.boardId);
  assert.deepEqual(records.map((record) => record.providerBoardId).sort(), [
    'ExternalCareerSite',
    'ExternalCareerSite',
  ]);
  assert.equal((await registry.list()).length, 2);
  assert.equal((await registry.listSources()).length, 2);
});

await test('board registry exposes workspace aggregates and stable provider ordering', async () => {
  const registry = new InMemoryBoardRegistry();
  const later = await registry.upsertCandidate({
    provider: 'greenhouse',
    boardId: 'zeta',
    sourceUrl: 'https://boards.greenhouse.io/zeta',
    source: 'manual',
    discoveredAt: checkedAt,
  });
  const earlier = await registry.upsertCandidate({
    provider: 'ashby',
    boardId: 'alpha',
    sourceUrl: 'https://jobs.ashbyhq.com/alpha',
    source: 'manual',
    discoveredAt: checkedAt,
  });

  await registry.recordVerification('ashby', earlier.boardId, {
    provider: 'ashby',
    boardId: earlier.boardId,
    status: 'verified',
    checkedAt,
    jobCount: 7,
  });

  const stats = await registry.getStats();
  const ordered = await registry.list({ order: 'provider' });

  assert.deepEqual(stats, { totalBoards: 2, verifiedBoards: 1, indexedJobs: 7 });
  assert.deepEqual(
    ordered.map((board) => `${board.provider}/${board.boardId}`),
    ['ashby/alpha', 'greenhouse/zeta'],
  );
  assert.equal(later.boardId, 'zeta');
});

await test('URL discovery rejects unsupported hosts and insecure schemes', async () => {
  assert.equal(parseCareerBoardUrl('https://careers.example.com/jobs/acme'), undefined);
  assert.equal(parseCareerBoardUrl('http://jobs.ashbyhq.com/acme'), undefined);
  assert.equal(parseCareerBoardUrl('https://user:secret@jobs.ashbyhq.com/acme'), undefined);
  assert.equal(parseCareerBoardUrl('not-a-url'), undefined);
  assert.equal(parseCareerBoardUrl('https://api.na.teamtailor.com/v1/jobs'), undefined);
  assert.equal(parseCareerBoardUrl('https://foo.bar.teamtailor.com/jobs'), undefined);
  assert.equal(
    parseCareerBoardUrl('https://boards.greenhouse.io/embed/job_board?for=acme%2Fother'),
    undefined,
  );
});

await test('custom career domains require an explicit provider catalog import identity', () => {
  const url = 'https://careers.acme.example/';

  assert.equal(parseCareerBoardUrl(url), undefined);
  assert.equal(
    parseCareerBoardUrl(url, {
      source: 'seed',
      catalogProvider: 'teamtailor',
      catalogBoardId: 'acme',
    }),
    undefined,
  );
  assert.equal(
    parseCareerBoardUrl('https://careers.acme.example/jobs', {
      source: 'import',
      catalogProvider: 'teamtailor',
      catalogBoardId: 'acme',
    }),
    undefined,
  );
  assert.equal(
    parseCareerBoardUrl(url, {
      source: 'import',
      catalogProvider: 'teamtailor',
      catalogBoardId: 'invalid board id',
    }),
    undefined,
  );

  const candidate = parseCareerBoardUrl(url, {
    source: 'import',
    catalogProvider: 'teamtailor',
    catalogBoardId: 'acme',
  });

  assert.equal(candidate?.provider, 'teamtailor');
  assert.equal(candidate?.boardId, 'acme');
  assert.equal(candidate?.careerSiteUrl, url);
  assert.equal(candidate?.provenance?.catalogCustomDomain, true);
});

await test('discovery deduplicates boards while retaining every source URL', async () => {
  const registry = new InMemoryBoardRegistry();
  const discovery = new BoardDiscoveryService(registry);

  const records = await discovery.discoverMany(
    [
      'https://jobs.lever.co/acme/first-role',
      'https://jobs.lever.co/acme/second-role',
      'https://jobs.eu.lever.co/acme/third-role',
    ],
    {
      source: 'seed',
      companyName: 'Acme',
      companyWebsite: 'https://acme.example',
    },
  );

  assert.equal(records.length, 1);
  assert.equal(records[0]?.provider, 'lever');
  assert.equal(records[0]?.boardId, 'acme');
  assert.equal(records[0]?.source, 'seed');
  assert.equal(records[0]?.companyName, 'Acme');
  assert.equal(records[0]?.sourceUrls.length, 3);
  assert.equal(records[0]?.status, 'candidate');
});

await test('candidate imports validate and merge duplicate boards', async () => {
  const registry = new InMemoryBoardRegistry();
  const discovery = new BoardDiscoveryService(registry);

  const records = await discovery.importCandidates([
    {
      provider: 'greenhouse',
      boardId: 'acme',
      sourceUrl: 'https://boards.greenhouse.io/acme',
      careerSiteUrl: 'https://boards.greenhouse.io/acme',
      source: 'import',
      discoveredAt: checkedAt,
    },
    {
      provider: 'greenhouse',
      boardId: 'acme',
      sourceUrl: 'https://boards.greenhouse.io/acme/jobs/123',
      careerSiteUrl: 'https://boards.greenhouse.io/acme',
      source: 'seed',
      discoveredAt: checkedAt,
    },
  ]);

  assert.equal(records.length, 1);
  assert.equal(records[0]?.source, 'import');
  assert.equal(records[0]?.sourceUrls.length, 2);
  assert.equal(createBoardKey('greenhouse', 'acme'), 'greenhouse:acme');
});

await test('verification history retains stale attempts and lists newest first', async () => {
  const registry = new InMemoryBoardRegistry();
  const board = await registry.upsertCandidate({
    provider: 'ashby',
    boardId: 'acme',
    sourceUrl: 'https://jobs.ashbyhq.com/acme',
    source: 'manual',
    discoveredAt: checkedAt,
  });

  await registry.recordVerification('ashby', board.boardId, {
    provider: 'ashby',
    boardId: board.boardId,
    status: 'verified',
    checkedAt,
    jobCount: 3,
  });
  await registry.recordVerification('ashby', board.boardId, {
    provider: 'ashby',
    boardId: board.boardId,
    status: 'unavailable',
    checkedAt: '2026-12-06T09:00:00.000Z',
  });

  const attempts = await registry.listVerificationAttempts('ashby', board.boardId);

  assert.equal(attempts.length, 2);
  assert.equal(attempts[0]?.status, 'verified');
  assert.equal(attempts[0]?.jobCount, 3);
  assert.equal(attempts[1]?.status, 'unavailable');
});

await test('company enrichment requires verified sources and is replay-safe', async () => {
  const registry = new InMemoryBoardRegistry();
  const board = await registry.upsertCandidate({
    provider: 'ashby',
    boardId: 'acme',
    sourceUrl: 'https://jobs.ashbyhq.com/acme',
    source: 'import',
    companyName: 'Acme',
    discoveredAt: checkedAt,
  });
  const enrichment = CompanyEnrichmentSchema.parse({
    provider: 'ashby',
    boardId: board.boardId,
    canonicalDomain: 'WWW.Acme.com.',
    displayName: 'Acme Corporation',
    evidenceUrl: 'https://careers.acme.com/about',
    evidenceType: 'official_careers_page',
  });

  await assert.rejects(registry.enrichCompany(enrichment), /requires a verified ATS source/u);

  await registry.recordVerification('ashby', board.boardId, {
    provider: 'ashby',
    boardId: board.boardId,
    status: 'verified',
    checkedAt,
  });

  assert.equal(await registry.enrichCompany(enrichment), 'applied');
  assert.equal(await registry.enrichCompany(enrichment), 'already_applied');

  const [source] = await registry.listSources({ provider: 'ashby' });

  assert.equal(source?.company?.canonicalDomain, 'acme.com');
  assert.equal(source?.company?.displayName, 'Acme Corporation');
  assert.equal(source?.provenance.companyEnrichment !== undefined, true);

  await assert.rejects(
    registry.enrichCompany({
      ...enrichment,
      canonicalDomain: 'other.com',
      evidenceUrl: 'https://other.com',
    }),
    /already linked to acme.com/u,
  );
});

await test('company enrichment rejects evidence outside the canonical company domain', () => {
  const result = CompanyEnrichmentSchema.safeParse({
    provider: 'greenhouse',
    boardId: 'acme',
    canonicalDomain: 'acme.com',
    displayName: 'Acme',
    evidenceUrl: 'https://boards.greenhouse.io/acme',
    evidenceType: 'official_careers_page',
  });

  assert.equal(result.success, false);
});

await test('Workday verification uses the provider site ID and stores canonical identity', async () => {
  const registry = new InMemoryBoardRegistry();
  const discovery = new BoardDiscoveryService(registry);
  const discovered = await discovery.discoverUrl(
    'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite',
  );

  assert.ok(discovered);

  let receivedBoardId: string | undefined;
  let receivedCareerSiteUrl: string | undefined;
  const adapter = createAdapter('workday', async (board) => {
    receivedBoardId = board.boardId;
    receivedCareerSiteUrl = board.careerSiteUrl;

    return {
      provider: 'workday',
      boardId: board.boardId,
      status: 'verified',
      checkedAt,
      jobCount: 0,
    };
  });

  const verified = await discovery.verifyBoard('workday', discovered.boardId, adapter, context);

  assert.equal(receivedBoardId, 'NVIDIAExternalCareerSite');
  assert.equal(
    receivedCareerSiteUrl,
    'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite',
  );
  assert.equal(verified.boardId, discovered.boardId);
  assert.equal(verified.providerBoardId, 'NVIDIAExternalCareerSite');
  assert.equal(verified.status, 'verified');
});

await test('a board becomes inactive only after repeated not-found verification', async () => {
  const registry = new InMemoryBoardRegistry();
  const discovery = new BoardDiscoveryService(registry);

  await discovery.discoverUrl('https://jobs.ashbyhq.com/acme');

  const adapter = createAdapter('ashby', async (board) => ({
    provider: 'ashby',
    boardId: board.boardId,
    status: 'not-found',
    checkedAt,
  }));

  const first = await discovery.verifyBoard('ashby', 'acme', adapter, context);
  const second = await discovery.verifyBoard('ashby', 'acme', adapter, context);
  const third = await discovery.verifyBoard('ashby', 'acme', adapter, context);

  assert.equal(first.status, 'candidate');
  assert.equal(first.consecutiveNotFound, 1);
  assert.equal(second.status, 'candidate');
  assert.equal(second.consecutiveNotFound, 2);
  assert.equal(third.status, 'inactive');
  assert.equal(third.consecutiveNotFound, 3);
});

await test('successful verification resets failures for an empty board', async () => {
  const registry = new InMemoryBoardRegistry();
  const discovery = new BoardDiscoveryService(registry);

  await discovery.discoverUrl('https://boards.greenhouse.io/acme');

  const missingAdapter = createAdapter('greenhouse', async (board) => ({
    provider: 'greenhouse',
    boardId: board.boardId,
    status: 'not-found',
    checkedAt,
  }));

  await discovery.verifyBoard('greenhouse', 'acme', missingAdapter, context);

  const verifiedAdapter = createAdapter('greenhouse', async (board) => ({
    provider: 'greenhouse',
    boardId: board.boardId,
    status: 'verified',
    checkedAt,
    jobCount: 0,
  }));
  const result = await discovery.verifyBoard('greenhouse', 'acme', verifiedAdapter, context);

  assert.equal(result.status, 'verified');
  assert.equal(result.jobCount, 0);
  assert.equal(result.verificationFailures, 0);
  assert.equal(result.consecutiveNotFound, 0);
  assert.equal(result.lastVerifiedAt, checkedAt);
});

await test('authentication failures keep boards as candidates', async () => {
  const registry = new InMemoryBoardRegistry();
  const discovery = new BoardDiscoveryService(registry);

  await discovery.discoverUrl('https://acme.teamtailor.com/jobs/123');

  const adapter = createAdapter('teamtailor', async () => {
    throw new AdapterError(
      'teamtailor',
      'verify-board',
      'AUTH_REQUIRED',
      'Public Read token required',
    );
  });

  const result = await discovery.verifyBoard('teamtailor', 'acme', adapter, context);

  assert.equal(result.status, 'candidate');
  assert.equal(result.lastVerificationStatus, 'authentication-required');
  assert.equal(result.consecutiveNotFound, 0);
});

await test('unsupported adapters quarantine a board', async () => {
  const registry = new InMemoryBoardRegistry();
  const discovery = new BoardDiscoveryService(registry);

  await discovery.discoverUrl('https://apply.workable.com/acme');

  const adapter = createAdapter('workable', async () => {
    throw new AdapterError(
      'workable',
      'verify-board',
      'UNSUPPORTED_OPERATION',
      'Unsupported board type',
    );
  });

  const result = await discovery.verifyBoard('workable', 'acme', adapter, context);

  assert.equal(result.status, 'quarantined');
  assert.equal(result.lastVerificationStatus, 'unsupported');
});

await test('caller cancellation does not record a verification failure', async () => {
  const registry = new InMemoryBoardRegistry();
  const discovery = new BoardDiscoveryService(registry);

  await discovery.discoverUrl('https://jobs.ashbyhq.com/acme');

  const adapter = createAdapter('ashby', async () => {
    throw new AdapterError('ashby', 'verify-board', 'ABORTED', 'Cancelled');
  });

  await assert.rejects(
    discovery.verifyBoard('ashby', 'acme', adapter, context),
    (error: unknown) => error instanceof AdapterError && error.code === 'ABORTED',
  );

  const record = await registry.get('ashby', 'acme');

  assert.equal(record?.verificationFailures, 0);
  assert.equal(record?.status, 'candidate');
});

function createAdapter(
  provider: ATSProvider,
  verify: (board: BoardInput) => Promise<BoardVerification>,
): ATSAdapter {
  return {
    provider,
    capabilities: {
      access: 'public',
      pagination: 'none',
      supportsBoardVerification: true,
    },
    verifyBoard: verify,
    fetchJobs: async (): Promise<AdapterPage> => ({ jobs: [] }),
  };
}

await test('successful sync metadata cannot be overwritten by an older run', async () => {
  const registry = new InMemoryBoardRegistry();
  const discovery = new BoardDiscoveryService(registry);

  await discovery.discoverUrl('https://jobs.ashbyhq.com/acme');
  await registry.recordSuccessfulSync('ashby', 'acme', '2026-12-06T12:00:00.000Z', 12);

  const stale = await registry.recordSuccessfulSync(
    'ashby',
    'acme',
    '2026-12-06T11:00:00.000Z',
    99,
  );

  assert.equal(stale.lastSuccessfulSyncAt, '2026-12-06T12:00:00.000Z');
  assert.equal(stale.jobCount, 12);
});

await test('stale verification results cannot overwrite newer board state', async () => {
  const registry = new InMemoryBoardRegistry();
  const discovery = new BoardDiscoveryService(registry);

  await discovery.discoverUrl('https://jobs.ashbyhq.com/acme');

  const verified = await registry.recordVerification('ashby', 'acme', {
    provider: 'ashby',
    boardId: 'acme',
    status: 'verified',
    checkedAt: '2026-12-06T11:00:00.000Z',
    jobCount: 5,
  });

  const stale = await registry.recordVerification('ashby', 'acme', {
    provider: 'ashby',
    boardId: 'acme',
    status: 'not-found',
    checkedAt: '2026-12-06T10:00:00.000Z',
  });

  assert.equal(verified.status, 'verified');
  assert.equal(stale.status, 'verified');
  assert.equal(stale.jobCount, 5);
  assert.equal(stale.verificationFailures, 0);
});
