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

await test('Workable normalizes component-only locations and respects hidden-location flags', async () => {
  const adapter = new WorkableAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              {
                title: 'Engineer - Paris',
                shortcode: 'PARIS1',
                url: 'https://apply.workable.com/acme/j/PARIS1/',
                telecommuting: false,
                locations: [
                  {
                    country: 'France',
                    countryCode: 'FR',
                    city: 'Paris',
                    region: 'Île-de-France',
                    hidden: false,
                  },
                ],
              },
              {
                title: 'Engineer - Confidential',
                shortcode: 'HIDDEN1',
                url: 'https://apply.workable.com/acme/j/HIDDEN1/',
                telecommuting: true,
                locations: [
                  {
                    country: 'United States',
                    countryCode: 'US',
                    city: 'New York',
                    region: 'New York',
                    hidden: true,
                  },
                ],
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

  const paris = result.jobs.find((job) => job.source.externalId === 'PARIS1');
  const hidden = result.jobs.find((job) => job.source.externalId === 'HIDDEN1');

  assert.deepEqual(paris?.locations, [
    {
      name: 'Paris, Île-de-France, France',
      city: 'Paris',
      region: 'Île-de-France',
      countryCode: 'FR',
      workplaceType: 'UNSPECIFIED',
    },
  ]);
  assert.deepEqual(hidden?.locations, [
    {
      countryCode: 'US',
      workplaceType: 'REMOTE',
    },
  ]);
});

await test('Workable rejects unsupported pagination cursors', async () => {
  const adapter = new WorkableAdapter({
    httpClient: new HttpClient({ fetch: async () => new Response('{}') }),
  });

  await assert.rejects(
    adapter.fetchJobs({ provider: 'workable', boardId: 'acme' }, '2', context),
    (error: unknown) =>
      error instanceof Error &&
      error.message === 'Workable widget endpoint does not expose a supported pagination cursor',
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
