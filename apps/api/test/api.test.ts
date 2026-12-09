import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  ATSAdapter,
  AdapterExecutionContext,
  AdapterPage,
  BoardConfig,
  BoardInput,
  BoardVerification,
} from '@relay/adapter-sdk';
import { RelayApplication } from '@relay/application';
import { InMemoryBoardRegistry } from '@relay/discovery';
import type { JobDraft } from '@relay/domain';
import { InMemoryIngestionStore } from '@relay/ingestion';

import { createApiServer } from '../src/server.ts';

const timestamp = '2026-12-06T12:00:00.000Z';

function createJob(externalId: string): JobDraft {
  const url = `https://jobs.ashbyhq.com/acme/${externalId}`;

  return {
    source: {
      provider: 'ashby',
      boardId: 'acme',
      externalId,
      canonicalUrl: url,
    },
    title: `Job ${externalId}`,
    employmentType: 'FULL_TIME',
    locations: [],
    applicationUrl: url,
  };
}

function createAdapter(jobs: readonly JobDraft[] = []): ATSAdapter {
  return {
    provider: 'ashby',
    capabilities: {
      access: 'public',
      pagination: 'none',
      supportsBoardVerification: true,
    },
    async verifyBoard(board: BoardInput): Promise<BoardVerification> {
      return {
        provider: 'ashby',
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

async function createTestServer(
  jobs: readonly JobDraft[] = [],
  readinessCheck?: () => Promise<void>,
  authToken?: string,
) {
  const application = new RelayApplication({
    adapters: [createAdapter(jobs)],
    boardRegistry: new InMemoryBoardRegistry(),
    ingestionStore: new InMemoryIngestionStore(),
  });
  const server = createApiServer(application, {
    logger: false,
    ...(readinessCheck === undefined ? {} : { readinessCheck }),
    ...(authToken === undefined ? {} : { authToken }),
  });

  await server.ready();

  return { application, server };
}

await test('OpenAPI document is generated from registered Zod REST route schemas and remains public', async () => {
  const token = 'relay-test-token-with-at-least-32-characters';
  const { server } = await createTestServer([], undefined, token);

  try {
    const response = await server.inject({ method: 'GET', url: '/openapi.json' });

    assert.equal(response.statusCode, 200);

    const document = response.json() as {
      openapi: string;
      info: { title: string; version: string };
      paths: Record<
        string,
        Record<string, { parameters?: Array<{ name: string; in: string; required?: boolean }> }>
      >;
    };

    assert.match(document.openapi, /^3\./u);
    assert.equal(document.info.title, 'Relay API');
    assert.equal(document.info.version, '0.1.0');
    assert.ok(document.paths['/v1/boards']);
    assert.ok(document.paths['/v1/jobs/search']);
    assert.ok(document.paths['/v1/boards/{provider}/{boardId}']);
    assert.ok(
      document.paths['/v1/jobs/search']?.get?.parameters?.some(
        (parameter) => parameter.name === 'query' && parameter.in === 'query' && parameter.required,
      ),
    );
  } finally {
    await server.close();
  }
});

await test('API bearer authentication protects application and metrics routes while health stays public', async () => {
  const token = 'relay-test-token-with-at-least-32-characters';
  const { server } = await createTestServer([], undefined, token);

  try {
    const unauthenticated = await server.inject({ method: 'GET', url: '/v1/boards' });
    const graphql = await server.inject({
      method: 'POST',
      url: '/graphql',
      payload: { query: '{ __typename }' },
    });
    const invalid = await server.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: `Bearer ${token}x` },
    });
    const authenticated = await server.inject({
      method: 'GET',
      url: '/v1/boards',
      headers: { authorization: `Bearer ${token}` },
    });
    const metrics = await server.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: `Bearer ${token}` },
    });
    const live = await server.inject({ method: 'GET', url: '/health/live' });

    assert.equal(unauthenticated.statusCode, 401);
    assert.equal(graphql.statusCode, 401);
    assert.equal(invalid.statusCode, 401);
    assert.equal(authenticated.statusCode, 200);
    assert.equal(metrics.statusCode, 200);
    assert.equal(live.statusCode, 200);
  } finally {
    await server.close();
  }
});

