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

  assert.equal(requestedUrl, 'https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true');
  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0]?.source.externalId, '123');
  assert.equal(result.jobs[0]?.department, 'Engineering');
  assert.equal(result.jobs[0]?.description, '&lt;p&gt;Build things&lt;/p&gt;');
  assert.equal(result.jobs[0]?.locations.length, 2);
  assert.equal(result.jobs[0]?.employmentType, 'UNKNOWN');
});

await test('Greenhouse rejects unsupported pagination cursors', async () => {
  const adapter = new GreenhouseAdapter({
    httpClient: new HttpClient({ fetch: async () => new Response('{}') }),
  });

  await assert.rejects(
    adapter.fetchJobs({ provider: 'greenhouse', boardId: 'acme' }, '10', context),
    (error: unknown) =>
      error instanceof Error &&
      error.message === 'Greenhouse returns all published jobs in one response',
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
