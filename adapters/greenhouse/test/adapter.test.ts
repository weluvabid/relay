import assert from 'node:assert/strict';
import test from 'node:test';

import { HttpClient } from '@relay/transport';

import { GreenhouseAdapter } from '../src/index.ts';

const context = { signal: new AbortController().signal };

await test('Greenhouse requests job descriptions and maps offices and departments', async () => {
  let requestedUrl = '';

  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        requestedUrl = String(input);

        return new Response(
          JSON.stringify({
            jobs: [
              {
                id: 123,
                title: 'Staff Engineer',
                updated_at: '2026-11-30T12:00:00Z',
                absolute_url: 'https://boards.greenhouse.io/acme/jobs/123',
                content: '&lt;p&gt;Build things&lt;/p&gt;',
                location: { name: 'Pune' },
                departments: [{ name: 'Engineering' }],
                offices: [
                  { name: 'Pune Office', location: 'Pune, India' },
                  { name: 'Remote - India', location: 'India' },
                ],
              },
            ],
            meta: { total: 1 },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'greenhouse', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(
    requestedUrl,
    'https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true&per_page=100',
  );
  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0]?.source.externalId, '123');
  assert.equal(result.jobs[0]?.department, 'Engineering');
  assert.equal(result.jobs[0]?.description, '&lt;p&gt;Build things&lt;/p&gt;');
  assert.equal(result.jobs[0]?.locations.length, 1);
  assert.equal(result.jobs[0]?.locations[0]?.name, 'Pune');
  assert.equal(result.jobs[0]?.employmentType, 'UNKNOWN');
});

await test('Greenhouse prefers the job location over broad office grouping labels', async () => {
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              {
                id: 789,
                title: 'Software Engineer',
                absolute_url: 'https://boards.greenhouse.io/acme/jobs/789',
                location: { name: 'San Francisco, CA' },
                offices: [{ name: 'US', location: null }],
              },
            ],
            meta: { total: 1 },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'greenhouse', boardId: 'acme' },
    undefined,
    context,
  );

  assert.deepEqual(
    result.jobs[0]?.locations.map((location) => location.name),
    ['San Francisco, CA'],
  );
});

await test('Greenhouse trims surrounding whitespace from the job location name', async () => {
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              {
                id: 790,
                title: 'Software Engineer',
                absolute_url: 'https://boards.greenhouse.io/acme/jobs/790',
                location: { name: '  San Francisco, CA  ' },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'greenhouse', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(result.jobs[0]?.locations[0]?.name, 'San Francisco, CA');
});

await test('Greenhouse follows the provider Link header and preserves pagination state', async () => {
  const requests: string[] = [];
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        requests.push(url.toString());

        const page = Number(url.searchParams.get('page') ?? '1');

        return new Response(
          JSON.stringify({
            jobs:
              page === 1
                ? Array.from({ length: 100 }, (_, index) => ({
                    id: index + 1,
                    title: `Engineer ${index + 1}`,
                    absolute_url: `https://boards.greenhouse.io/acme/jobs/${index + 1}`,
                  }))
                : [
                    {
                      id: 101,
                      title: 'Engineer 101',
                      absolute_url: 'https://boards.greenhouse.io/acme/jobs/101',
                    },
                  ],
            meta: { total: 101 },
          }),
          {
            headers: {
              'content-type': 'application/json',
              ...(page === 1
                ? {
                    link:
                      '</v1/boards/acme/jobs?page=1&per_page=100>; rel="prev", ' +
                      '</v1/boards/acme/jobs?page=2&per_page=100>; rel=next; title="previous, next"',
                  }
                : {}),
            },
          },
        );
      },
    }),
  });

  const board = { provider: 'greenhouse' as const, boardId: 'acme' };
  const firstPage = await adapter.fetchJobs(board, undefined, context);

  assert.equal(firstPage.jobs[0]?.source.externalId, '1');
  assert.equal(
    firstPage.nextCursor,
    'https://boards-api.greenhouse.io/v1/boards/acme/jobs?page=2&per_page=100&content=true',
  );

  const secondPage = await adapter.fetchJobs(board, firstPage.nextCursor, context);

  assert.equal(secondPage.jobs[0]?.source.externalId, '101');
  assert.equal(secondPage.nextCursor, undefined);
  assert.deepEqual(
    requests.map((request) => new URL(request).searchParams.get('page')),
    [null, '2'],
  );
});

await test('Greenhouse probes the next page when a full page has no Link header or total', async () => {
  const requestedPages: string[] = [];
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        const url = new URL(String(input));
        const page = Number(url.searchParams.get('page') ?? '1');

        requestedPages.push(String(page));

        const jobs =
          page === 1
            ? Array.from({ length: 100 }, (_, index) => ({
                id: index + 1,
                title: `Engineer ${index + 1}`,
                absolute_url: `https://boards.greenhouse.io/acme/jobs/${index + 1}`,
              }))
            : [
                {
                  id: 101,
                  title: 'Engineer 101',
                  absolute_url: 'https://boards.greenhouse.io/acme/jobs/101',
                },
              ];

        return new Response(JSON.stringify({ jobs }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    }),
  });
  const board = { provider: 'greenhouse' as const, boardId: 'acme' };

  const firstPage = await adapter.fetchJobs(board, undefined, context);

  assert.equal(firstPage.jobs.length, 100);
  assert.equal(
    firstPage.nextCursor,
    'https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true&per_page=100&page=2',
  );

  const secondPage = await adapter.fetchJobs(board, firstPage.nextCursor, context);

  assert.equal(secondPage.jobs.length, 1);
  assert.equal(secondPage.jobs[0]?.source.externalId, '101');
  assert.equal(secondPage.nextCursor, undefined);
  assert.deepEqual(requestedPages, ['1', '2']);
});