await test('source catalog endpoint exposes normalized company and ATS source identities', async () => {
  const { application, server } = await createTestServer();

  try {
    await application.boards.discoverUrl('https://jobs.ashbyhq.com/acme', {
      companyName: 'Acme',
      companyWebsite: 'https://www.acme.example',
      provenance: { dataset: 'fixture', row: 4 },
    });

    const response = await server.inject({ method: 'GET', url: '/v1/sources' });

    assert.equal(response.statusCode, 200);
    const payload = response.json() as {
      data: Array<{
        schemaVersion: number;
        sourceKey: string;
        company?: { canonicalDomain: string };
        provenance: { latestDiscovery?: { evidence?: object } };
      }>;
    };

    assert.equal(payload.data.length, 1);
    assert.equal(payload.data[0]?.schemaVersion, 1);
    assert.equal(payload.data[0]?.sourceKey, 'ashby:acme');
    assert.equal(payload.data[0]?.company?.canonicalDomain, 'acme.example');
    assert.deepEqual(payload.data[0]?.provenance.latestDiscovery?.evidence, {
      dataset: 'fixture',
      row: 4,
    });
  } finally {
    await server.close();
  }
});

await test('board verification history endpoint returns persisted attempts newest first', async () => {
  const { application, server } = await createTestServer();

  try {
    const board = await application.boards.discoverUrl('https://jobs.ashbyhq.com/acme');

    assert.ok(board);
    await application.boards.verifyBoard('ashby', board.boardId, {
      signal: new AbortController().signal,
      requestId: 'verification-history-test',
    });

    const response = await server.inject({
      method: 'GET',
      url: `/v1/boards/ashby/${board.boardId}/verifications`,
    });

    assert.equal(response.statusCode, 200);
    const payload = response.json() as {
      data: Array<{ provider: string; boardId: string; status: string }>;
      page: { hasMore: boolean };
    };

    assert.equal(payload.data.length, 1);
    assert.equal(payload.data[0]?.provider, 'ashby');
    assert.equal(payload.data[0]?.boardId, board.boardId);
    assert.equal(payload.data[0]?.status, 'verified');
    assert.equal(payload.page.hasMore, false);
  } finally {
    await server.close();
  }
});

await test('REST discovery metadata is exposed unchanged by the GraphQL source catalog', async () => {
  const { server } = await createTestServer();

  try {
    const restDiscovery = await server.inject({
      method: 'POST',
      url: '/v1/boards/discover',
      payload: {
        url: 'https://jobs.ashbyhq.com/acme',
        metadata: {
          companyName: 'Acme',
          companyWebsite: 'https://acme.example',
          provenance: { dataset: 'fixture', row: 4 },
        },
      },
    });

    assert.equal(restDiscovery.statusCode, 201);

    const response = await server.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `
          {
            sources {
              data {
                schemaVersion
                sourceKey
                provider
                boardId
                providerBoardId
                careerSiteUrl
                status
                source
                sourceUrls
                discoveredAt
                lastVerifiedAt
                company { id canonicalDomain displayName aliases }
                provenance
              }
              page { limit offset hasMore }
            }
          }
        `,
      },
    });

    assert.equal(response.statusCode, 200);
    const payload = response.json() as {
      data?: {
        sources?: {
          data: Array<{
            schemaVersion: number;
            sourceKey: string;
            company?: { canonicalDomain: string };
            provenance: { latestDiscovery?: { evidence?: object } };
          }>;
        };
      };
      errors?: unknown[];
    };

    assert.equal(payload.errors, undefined);
    assert.equal(payload.data?.sources?.data[0]?.schemaVersion, 1);
    assert.equal(payload.data?.sources?.data[0]?.sourceKey, 'ashby:acme');
    assert.equal(payload.data?.sources?.data[0]?.company?.canonicalDomain, 'acme.example');
    assert.deepEqual(payload.data?.sources?.data[0]?.provenance.latestDiscovery?.evidence, {
      dataset: 'fixture',
      row: 4,
    });
  } finally {
    await server.close();
  }
});

