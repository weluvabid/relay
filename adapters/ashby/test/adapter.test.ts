import assert from 'node:assert/strict';
import test from 'node:test';

import { AdapterError } from '@relay/adapter-sdk';
import { HttpClient } from '@relay/transport';

import { AshbyAdapter } from '../src/index.ts';

const context = { signal: new AbortController().signal };

await test('Ashby fetches the public job board API and normalizes published jobs', async () => {
  let requestedUrl = '';

  const adapter = new AshbyAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        requestedUrl = String(input);

        return new Response(
          JSON.stringify({
            jobs: [
              {
                id: 'job-1',
                title: 'Senior Engineer',
                location: 'Pune',
                secondaryLocations: [{ location: 'Chennai' }],
                department: 'Engineering',
                team: 'Platform',
                isListed: true,
                isRemote: true,
                workplaceType: 'Hybrid',
                employmentType: 'FullTime',
                descriptionPlain: 'Build reliable systems',
                publishedAt: '2026-11-01T10:00:00.000Z',
                jobUrl: 'https://jobs.ashbyhq.com/acme/job-1',
                applyUrl: 'https://jobs.ashbyhq.com/acme/job-1/application',
                compensation: {
                  compensationTiers: [
                    {
                      components: [
                        {
                          compensationType: 'Salary',
                          interval: '1 YEAR',
                          currencyCode: 'INR',
                          minValue: 2_000_000,
                          maxValue: 3_000_000,
                        },
                      ],
                    },
                  ],
                },
              },
              {
                id: 'job-hidden',
                title: 'Hidden role',
                isListed: false,
                jobUrl: 'https://jobs.ashbyhq.com/acme/hidden',
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'ashby', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(
    requestedUrl,
    'https://api.ashbyhq.com/posting-api/job-board/acme?includeCompensation=true',
  );
  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0]?.source.externalId, 'job-1');
  assert.equal(result.jobs[0]?.employmentType, 'FULL_TIME');
  assert.equal(result.jobs[0]?.locations.length, 2);
  assert.equal(result.jobs[0]?.locations[0]?.workplaceType, 'HYBRID');
  assert.deepEqual(result.jobs[0]?.compensation, {
    currency: 'INR',
    minAmount: 2_000_000,
    maxAmount: 3_000_000,
    interval: 'YEAR',
  });
});

await test('Ashby accepts null remote classification without inventing a workplace type', async () => {
  const adapter = new AshbyAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              {
                id: 'job-unknown-remote',
                title: 'Engineer',
                location: 'Remote or Pune',
                isRemote: null,
                jobUrl: 'https://jobs.ashbyhq.com/acme/job-unknown-remote',
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'ashby', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0]?.locations[0]?.workplaceType, 'UNSPECIFIED');

  const verification = await adapter.verifyBoard({ boardId: 'acme' }, context);

  assert.equal(verification.status, 'verified');
  assert.equal(verification.jobCount, 1);
});

await test('Ashby verifies an empty public board as verified', async () => {
  const adapter = new AshbyAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(JSON.stringify({ jobs: [] }), {
          headers: { 'content-type': 'application/json' },
        }),
    }),
  });

  const verification = await adapter.verifyBoard({ boardId: 'empty-board' }, context);

  assert.equal(verification.status, 'verified');
  assert.equal(verification.jobCount, 0);
});

await test('Ashby maps 404 and 429 responses to provider-specific errors', async () => {
  const missingBoard = new AshbyAdapter({
    httpClient: new HttpClient({
      fetch: async () => new Response('Not Found', { status: 404 }),
    }),
  });
  const missingVerification = await missingBoard.verifyBoard({ boardId: 'missing-board' }, context);

  assert.equal(missingVerification.status, 'not-found');

  const rateLimited = new AshbyAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response('Too Many Requests', {
          status: 429,
          headers: { 'retry-after': '5' },
        }),
    }),
  });

  await assert.rejects(
    rateLimited.fetchJobs({ provider: 'ashby', boardId: 'acme' }, undefined, context),
    (error: unknown) =>
      error instanceof AdapterError &&
      error.code === 'RATE_LIMITED' &&
      error.retryAfterMs === 5_000,
  );
});

await test('Ashby tolerates null optional listing and location metadata', async () => {
  const adapter = new AshbyAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              {
                id: 'job-null-optionals',
                title: 'Engineer',
                isListed: null,
                isRemote: null,
                secondaryLocations: null,
                jobUrl: 'https://jobs.ashbyhq.com/acme/job-null-optionals',
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'ashby', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0]?.locations.length, 0);
});

await test('Ashby does not misclassify the combined isRemote flag as fully remote', async () => {
  const adapter = new AshbyAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              {
                id: 'job-ambiguous-remote',
                title: 'Engineer',
                isRemote: true,
                location: 'Pune',
                jobUrl: 'https://jobs.ashbyhq.com/acme/job-ambiguous-remote',
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'ashby', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(result.jobs[0]?.locations[0]?.workplaceType, 'UNSPECIFIED');
});

await test('Ashby normalizes country names, ISO alpha-3 and numeric country codes to alpha-2', async () => {
  const adapter = new AshbyAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              {
                id: 'country-name',
                title: 'Engineer',
                location: 'New York',
                address: { postalAddress: { addressCountry: 'United States' } },
                jobUrl: 'https://jobs.ashbyhq.com/acme/country-name',
              },
              {
                id: 'country-alpha3',
                title: 'Engineer',
                location: 'Chennai',
                address: { postalAddress: { addressCountry: 'IND' } },
                jobUrl: 'https://jobs.ashbyhq.com/acme/country-alpha3',
              },
              {
                id: 'country-numeric',
                title: 'Engineer',
                location: 'Singapore',
                address: { postalAddress: { addressCountry: '702' } },
                jobUrl: 'https://jobs.ashbyhq.com/acme/country-numeric',
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'ashby', boardId: 'acme' },
    undefined,
    context,
  );

  assert.deepEqual(
    result.jobs.map((job) => job.locations[0]?.countryCode),
    ['US', 'IN', 'SG'],
  );
});

await test('Ashby accepts responses above the shared 10 MiB transport default within its 32 MiB cap', async () => {
  const padding = 'x'.repeat(10 * 1024 * 1024 + 128);
  const adapter = new AshbyAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            padding,
            jobs: [
              {
                id: 'large-job',
                title: 'Engineer',
                jobUrl: 'https://jobs.ashbyhq.com/acme/large-job',
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'ashby', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(result.jobs.length, 1);
});
