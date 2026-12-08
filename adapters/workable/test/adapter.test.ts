import assert from 'node:assert/strict';
import test from 'node:test';

import { HttpClient } from '@relay/transport';

import { WorkableAdapter } from '../src/index.ts';

const context = { signal: new AbortController().signal };

await test('Workable merges repeated location rows for the same posting', async () => {
  let requestedUrl = '';

  const adapter = new WorkableAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        requestedUrl = String(input);

        return new Response(
          JSON.stringify({
            name: 'Acme',
            jobs: [
              {
                title: 'Senior Engineer',
                shortcode: 'ABC123',
                url: 'https://apply.workable.com/acme/j/ABC123/',
                application_url: 'https://apply.workable.com/acme/j/ABC123/apply/',
                published_on: '2026-11-20T10:00:00Z',
                employment_type: 'Full-time',
                department: 'Engineering',
                telecommuting: false,
                locations: ['Pune'],
                full_description: '<p>Build services</p>',
              },
              {
                title: 'Senior Engineer',
                shortcode: 'ABC123',
                url: 'https://apply.workable.com/acme/j/ABC123/',
                location: {
                  name: 'Chennai',
                  city: 'Chennai',
                  country: 'India',
                  countryCode: 'IN',
                },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'workable', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(requestedUrl, 'https://apply.workable.com/api/v1/widget/accounts/acme?details=true');
  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0]?.locations.length, 2);
  assert.equal(result.jobs[0]?.description, '<p>Build services</p>');
  assert.equal(result.jobs[0]?.employmentType, 'FULL_TIME');
  assert.equal(result.jobs[0]?.source.externalId, 'ABC123');
  assert.equal(result.jobs[0]?.applicationUrl, 'https://apply.workable.com/acme/j/ABC123/apply/');
  assert.equal(result.jobs[0]?.locations[1]?.countryCode, 'IN');
  assert.equal(result.jobs[0]?.applicationUrl, 'https://apply.workable.com/acme/j/ABC123/apply/');
});

await test('Workable rejects unsupported pagination cursors', async () => {
  const adapter = new WorkableAdapter({
    httpClient: new HttpClient({ fetch: async () => new Response('{}') }),
  });

  await assert.rejects(
    adapter.fetchJobs({ provider: 'workable', boardId: 'acme' }, '2', context),
    (error: unknown) =>
      error instanceof Error &&
      error.message === 'Workable widget API returns the complete published job list',
  );
});

await test('Workable treats null telecommuting flags and location collections as unknown', async () => {
  const adapter = new WorkableAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              {
                title: 'Engineer',
                shortcode: 'NULLREMOTE',
                url: 'https://apply.workable.com/acme/j/NULLREMOTE/',
                telecommuting: null,
                locations: null,
                location: { name: 'Pune', telecommuting: null },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'workable', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(result.jobs[0]?.locations[0]?.workplaceType, 'UNSPECIFIED');
});

await test('Workable prefers the explicit workplace type over the telecommuting flag', async () => {
  const adapter = new WorkableAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              {
                title: 'Engineer',
                shortcode: 'HYBRID1',
                url: 'https://apply.workable.com/acme/j/HYBRID1/',
                telecommuting: false,
                location: { name: 'Pune', telecommuting: false, workplace_type: 'hybrid' },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'workable', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(result.jobs[0]?.locations[0]?.workplaceType, 'HYBRID');
});