await test('REST and GraphQL candidate imports share validation and provenance semantics', async () => {
  const { server } = await createTestServer();
  const createCandidate = (boardId: string) => ({
    provider: 'ashby',
    boardId,
    providerBoardId: boardId,
    sourceUrl: `https://jobs.ashbyhq.com/${boardId}`,
    companyName: 'Acme',
    companyWebsite: 'https://acme.example',
    provenance: { dataset: 'candidate-fixture', row: 12 },
    source: 'import',
    discoveredAt: timestamp,
  });

  try {
    const restImport = await server.inject({
      method: 'POST',
      url: '/v1/boards/import',
      payload: { candidates: [createCandidate('rest-import')] },
    });
    const graphQLImport = await server.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `
          mutation ImportCandidates($candidates: [DiscoveryCandidateInput!]!) {
            importBoards(candidates: $candidates) { provider boardId status }
          }
        `,
        variables: { candidates: [createCandidate('graphql-import')] },
      },
    });

    assert.equal(restImport.statusCode, 201);
    assert.equal(graphQLImport.statusCode, 200);
    assert.equal(graphQLImport.json().errors, undefined);

    const sources = await server.inject({ method: 'GET', url: '/v1/sources' });
    const byKey = new Map(
      sources
        .json()
        .data.map(
          (source: { sourceKey: string; provenance: unknown }) =>
            [source.sourceKey, source.provenance] as const,
        ),
    );

    for (const boardId of ['rest-import', 'graphql-import']) {
      assert.deepEqual(
        (byKey.get(`ashby:${boardId}`) as { latestDiscovery: { evidence: object } }).latestDiscovery
          .evidence,
        { dataset: 'candidate-fixture', row: 12 },
      );
    }
  } finally {
    await server.close();
  }
});

await test('REST and GraphQL reject explicit nulls using the shared discovery schemas', async () => {
  const { server } = await createTestServer();

  try {
    const rest = await server.inject({
      method: 'POST',
      url: '/v1/boards/discover',
      payload: {
        url: 'https://jobs.ashbyhq.com/rest-null',
        metadata: { companyName: null },
      },
    });
    const graphQL = await server.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `
          mutation {
            discoverBoard(
              url: "https://jobs.ashbyhq.com/graphql-null"
              metadata: { companyName: null }
            ) { boardId }
          }
        `,
      },
    });
    const invalidCandidate = {
      provider: 'ashby',
      boardId: 'null-candidate',
      sourceUrl: 'https://jobs.ashbyhq.com/null-candidate',
      companyName: null,
      source: 'import',
      discoveredAt: timestamp,
    };
    const restImport = await server.inject({
      method: 'POST',
      url: '/v1/boards/import',
      payload: { candidates: [invalidCandidate] },
    });
    const graphQLImport = await server.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `
          mutation ImportCandidates($candidates: [DiscoveryCandidateInput!]!) {
            importBoards(candidates: $candidates) { boardId }
          }
        `,
        variables: { candidates: [invalidCandidate] },
      },
    });

    assert.equal(rest.statusCode, 400);
    assert.equal(graphQL.statusCode, 200);
    assert.equal(graphQL.json().errors[0].extensions.code, 'BAD_USER_INPUT');
    assert.equal(restImport.statusCode, 400);
    assert.equal(graphQLImport.statusCode, 200);
    assert.equal(graphQLImport.json().errors[0].extensions.code, 'BAD_USER_INPUT');
  } finally {
    await server.close();
  }
});

await test('health endpoint responds without touching application services', async () => {
  const { server } = await createTestServer();

  try {
    const response = await server.inject({ method: 'GET', url: '/health' });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { status: 'ok' });
  } finally {
    await server.close();
  }
});

await test('liveness and readiness endpoints have distinct semantics', async () => {
  const { server } = await createTestServer([], async () => {
    throw new Error('database unavailable');
  });

  try {
    const live = await server.inject({ method: 'GET', url: '/health/live' });
    const ready = await server.inject({ method: 'GET', url: '/health/ready' });

    assert.equal(live.statusCode, 200);
    assert.deepEqual(live.json(), { status: 'ok' });
    assert.equal(ready.statusCode, 503);
    assert.deepEqual(ready.json(), { status: 'unavailable' });
  } finally {
    await server.close();
  }
});

