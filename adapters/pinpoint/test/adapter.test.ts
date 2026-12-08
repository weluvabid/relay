import assert from 'node:assert/strict';
import test from 'node:test';

import { HttpClient } from '@relay/transport';

import { PinpointAdapter } from '../src/index.ts';

const context = { signal: new AbortController().signal };

await test('Pinpoint reads postings.json and preserves published compensation', async () => {
  let requestedUrl = '';

  const adapter = new PinpointAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        requestedUrl = String(input);

        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'posting-uuid',
                title: 'Product Engineer',
                url: 'https://acme.pinpointhq.com/en/postings/posting-uuid',
                path: '/en/postings/posting-uuid',
                description: '<p>Build products</p>',
                employment_type: 'full_time',
                workplace_type: 'remote',
                compensation_visible: true,
                compensation_minimum: 1_000_000,
                compensation_maximum: 1_500_000,
                compensation_currency: 'INR',
                compensation_frequency: 'year',
                department: { name: 'Product' },
                division: { name: 'Engineering' },
                location: {
                  name: 'India',
                  city: 'Pune',
                  province: 'Maharashtra',
                  country_code: 'IN',
                },
              },
              {
                id: 'posting-2',
                title: 'Designer',
                url: 'https://acme.pinpointhq.com/postings/posting-2',
                employment_type: 'fixed_term_full_time',
                workplace_type: 'hybrid',
                compensation_visible: null,
                compensation_minimum: 100_000,
                compensation_maximum: 200_000,
                compensation_currency: 'USD',
                job: {
                  department: { id: 'department-2', name: 'Creative' },
                  division: { id: 'division-2', name: 'Design' },
                },
                location: { id: 'location-2', name: 'London', country: 'GB' },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'pinpoint', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(requestedUrl, 'https://acme.pinpointhq.com/postings.json');
  assert.equal(result.jobs[0]?.source.externalId, 'posting-uuid');
  assert.equal(result.jobs[0]?.department, 'Product');
  assert.equal(result.jobs[0]?.team, 'Engineering');
  assert.equal(result.jobs[0]?.locations[0]?.workplaceType, 'REMOTE');
  assert.equal(result.jobs[0]?.locations[0]?.city, 'Pune');
  assert.equal(result.jobs[0]?.locations[0]?.region, 'Maharashtra');
  assert.equal(result.jobs[0]?.locations[0]?.countryCode, 'IN');
  assert.equal(result.jobs[0]?.compensation?.interval, 'YEAR');
  assert.equal(result.jobs[1]?.department, 'Creative');
  assert.equal(result.jobs[1]?.team, 'Design');
  assert.equal(result.jobs[1]?.employmentType, 'CONTRACT');
  assert.equal(result.jobs[1]?.compensation, undefined);
  assert.equal(result.jobs[1]?.locations[0]?.workplaceType, 'HYBRID');
  assert.equal(result.jobs[1]?.locations[0]?.countryCode, 'GB');
});

await test('Pinpoint does not invent compensation when the employer hides it', async () => {
  const adapter = new PinpointAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: 12,
                title: 'Designer',
                url: 'https://acme.pinpointhq.com/postings/12',
                compensation_visible: false,
                compensation_minimum: 0,
                compensation_maximum: 0,
                compensation_currency: 'USD',
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'pinpoint', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(result.jobs[0]?.compensation, undefined);
});
