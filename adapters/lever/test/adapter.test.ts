import assert from 'node:assert/strict';
import test from 'node:test';

import { HttpClient } from '@relay/transport';

import { LeverAdapter } from '../src/index.ts';

const context = { signal: new AbortController().signal };

await test('Lever maps public postings, location metadata, and salary ranges', async () => {
  let requestedUrl = '';

  const adapter = new LeverAdapter({
    region: 'eu',
    httpClient: new HttpClient({
      fetch: async (input) => {
        requestedUrl = String(input);

        return new Response(
          JSON.stringify([
            {
              id: 'posting-1',
              text: 'Backend Engineer',
              hostedUrl: 'https://jobs.eu.lever.co/acme/posting-1',
              applyUrl: 'https://jobs.eu.lever.co/acme/posting-1/apply',
              descriptionPlain: 'Own backend services',
              createdAt: 1_798_000_000_000,
              workplaceType: 'hybrid',
              country: 'IN',
              categories: {
                department: 'Engineering',
                team: 'Infrastructure',
                location: 'Pune',
                allLocations: ['Pune', 'Chennai'],
                commitment: 'Full-time',
              },
              salaryRange: {
                min: 1_500_000,
                max: 2_500_000,
                currency: 'INR',
                interval: 'per-year-salary',
              },
            },
          ]),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    {
      provider: 'lever',
      boardId: 'acme',
      careerSiteUrl: 'https://jobs.eu.lever.co/acme',
    },
    undefined,
    context,
  );

  assert.equal(requestedUrl, 'https://api.eu.lever.co/v0/postings/acme?mode=json&skip=0&limit=100');
  assert.equal(result.jobs[0]?.employmentType, 'FULL_TIME');
  assert.equal(result.jobs[0]?.locations.length, 2);
  assert.equal(result.jobs[0]?.locations[0]?.workplaceType, 'HYBRID');
  assert.equal(result.jobs[0]?.locations[0]?.countryCode, 'IN');
  assert.equal(result.jobs[0]?.compensation?.interval, 'YEAR');
  assert.equal(result.jobs[0]?.applicationUrl, 'https://jobs.eu.lever.co/acme/posting-1/apply');
});

await test('Lever verification omits an ambiguous count for a full first page', async () => {
  const adapter = new LeverAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify(
            Array.from({ length: 100 }, (_, index) => ({
              id: `posting-${index}`,
              text: `Engineer ${index}`,
              hostedUrl: `https://jobs.lever.co/acme/posting-${index}`,
            })),
          ),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.verifyBoard({ boardId: 'acme' }, context);

  assert.equal(result.status, 'verified');
  assert.equal(result.jobCount, undefined);
});

await test('Lever offset pagination advances by the number of returned postings', async () => {
  let requestedUrl = '';

  const adapter = new LeverAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        requestedUrl = String(input);

        return new Response(
          JSON.stringify([
            {
              id: 'posting-101',
              text: 'Engineer',
              hostedUrl: 'https://jobs.lever.co/acme/posting-101',
            },
          ]),
          {
            headers: { 'content-type': 'application/json' },
          },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs({ provider: 'lever', boardId: 'acme' }, '100', context);

  assert.equal(requestedUrl, 'https://api.lever.co/v0/postings/acme?mode=json&skip=100&limit=100');
  assert.equal(result.nextCursor, undefined);
});

await test('Lever rejects non-decimal offset cursors before making a request', async () => {
  let requested = false;
  const adapter = new LeverAdapter({
    httpClient: new HttpClient({
      fetch: async () => {
        requested = true;

        return new Response('[]', { headers: { 'content-type': 'application/json' } });
      },
    }),
  });

  for (const cursor of ['1e2', '0x10', '+1', '-1', '1.5', '9007199254740992']) {
    await assert.rejects(
      adapter.fetchJobs({ provider: 'lever', boardId: 'acme' }, cursor, context),
      /Lever cursor is invalid/u,
      `expected ${JSON.stringify(cursor)} to be rejected`,
    );
  }

  assert.equal(requested, false);
});