await test('Prometheus metrics expose bounded route labels and request totals', async () => {
  const { server } = await createTestServer();

  try {
    await server.inject({ method: 'GET', url: '/health' });
    const response = await server.inject({ method: 'GET', url: '/metrics' });

    assert.equal(response.statusCode, 200);
    assert.match(response.headers['content-type'] ?? '', /text\/plain/);
    assert.match(response.body, /relay_http_requests_total/);
    assert.match(response.body, /route="\/health"/);
    assert.doesNotMatch(response.body, /requestId=/);
  } finally {
    await server.close();
  }
});

await test('discovery validates input and returns a persisted board', async () => {
  const { server } = await createTestServer();

  try {
    const response = await server.inject({
      method: 'POST',
      url: '/v1/boards/discover',
      payload: {
        url: 'https://jobs.ashbyhq.com/acme/senior-engineer',
        metadata: { companyName: 'Acme' },
      },
    });

    assert.equal(response.statusCode, 201);
    assert.equal(response.json().provider, 'ashby');
    assert.equal(response.json().boardId, 'acme');
    assert.equal(response.json().companyName, 'Acme');

    const invalid = await server.inject({
      method: 'POST',
      url: '/v1/boards/discover',
      payload: { url: 'not a URL' },
    });

    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error.code, 'VALIDATION_ERROR');
  } finally {
    await server.close();
  }
});

await test('unsupported board URLs return a client error without creating a record', async () => {
  const { server } = await createTestServer();

  try {
    const response = await server.inject({
      method: 'POST',
      url: '/v1/boards/discover',
      payload: { url: 'https://careers.example.com/jobs' },
    });

    assert.equal(response.statusCode, 422);
    assert.equal(response.json().error.code, 'UNSUPPORTED_BOARD_URL');
  } finally {
    await server.close();
  }
});

await test('board verification and ingestion expose shared application results', async () => {
  const { server } = await createTestServer([createJob('role-1'), createJob('role-2')]);

  try {
    const discovered = await server.inject({
      method: 'POST',
      url: '/v1/boards/discover',
      payload: { url: 'https://jobs.ashbyhq.com/acme' },
    });

    assert.equal(discovered.statusCode, 201);

    const verified = await server.inject({
      method: 'POST',
      url: '/v1/boards/ashby/acme/verify',
    });

    assert.equal(verified.statusCode, 200);
    assert.equal(verified.json().status, 'verified');

    const synced = await server.inject({
      method: 'POST',
      url: '/v1/boards/ashby/acme/sync',
    });

    assert.equal(synced.statusCode, 200);
    assert.equal(synced.json().status, 'succeeded');
    assert.equal(synced.json().run.uniqueJobsFetched, 2);

    const metrics = await server.inject({ method: 'GET', url: '/metrics' });

    assert.match(metrics.body, /relay_sync_runs_total\{[^}]*status="succeeded"[^}]*} 1/);
    assert.match(
      metrics.body,
      /relay_sync_duration_seconds_count\{[^}]*operation="single"[^}]*status="succeeded"[^}]*} 1/,
    );

    const jobs = await server.inject({
      method: 'GET',
      url: '/v1/jobs?provider=ashby&boardId=acme&limit=1',
    });

    assert.equal(jobs.statusCode, 200);
    assert.equal(jobs.json().data.length, 1);
    assert.equal(jobs.json().page.hasMore, true);
    assert.equal(jobs.json().data[0].source.externalId, 'role-1');

    const runs = await server.inject({
      method: 'GET',
      url: '/v1/sync-runs?provider=ashby&limit=1',
    });

    assert.equal(runs.statusCode, 200);
    assert.equal(runs.json().data.length, 1);
    assert.equal(runs.json().page.hasMore, false);
  } finally {
    await server.close();
  }
});