await test('Greenhouse rejects next links that skip pages or change page size', async () => {
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: Array.from({ length: 100 }, (_, index) => ({
              id: index + 1,
              title: `Engineer ${index + 1}`,
              absolute_url: `https://boards.greenhouse.io/acme/jobs/${index + 1}`,
            })),
          }),
          {
            headers: {
              'content-type': 'application/json',
              link: '</v1/boards/acme/jobs?page=3&per_page=100>; rel="next"',
            },
          },
        ),
    }),
  });

  await assert.rejects(
    adapter.fetchJobs({ provider: 'greenhouse', boardId: 'acme' }, undefined, context),
    (error: unknown) =>
      error instanceof Error && error.message.includes('inconsistent pagination page'),
  );
});

await test('Greenhouse rejects pagination cursors outside its board jobs endpoint', async () => {
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({ fetch: async () => new Response('{}') }),
  });

  await assert.rejects(
    adapter.fetchJobs(
      { provider: 'greenhouse', boardId: 'acme' },
      'https://attacker.example/v1/boards/acme/jobs?page=2',
      context,
    ),
    (error: unknown) =>
      error instanceof Error &&
      error.message === 'Greenhouse pagination cursor points outside the configured jobs endpoint',
  );
});

await test('Greenhouse rejects pagination cursors that exceed the provider page-size limit', async () => {
  let requested = false;
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({
      fetch: async () => {
        requested = true;

        return new Response('{}');
      },
    }),
  });

  await assert.rejects(
    adapter.fetchJobs(
      { provider: 'greenhouse', boardId: 'acme' },
      'https://boards-api.greenhouse.io/v1/boards/acme/jobs?page=2&per_page=100000',
      context,
    ),
    (error: unknown) =>
      error instanceof Error &&
      error.message === 'Greenhouse pagination cursor exceeds the supported page size',
  );
  assert.equal(requested, false);
});

await test('Greenhouse rejects non-decimal pagination parameters', async () => {
  let requested = false;
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({
      fetch: async () => {
        requested = true;

        return new Response('{}');
      },
    }),
  });

  await assert.rejects(
    adapter.fetchJobs(
      { provider: 'greenhouse', boardId: 'acme' },
      'https://boards-api.greenhouse.io/v1/boards/acme/jobs?page=2&per_page=1e2',
      context,
    ),
    /Greenhouse pagination parameter per_page is invalid/u,
  );
  assert.equal(requested, false);
});

await test('Greenhouse rejects a missing next link when metadata reports more jobs', async () => {
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              {
                id: 123,
                title: 'Engineer',
                absolute_url: 'https://boards.greenhouse.io/acme/jobs/123',
              },
            ],
            meta: { total: 2 },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  await assert.rejects(
    adapter.fetchJobs({ provider: 'greenhouse', boardId: 'acme' }, undefined, context),
    (error: unknown) =>
      error instanceof Error && error.message.includes('inconsistent pagination page'),
  );
});

await test('Greenhouse tolerates null optional office and department collections', async () => {
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              {
                id: 456,
                title: 'Engineer',
                absolute_url: 'https://boards.greenhouse.io/acme/jobs/456',
                location: { name: 'Pune' },
                departments: null,
                offices: null,
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'greenhouse', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0]?.locations[0]?.name, 'Pune');
  assert.equal(result.jobs[0]?.department, undefined);
});

await test('Greenhouse verification omits an uncertain count when the first page is full', async () => {
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: Array.from({ length: 100 }, (_, index) => ({
              id: index + 1,
              title: `Engineer ${index + 1}`,
              absolute_url: `https://boards.greenhouse.io/acme/jobs/${index + 1}`,
            })),
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.verifyBoard({ boardId: 'acme' }, context);

  assert.equal(result.status, 'verified');
  assert.equal(result.jobCount, undefined);
});

await test('Greenhouse verification retains a count for a short first page without total metadata', async () => {
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              {
                id: 1,
                title: 'Engineer',
                absolute_url: 'https://boards.greenhouse.io/acme/jobs/1',
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.verifyBoard({ boardId: 'acme' }, context);

  assert.equal(result.status, 'verified');
  assert.equal(result.jobCount, 1);
});

await test('Greenhouse verification omits a count when a next-page link is present', async () => {
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              {
                id: 1,
                title: 'Engineer',
                absolute_url: 'https://boards.greenhouse.io/acme/jobs/1',
              },
            ],
          }),
          {
            headers: {
              'content-type': 'application/json',
              link: '</v1/boards/acme/jobs?page=2&per_page=100>; rel="next"',
            },
          },
        ),
    }),
  });

  const result = await adapter.verifyBoard({ boardId: 'acme' }, context);

  assert.equal(result.status, 'verified');
  assert.equal(result.jobCount, undefined);
});
