import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import test from 'node:test';

import { HttpClient } from '@relay/transport';

import { SmartRecruitersAdapter } from '../src/index.ts';

const context = { signal: new AbortController().signal };

await test('SmartRecruiters enriches public postings with details', async () => {
  let listUrl = '';
  let detailUrl = '';

  const adapter = new SmartRecruitersAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        const requestedUrl = new URL(String(input));

        if (requestedUrl.pathname.endsWith('/postings/74983486')) {
          detailUrl = requestedUrl.toString();

          return new Response(
            JSON.stringify({
              id: '74983486',
              name: 'Platform Engineer',
              releasedDate: '2026-11-19T15:28:46.493Z',
              postingUrl: 'https://jobs.smartrecruiters.com/acme/74983486-platform-engineer',
              applyUrl: 'https://jobs.smartrecruiters.com/acme/74983486-platform-engineer?oga=true',
              location: {
                country: 'IN',
                region: 'Maharashtra',
                city: 'Pune',
                remote: true,
              },
              department: { label: 'Engineering' },
              typeOfEmployment: { label: 'Permanent' },
              jobAd: {
                sections: {
                  jobDescription: {
                    title: 'Job description',
                    text: '<p>Build platform services</p>',
                  },
                  qualifications: {
                    title: 'Qualifications',
                    text: '<p>Experience with distributed systems</p>',
                  },
                  additionalInformation: null,
                },
              },
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        }

        listUrl = requestedUrl.toString();

        return new Response(
          JSON.stringify({
            limit: 100,
            offset: 0,
            totalFound: 1,
            content: [
              {
                id: '74983486',
                name: 'Platform Engineer',
                releasedDate: '2026-11-19T15:28:46.493Z',
                location: {
                  country: 'IN',
                  region: 'Maharashtra',
                  city: 'Pune',
                  remote: true,
                },
                department: { label: 'Engineering' },
                typeOfEmployment: { label: 'Permanent' },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'smartrecruiters', boardId: 'acme' },
    undefined,
    context,
  );

  const listRequest = new URL(listUrl);

  assert.equal(listRequest.pathname, '/v1/companies/acme/postings');
  assert.equal(listRequest.searchParams.get('limit'), '100');
  assert.equal(listRequest.searchParams.get('offset'), '0');
  assert.equal(detailUrl, 'https://api.smartrecruiters.com/v1/companies/acme/postings/74983486');
  assert.equal(result.jobs[0]?.source.externalId, '74983486');
  assert.equal(result.jobs[0]?.department, 'Engineering');
  assert.equal(result.jobs[0]?.employmentType, 'FULL_TIME');
  assert.equal(result.jobs[0]?.locations[0]?.workplaceType, 'REMOTE');
  assert.equal(result.jobs[0]?.locations[0]?.countryCode, 'IN');
  assert.equal(
    result.jobs[0]?.description,
    '<p>Build platform services</p>\n\n<p>Experience with distributed systems</p>',
  );
  assert.equal(
    result.jobs[0]?.applicationUrl,
    'https://jobs.smartrecruiters.com/acme/74983486-platform-engineer?oga=true',
  );
});

await test('SmartRecruiters verification reports totalFound without fetching posting details', async () => {
  const requestedUrls: string[] = [];
  const adapter = new SmartRecruitersAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        requestedUrls.push(url.toString());

        return new Response(
          JSON.stringify({
            limit: 100,
            offset: 0,
            totalFound: 5_084,
            content: Array.from({ length: 100 }, (_, index) => ({
              id: `posting-${index}`,
              name: `Engineer ${index}`,
            })),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.verifyBoard({ boardId: 'BoschGroup' }, context);

  assert.equal(result.status, 'verified');
  assert.equal(result.jobCount, 5_084);
  assert.equal(requestedUrls.length, 1);
  assert.equal(
    requestedUrls[0],
    'https://api.smartrecruiters.com/v1/companies/BoschGroup/postings?limit=100&offset=0',
  );
});

await test('SmartRecruiters advances offset pagination', async () => {
  let listUrl = '';

  const adapter = new SmartRecruitersAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        const requestedUrl = new URL(String(input));

        if (requestedUrl.pathname.endsWith('/postings/posting-101')) {
          return new Response(
            JSON.stringify({
              id: 'posting-101',
              name: 'Engineer',
              postingUrl: 'https://jobs.smartrecruiters.com/acme/posting-101',
              applyUrl: 'https://jobs.smartrecruiters.com/acme/posting-101?oga=true',
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        }

        listUrl = requestedUrl.toString();

        return new Response(
          JSON.stringify({
            limit: 100,
            offset: 100,
            totalFound: 250,
            content: [{ id: 'posting-101', name: 'Engineer' }],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'smartrecruiters', boardId: 'acme' },
    '100',
    context,
  );

  assert.equal(new URL(listUrl).searchParams.get('offset'), '100');
  assert.equal(result.nextCursor, '101');
});

await test('SmartRecruiters bounds concurrent detail requests', async () => {
  let activeRequests = 0;
  let maxActiveRequests = 0;

  const adapter = new SmartRecruitersAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname.endsWith('/postings')) {
          const content = Array.from({ length: 9 }, (_, index) => ({
            id: `posting-${index}`,
            name: `Engineer ${index}`,
          }));

          return new Response(JSON.stringify({ limit: 100, offset: 0, totalFound: 9, content }), {
            headers: { 'content-type': 'application/json' },
          });
        }

        activeRequests += 1;
        maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
        await new Promise((resolve) => setImmediate(resolve));
        activeRequests -= 1;

        const postingId = url.pathname.split('/').at(-1) ?? 'unknown';

        return new Response(
          JSON.stringify({
            id: postingId,
            name: 'Engineer',
            postingUrl: `https://jobs.smartrecruiters.com/acme/${postingId}`,
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'smartrecruiters', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(result.jobs.length, 9);
  assert.equal(result.jobs[0]?.source.externalId, 'posting-0');
  assert.equal(result.jobs[8]?.source.externalId, 'posting-8');
  assert.equal(maxActiveRequests, 4);
});

await test('SmartRecruiters treats a null remote flag as unspecified', async () => {
  const adapter = new SmartRecruitersAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname.endsWith('/postings/null-remote')) {
          return new Response(
            JSON.stringify({
              id: 'null-remote',
              name: 'Engineer',
              postingUrl: 'https://jobs.smartrecruiters.com/acme/null-remote',
              location: { fullLocation: 'Pune', remote: null },
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        }

        return new Response(
          JSON.stringify({
            totalFound: 1,
            content: [{ id: 'null-remote', name: 'Engineer' }],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'smartrecruiters', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(result.jobs[0]?.locations[0]?.workplaceType, 'UNSPECIFIED');
});

await test('SmartRecruiters fills null detail location fields from the listing response', async () => {
  const adapter = new SmartRecruitersAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname.endsWith('/postings/listing-fallback')) {
          return new Response(
            JSON.stringify({
              id: 'listing-fallback',
              name: 'Engineer',
              postingUrl: 'https://jobs.smartrecruiters.com/acme/listing-fallback',
              location: { fullLocation: 'Pune, India', country: 'IN', remote: true },
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        }

        return new Response(
          JSON.stringify({
            totalFound: 1,
            content: [
              {
                id: 'listing-fallback',
                name: 'Engineer',
                location: { fullLocation: '', country: null, remote: null },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'smartrecruiters', boardId: 'acme' },
    undefined,
    context,
  );

  assert.equal(result.jobs[0]?.locations[0]?.name, 'Pune, India');
  assert.equal(result.jobs[0]?.locations[0]?.countryCode, 'IN');
});

await test('SmartRecruiters rejects a detail response for a different posting ID', async () => {
  const adapter = new SmartRecruitersAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname.endsWith('/postings/expected-id')) {
          return new Response(JSON.stringify({ id: 'different-id', name: 'Engineer' }), {
            headers: { 'content-type': 'application/json' },
          });
        }

        return new Response(
          JSON.stringify({
            totalFound: 1,
            content: [{ id: 'expected-id', name: 'Engineer' }],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  await assert.rejects(
    adapter.fetchJobs({ provider: 'smartrecruiters', boardId: 'acme' }, undefined, context),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes('detail ID does not match the requested posting'),
  );
});

await test('SmartRecruiters rejects pagination pages that skip records or repeat an offset', async () => {
  const adapter = new SmartRecruitersAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            limit: 100,
            offset: 100,
            totalFound: 250,
            content: [],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  await assert.rejects(
    adapter.fetchJobs({ provider: 'smartrecruiters', boardId: 'acme' }, '0', context),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes('response offset does not match the requested offset'),
  );

  const emptyPage = new SmartRecruitersAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            limit: 100,
            offset: 0,
            totalFound: 1,
            content: [],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    }),
  });

  await assert.rejects(
    emptyPage.fetchJobs({ provider: 'smartrecruiters', boardId: 'acme' }, undefined, context),
    (error: unknown) =>
      error instanceof Error && error.message.includes('inconsistent pagination page'),
  );
});

await test('SmartRecruiters rejects non-decimal offset cursors before making a request', async () => {
  let requested = false;
  const adapter = new SmartRecruitersAdapter({
    httpClient: new HttpClient({
      fetch: async () => {
        requested = true;

        return new Response('{}', { headers: { 'content-type': 'application/json' } });
      },
    }),
  });

  for (const cursor of ['0x64', '1e2', '+100', ' 100', '', '-1', '9007199254740992']) {
    await assert.rejects(
      adapter.fetchJobs({ provider: 'smartrecruiters', boardId: 'acme' }, cursor, context),
      /SmartRecruiters cursor is invalid/u,
      `Expected cursor ${JSON.stringify(cursor)} to be rejected`,
    );
  }

  assert.equal(requested, false);
});

await test('SmartRecruiters parses and normalizes the Bosch production detail response', async () => {
  const detailFixture = JSON.parse(
    await readFile(new URL('./fixtures/bosch-detail.json', import.meta.url), 'utf8'),
  ) as Record<string, unknown>;
  const detailId = String(detailFixture.id);
  const detailUrl = String(detailFixture.postingUrl);
  const applicationUrl = String(detailFixture.applyUrl);

  const adapter = new SmartRecruitersAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname.endsWith(`/postings/${detailId}`)) {
          return new Response(JSON.stringify(detailFixture), {
            headers: { 'content-type': 'application/json' },
          });
        }

        return new Response(
          JSON.stringify({
            limit: 100,
            offset: 0,
            totalFound: 1,
            content: [
              {
                id: detailId,
                name: detailFixture.name,
                releasedDate: detailFixture.releasedDate,
                location: detailFixture.location,
                typeOfEmployment: detailFixture.typeOfEmployment,
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'smartrecruiters', boardId: 'BoschGroup' },
    undefined,
    context,
  );
  const job = result.jobs[0];

  assert.ok(job);
  assert.equal(job.source.externalId, detailId);
  assert.equal(job.title, 'Maintenance Engineer Epitaxy/RTP (w/m/div.)');
  assert.equal(job.source.canonicalUrl, detailUrl);
  assert.equal(job.applicationUrl, applicationUrl);
  assert.equal(job.employmentType, 'FULL_TIME');
  assert.equal(job.locations[0]?.name, 'Dresden, SN, Germany');
  assert.equal(job.locations[0]?.city, 'Dresden');
  assert.equal(job.locations[0]?.region, 'SN');
  assert.equal(job.locations[0]?.countryCode, 'DE');
  assert.match(job.description ?? '', /Instandhalter Epitaxy/u);
  assert.match(job.description ?? '', /Facharbeiterausbildung/u);
  assert.match(job.description ?? '', /Julia Ogasa/u);
  assert.match(job.description ?? '', /Bei Bosch gestalten wir Zukunft/u);
});

await test('SmartRecruiters parses and normalizes the Bosch production detail response', async () => {
  const detailFixture = JSON.parse(
    await readFile(new URL('./fixtures/bosch-detail.json', import.meta.url), 'utf8'),
  ) as Record<string, unknown>;
  const detailId = String(detailFixture.id);
  const detailUrl = String(detailFixture.postingUrl);
  const applicationUrl = String(detailFixture.applyUrl);

  const adapter = new SmartRecruitersAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname.endsWith(`/postings/${detailId}`)) {
          return new Response(JSON.stringify(detailFixture), {
            headers: { 'content-type': 'application/json' },
          });
        }

        return new Response(
          JSON.stringify({
            limit: 100,
            offset: 0,
            totalFound: 1,
            content: [
              {
                id: detailId,
                name: detailFixture.name,
                releasedDate: detailFixture.releasedDate,
                location: detailFixture.location,
                typeOfEmployment: detailFixture.typeOfEmployment,
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    { provider: 'smartrecruiters', boardId: 'BoschGroup' },
    undefined,
    context,
  );
  const job = result.jobs[0];

  assert.ok(job);
  assert.equal(job.source.externalId, detailId);
  assert.equal(job.title, 'Maintenance Engineer Epitaxy/RTP (w/m/div.)');
  assert.equal(job.source.canonicalUrl, detailUrl);
  assert.equal(job.applicationUrl, applicationUrl);
  assert.equal(job.employmentType, 'FULL_TIME');
  assert.equal(job.locations[0]?.name, 'Dresden, SN, Germany');
  assert.equal(job.locations[0]?.city, 'Dresden');
  assert.equal(job.locations[0]?.region, 'SN');
  assert.equal(job.locations[0]?.countryCode, 'DE');
  assert.match(job.description ?? '', /Instandhalter Epitaxy/u);
  assert.match(job.description ?? '', /Facharbeiterausbildung/u);
  assert.match(job.description ?? '', /Julia Ogasa/u);
  assert.match(job.description ?? '', /Bei Bosch gestalten wir Zukunft/u);
});