await test('board and sync-run lookups return stable not-found errors', async () => {
  const { server } = await createTestServer();

  try {
    const board = await server.inject({
      method: 'GET',
      url: '/v1/boards/ashby/missing',
    });
    const run = await server.inject({
      method: 'GET',
      url: '/v1/sync-runs/missing',
    });

    assert.equal(board.statusCode, 404);
    assert.equal(board.json().error.code, 'BOARD_NOT_FOUND');
    assert.equal(run.statusCode, 404);
    assert.equal(run.json().error.code, 'SYNC_RUN_NOT_FOUND');

    const sync = await server.inject({
      method: 'POST',
      url: '/v1/boards/ashby/missing/sync',
    });

    assert.equal(sync.statusCode, 404);
    assert.equal(sync.json().error.code, 'BOARD_NOT_FOUND');
  } finally {
    await server.close();
  }
});

await test('board listing applies bounded pagination and rejects invalid providers', async () => {
  const { server, application } = await createTestServer();

  try {
    for (const boardId of ['first', 'second', 'third']) {
      await application.boards.discoverUrl(`https://jobs.ashbyhq.com/${boardId}`);
    }

    const firstPage = await server.inject({
      method: 'GET',
      url: '/v1/boards?limit=2&offset=0',
    });
    const secondPage = await server.inject({
      method: 'GET',
      url: '/v1/boards?limit=2&offset=2',
    });
    const invalidProvider = await server.inject({
      method: 'GET',
      url: '/v1/boards?provider=unknown',
    });

    assert.equal(firstPage.statusCode, 200);
    assert.equal(firstPage.json().data.length, 2);
    assert.equal(firstPage.json().page.hasMore, true);
    assert.equal(secondPage.json().data.length, 1);
    assert.equal(secondPage.json().page.hasMore, false);
    assert.equal(invalidProvider.statusCode, 400);
  } finally {
    await server.close();
  }
});

await test('GraphQL exposes the same discovery, sync, and job services', async () => {
  const { server } = await createTestServer([createJob('role-1'), createJob('role-2')]);

  try {
    const discovered = await server.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `
          mutation Discover($url: String!, $companyName: String!, $provenance: JSON) {
            discoverBoard(
              url: $url
              metadata: { companyName: $companyName, provenance: $provenance }
            ) {
              provider
              boardId
              companyName
              status
            }
          }
        `,
        variables: {
          url: 'https://jobs.ashbyhq.com/acme',
          companyName: 'Acme',
          provenance: { dataset: 'graphql-fixture', row: 9 },
        },
      },
    });

    assert.equal(discovered.statusCode, 200);
    assert.deepEqual(discovered.json().data.discoverBoard, {
      provider: 'ashby',
      boardId: 'acme',
      companyName: 'Acme',
      status: 'candidate',
    });

    const restSources = await server.inject({ method: 'GET', url: '/v1/sources' });

    assert.equal(restSources.statusCode, 200);
    assert.deepEqual(restSources.json().data[0].provenance.latestDiscovery.evidence, {
      dataset: 'graphql-fixture',
      row: 9,
    });

    const verified = await server.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `
          mutation Verify {
            verifyBoard(provider: ashby, boardId: "acme") {
              status
            }
          }
        `,
      },
    });

    assert.equal(verified.statusCode, 200);
    assert.equal(verified.json().data.verifyBoard.status, 'verified');

    const synced = await server.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `
          mutation Sync {
            syncBoard(provider: ashby, boardId: "acme") {
              status
              run {
                uniqueJobsFetched
              }
            }
          }
        `,
      },
    });

    assert.equal(synced.statusCode, 200);
    assert.equal(synced.json().data.syncBoard.status, 'succeeded');
    assert.equal(synced.json().data.syncBoard.run.uniqueJobsFetched, 2);

    const jobs = await server.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `
          query Jobs {
            jobs(provider: ashby, boardId: "acme", limit: 1) {
              data {
                source {
                  externalId
                }
                title
              }
              page {
                limit
                offset
                hasMore
              }
            }
          }
        `,
      },
    });

    assert.equal(jobs.statusCode, 200);
    assert.equal(jobs.json().data.jobs.data.length, 1);
    assert.equal(jobs.json().data.jobs.data[0].source.externalId, 'role-1');
    assert.equal(jobs.json().data.jobs.page.hasMore, true);
  } finally {
    await server.close();
  }
});

