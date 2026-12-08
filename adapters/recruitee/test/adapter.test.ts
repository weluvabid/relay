import assert from 'node:assert/strict';
import test from 'node:test';

import { HttpClient } from '@relay/transport';

import { RecruiteeAdapter } from '../src/index.ts';

const context = { signal: new AbortController().signal };

await test('Recruitee maps offers and sends the optional Careers Site token', async () => {
  let requestedUrl = '';
  let authorizationToken: string | null = null;

  const adapter = new RecruiteeAdapter({
    careersSiteToken: 'customer-careers-token',
    httpClient: new HttpClient({
      fetch: async (input, init) => {
        requestedUrl = String(input);
        authorizationToken = new Headers(init?.headers).get('x-careers-sites-token');

        return new Response(
          JSON.stringify({
            offers: [
              {
                id: 9001,
                slug: 'customer-success-manager',
                title: 'Customer Success Manager',
                status: 'published',
                description: '<p>Support customers</p>',
                department: 'Customer Success',
                locations: [
                  {
                    name: 'Amsterdam Office',
                    city: 'Amsterdam',
                    country: 'Netherlands',
                    country_code: 'NL',
                  },
                ],
                employment_type_code: 'fulltime_permanent',
                remote: false,
                hybrid: true,
                published_at: '2026-11-01 09:00:00 UTC',
                careers_url: 'https://acme.com/o/customer-success-manager',
                careers_apply_url: 'https://acme.com/o/customer-success-manager/c/new',
                salary: {
                  min: '50000',
                  max: '65000',
                  period: 'year',
                  currency: 'EUR',
                },
              },
              {
                id: 9002,
                slug: 'draft-role',
                title: 'Draft role',
                status: 'draft',
              },
              {
                id: 9003,
                slug: 'support-specialist',
                title: 'Support Specialist',
                status: 'Published',
                remote: null,
                hybrid: null,
                on_site: null,
                locations: null,
                location: 'Remote Office',
                salary: {
                  min: 0,
                  max: 0,
                  period: 'year',
                  currency: 'USD',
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
    { provider: 'recruitee', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(requestedUrl, 'https://acme.recruitee.com/api/offers/');
  assert.equal(authorizationToken, 'customer-careers-token');
  assert.equal(result.jobs.length, 2);
  assert.equal(result.jobs[0]?.publishedAt, '2026-11-01T09:00:00.000Z');
  assert.equal(result.jobs[0]?.source.externalId, '9001');
  assert.equal(result.jobs[0]?.publishedAt, '2026-11-01T09:00:00.000Z');
  assert.equal(result.jobs[0]?.applicationUrl, 'https://acme.com/o/customer-success-manager/c/new');
  assert.equal(result.jobs[0]?.employmentType, 'FULL_TIME');
  assert.equal(result.jobs[0]?.locations[0]?.workplaceType, 'HYBRID');
  assert.equal(result.jobs[0]?.compensation?.currency, 'EUR');
  assert.equal(result.jobs[1]?.compensation, undefined);
  assert.equal(result.jobs[1]?.locations[0]?.workplaceType, 'UNSPECIFIED');
});

await test('Recruitee supports unauthenticated public boards during transition', async () => {
  const adapter = new RecruiteeAdapter({
    httpClient: new HttpClient({ fetch: async () => new Response('{"offers":[]}') }),
  });

  const verification = await adapter.verifyBoard({ boardId: 'acme' }, context);

  assert.equal(verification.status, 'verified');
});

await test('Recruitee surfaces token enforcement as authentication-required', async () => {
  const adapter = new RecruiteeAdapter({
    httpClient: new HttpClient({
      fetch: async () => new Response('Unauthorized', { status: 401 }),
    }),
  });

  const verification = await adapter.verifyBoard({ boardId: 'acme' }, context);

  assert.equal(verification.status, 'authentication-required');
});
