import assert from 'node:assert/strict';
import test from 'node:test';

import { HttpClient } from '@relay/transport';

import { TeamtailorAdapter } from '../src/index.ts';

const context = { signal: new AbortController().signal };

await test('Teamtailor maps JSON:API relationships using a Public Read token', async () => {
  let requestedUrl = '';
  let authorization: string | null = null;
  let apiVersion: string | null = null;

  const adapter = new TeamtailorAdapter({
    apiToken: 'teamtailor-public-read-token',
    region: 'na',
    httpClient: new HttpClient({
      fetch: async (input, init) => {
        requestedUrl = String(input);
        const headers = new Headers(init?.headers);

        authorization = headers.get('authorization');
        apiVersion = headers.get('x-api-version');

        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'job-1',
                type: 'jobs',
                attributes: {
                  title: 'Staff Engineer',
                  body: '<p>Build reliable systems</p>',
                  'employment-type': 'full_time',
                  'remote-status': 'hybrid',
                  'published-at': '2026-11-01T10:00:00Z',
                  'updated-at': '2026-11-03T10:00:00Z',
                },
                links: {
                  'careersite-job-url': 'https://acme.teamtailor.com/jobs/job-1',
                  'careersite-job-apply-url':
                    'https://acme.teamtailor.com/jobs/job-1/applications/new',
                },
                relationships: {
                  department: { data: { id: 'department-1', type: 'departments' } },
                  locations: { data: [{ id: 'location-1', type: 'locations' }] },
                },
              },
            ],
            included: [
              {
                id: 'department-1',
                type: 'departments',
                attributes: { name: 'Engineering' },
              },
              {
                id: 'location-1',
                type: 'locations',
                attributes: {
                  name: 'Pune Office',
                  city: 'Pune',
                  region: 'Maharashtra',
                  country: 'India',
                  'country-code': 'IN',
                },
              },
            ],
            links: {
              next: 'https://api.na.teamtailor.com/v1/jobs?page%5Bafter%5D=cursor-2&page%5Bsize%5D=30',
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'teamtailor', boardId: 'acme' },
    undefined,
    context,
  );

  const url = new URL(requestedUrl);

  assert.equal(url.origin, 'https://api.na.teamtailor.com');
  assert.equal(url.pathname, '/v1/jobs');
  assert.equal(url.searchParams.get('filter[status]'), 'published');
  assert.equal(url.searchParams.get('include'), 'department,locations');
  assert.equal(url.searchParams.get('page[size]'), '30');
  assert.equal(authorization, 'Token token=teamtailor-public-read-token');
  assert.equal(apiVersion, '20240404');
  assert.equal(result.jobs[0]?.department, 'Engineering');
  assert.equal(result.jobs[0]?.employmentType, 'FULL_TIME');
  assert.equal(result.jobs[0]?.locations[0]?.workplaceType, 'HYBRID');
  assert.equal(result.jobs[0]?.locations[0]?.countryCode, 'IN');
  assert.equal(
    result.jobs[0]?.applicationUrl,
    'https://acme.teamtailor.com/jobs/job-1/applications/new',
  );
  assert.ok(result.nextCursor);
  const nextCursor = new URL(result.nextCursor);

  assert.equal(nextCursor.searchParams.get('page[after]'), 'cursor-2');
  assert.equal(nextCursor.searchParams.get('page[size]'), '30');
  assert.equal(nextCursor.searchParams.get('filter[status]'), 'published');
  assert.equal(nextCursor.searchParams.get('include'), 'department,locations');
});

await test('Teamtailor requires a customer-issued token', async () => {
  const adapter = new TeamtailorAdapter({
    httpClient: new HttpClient({ fetch: async () => new Response('{}') }),
  });

  const verification = await adapter.verifyBoard({ boardId: 'acme' }, context);

  assert.equal(verification.status, 'authentication-required');
});

await test('Teamtailor rejects pagination links that leave the configured API host', async () => {
  const adapter = new TeamtailorAdapter({
    apiToken: 'token',
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            data: [],
            links: { next: 'https://attacker.example/v1/jobs?page%5Bafter%5D=bad' },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  await assert.rejects(
    adapter.fetchJobs({ provider: 'teamtailor', boardId: 'acme' }, undefined, context),
    (error: unknown) =>
      error instanceof Error &&
      error.message === 'Teamtailor pagination cursor points outside the configured jobs endpoint',
  );
});

await test('Teamtailor rejects cursor query parameters that can change pagination semantics', async () => {
  let requested = false;
  const adapter = new TeamtailorAdapter({
    apiToken: 'token',
    region: 'na',
    httpClient: new HttpClient({
      fetch: async () => {
        requested = true;

        return new Response('{}');
      },
    }),
  });
  const oversized = new URL('https://api.na.teamtailor.com/v1/jobs');

  oversized.searchParams.set('page[after]', 'cursor-2');
  oversized.searchParams.set('page[size]', '1000');

  await assert.rejects(
    adapter.fetchJobs({ provider: 'teamtailor', boardId: 'acme' }, oversized.toString(), context),
    /Teamtailor pagination cursor contains invalid pagination state/u,
  );

  const unsupported = new URL('https://api.na.teamtailor.com/v1/jobs');

  unsupported.searchParams.set('page[after]', 'cursor-2');
  unsupported.searchParams.set('page[size]', '30');
  unsupported.searchParams.set('redirect', 'https://attacker.example');

  await assert.rejects(
    adapter.fetchJobs({ provider: 'teamtailor', boardId: 'acme' }, unsupported.toString(), context),
    /Teamtailor pagination cursor contains unsupported query parameters/u,
  );
  assert.equal(requested, false);
});

await test('Teamtailor rejects a posting without a non-empty title as invalid provider data', async () => {
  const adapter = new TeamtailorAdapter({
    apiToken: 'token',
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: 'missing-title',
                type: 'jobs',
                attributes: { title: '   ' },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  await assert.rejects(
    adapter.fetchJobs({ provider: 'teamtailor', boardId: 'acme' }, undefined, context),
    (error: unknown) =>
      error instanceof Error && error.message === 'Teamtailor posting is missing a non-empty title',
  );
});

await test('Teamtailor rejects pagination links containing embedded credentials', async () => {
  const adapter = new TeamtailorAdapter({
    apiToken: 'token',
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            data: [],
            links: {
              next: 'https://user:password@api.teamtailor.com/v1/jobs?page%5Bafter%5D=next',
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  await assert.rejects(
    adapter.fetchJobs({ provider: 'teamtailor', boardId: 'acme' }, undefined, context),
    (error: unknown) =>
      error instanceof Error &&
      error.message === 'Teamtailor pagination cursor points outside the configured jobs endpoint',
  );
});