await test('GraphQL rejects invalid pagination and reports missing boards', async () => {
  const { server } = await createTestServer();

  try {
    const invalidPagination = await server.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: '{ boards(limit: 101) { page { limit } } }',
      },
    });

    assert.equal(invalidPagination.statusCode, 200);
    assert.equal(invalidPagination.json().errors[0].extensions.code, 'BAD_USER_INPUT');

    const missingBoard = await server.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `
          mutation {
            syncBoard(provider: ashby, boardId: "missing") {
              status
            }
          }
        `,
      },
    });

    assert.equal(missingBoard.statusCode, 200);
    assert.equal(missingBoard.json().errors[0].extensions.code, 'BOARD_NOT_FOUND');
  } finally {
    await server.close();
  }
});

await test('job search exposes a separate cursor-based REST contract', async () => {
  const { server, application } = await createTestServer([
    createJob('role-1'),
    createJob('role-2'),
  ]);

  try {
    await application.boards.discoverUrl('https://jobs.ashbyhq.com/acme');
    await application.boards.verifyBoard('ashby', 'acme', {
      signal: new AbortController().signal,
    });
    await application.jobs.syncBoard(
      { provider: 'ashby', boardId: 'acme' },
      new AbortController().signal,
    );

    const response = await server.inject({
      method: 'GET',
      url: '/v1/jobs/search?query=Job&provider=ashby&boardId=acme&limit=10',
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().data.length, 2);
    assert.equal(response.json().page.limit, 10);
    assert.equal(response.json().page.hasMore, false);
    assert.equal(response.json().page.nextCursor, undefined);

    const missingQuery = await server.inject({
      method: 'GET',
      url: '/v1/jobs/search?limit=10',
    });
    const oversizedQuery = await server.inject({
      method: 'GET',
      url: `/v1/jobs/search?query=${encodeURIComponent('é'.repeat(129))}`,
    });
    const invalidFilter = await server.inject({
      method: 'GET',
      url: '/v1/jobs/search?query=Job&countryCodes=USA',
    });

    assert.equal(missingQuery.statusCode, 400);
    assert.equal(oversizedQuery.statusCode, 400);
    assert.equal(invalidFilter.statusCode, 400);
  } finally {
    await server.close();
  }
});

await test('GraphQL exposes the cursor-based job search contract', async () => {
  const { server, application } = await createTestServer([
    createJob('role-1'),
    createJob('role-2'),
  ]);

  try {
    await application.boards.discoverUrl('https://jobs.ashbyhq.com/acme');
    await application.boards.verifyBoard('ashby', 'acme', {
      signal: new AbortController().signal,
    });
    await application.jobs.syncBoard(
      { provider: 'ashby', boardId: 'acme' },
      new AbortController().signal,
    );

    const response = await server.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `
          query SearchJobs($input: JobSearchInput!) {
            searchJobs(input: $input) {
              data {
                source {
                  externalId
                }
                title
              }
              page {
                limit
                hasMore
                nextCursor
              }
            }
          }
        `,
        variables: {
          input: {
            query: 'Job',
            provider: 'ashby',
            boardId: 'acme',
            employmentTypes: ['FULL_TIME'],
            limit: 10,
          },
        },
      },
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().errors, undefined);
    assert.equal(response.json().data.searchJobs.data.length, 2);
    assert.equal(response.json().data.searchJobs.page.limit, 10);
    assert.equal(response.json().data.searchJobs.page.hasMore, false);
    assert.equal(response.json().data.searchJobs.page.nextCursor, null);

    const invalidInput = await server.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `
          query SearchJobs($input: JobSearchInput!) {
            searchJobs(input: $input) {
              page { limit }
            }
          }
        `,
        variables: {
          input: {
            query: 'é'.repeat(129),
          },
        },
      },
    });

    assert.equal(invalidInput.statusCode, 200);
    assert.equal(invalidInput.json().errors[0].extensions.code, 'BAD_USER_INPUT');
  } finally {
    await server.close();
  }
});
