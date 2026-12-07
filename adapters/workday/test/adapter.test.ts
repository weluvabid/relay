import assert from 'node:assert/strict';
import test from 'node:test';

import { AdapterError } from '@relay/adapter-sdk';
import { HttpClient } from '@relay/transport';

import { WorkdayAdapter } from '../src/index.ts';

const context = { signal: new AbortController().signal };

await test('Workday fetches complete posting details and derives the tenant and site from the career URL', async () => {
  const requested: string[] = [];
  let requestBody: unknown;

  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async (input, init) => {
        const url = new URL(String(input));

        requested.push(`${init?.method ?? 'GET'} ${url.toString()}`);

        if (url.pathname.endsWith('/jobs')) {
          requestBody = JSON.parse(String(init?.body));

          return new Response(
            JSON.stringify({
              total: 21,
              jobPostings: [
                {
                  title: 'Senior Engineer (summary)',
                  externalPath: '/job/Pune/Senior-Engineer_JR123',
                  locationsText: 'Pune, India',
                  remoteType: 'Hybrid',
                  postedOn: 'Posted 2 Days Ago',
                },
              ],
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        }

        return new Response(
          JSON.stringify({
            jobPostingInfo: {
              title: 'Senior Engineer',
              jobDescription: '<p>Build reliable systems</p>',
              location: 'Pune, India',
              additionalLocations: ['Singapore'],
              startDate: '2026-11-20',
              timeType: 'Full time',
              jobReqId: 'JR123',
              remoteType: 'Hybrid',
              externalUrl: 'https://nvidia.wd5.myworkdayjobs.com/apply/JR123',
              jobRequisitionLocation: { country: { alpha2Code: 'IN' } },
            },
            hiringOrganization: { name: 'NVIDIA' },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    {
      provider: 'workday',
      boardId: 'nvidiaexternalcareersite',
      careerSiteUrl: 'https://NVIDIA.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite',
    },
    undefined,
    context,
  );

  assert.deepEqual(requested, [
    'POST https://nvidia.wd5.myworkdayjobs.com/wday/cxs/NVIDIA/NVIDIAExternalCareerSite/jobs',
    'GET https://nvidia.wd5.myworkdayjobs.com/wday/cxs/NVIDIA/NVIDIAExternalCareerSite' +
      '/job/Pune/Senior-Engineer_JR123',
  ]);
  assert.deepEqual(requestBody, {
    appliedFacets: {},
    limit: 20,
    offset: 0,
    searchText: '',
  });
  assert.equal(result.jobs[0]?.title, 'Senior Engineer');
  assert.equal(result.jobs[0]?.source.externalId, 'JR123');
  assert.equal(
    result.jobs[0]?.source.canonicalUrl,
    'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite' +
      '/job/Pune/Senior-Engineer_JR123',
  );
  assert.equal(result.jobs[0]?.applicationUrl, 'https://nvidia.wd5.myworkdayjobs.com/apply/JR123');
  assert.equal(result.jobs[0]?.description, '<p>Build reliable systems</p>');
  assert.equal(result.jobs[0]?.employmentType, 'FULL_TIME');
  assert.equal(result.jobs[0]?.publishedAt, '2026-11-20T00:00:00.000Z');
  assert.equal(result.jobs[0]?.locations.length, 2);
  assert.equal(result.jobs[0]?.locations[0]?.workplaceType, 'HYBRID');
  assert.equal(result.jobs[0]?.locations[0]?.countryCode, 'IN');
  assert.equal(result.jobs[0]?.locations[1]?.countryCode, undefined);
  assert.equal(result.nextCursor, 'v1:20:21');
});

await test('Workday bounds detail requests to two concurrent calls', async () => {
  let activeRequests = 0;
  let maxActiveRequests = 0;

  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname.endsWith('/jobs')) {
          return new Response(
            JSON.stringify({
              total: 3,
              jobPostings: [1, 2, 3].map((id) => ({
                title: `Engineer ${id}`,
                externalPath: `/job/Pune/Engineer_${id}`,
              })),
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        }

        activeRequests += 1;
        maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
        await new Promise((resolve) => setTimeout(resolve, 2));
        activeRequests -= 1;

        return new Response(
          JSON.stringify({ jobPostingInfo: { title: 'Engineer', location: 'Pune' } }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    {
      provider: 'workday',
      boardId: 'AcmeCareers',
      careerSiteUrl: 'https://acme.wd1.myworkdayjobs.com/AcmeCareers',
    },
    undefined,
    context,
  );

  assert.equal(result.jobs.length, 3);
  assert.equal(maxActiveRequests, 2);
});

await test('Workday carries the first-page total when later pages report total zero', async () => {
  const offsets: number[] = [];
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async (input, init) => {
        const url = new URL(String(input));

        if (url.pathname.endsWith('/jobs')) {
          const body = JSON.parse(String(init?.body)) as { offset: number };

          offsets.push(body.offset);

          return new Response(
            JSON.stringify({
              total: body.offset === 0 ? 40 : 0,
              jobPostings: Array.from({ length: 20 }, (_, index) => ({
                title: `Engineer ${body.offset + index}`,
                externalPath: `/job/Pune/Engineer_${body.offset + index}`,
              })),
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        }

        return new Response(
          JSON.stringify({ jobPostingInfo: { title: 'Engineer', location: 'Pune' } }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const board = {
    provider: 'workday' as const,
    boardId: 'AcmeCareers',
    careerSiteUrl: 'https://acme.wd1.myworkdayjobs.com/AcmeCareers',
  };
  const firstPage = await adapter.fetchJobs(board, undefined, context);
  const secondPage = await adapter.fetchJobs(board, firstPage.nextCursor, context);

  assert.equal(firstPage.jobs.length, 20);
  assert.equal(firstPage.nextCursor, 'v1:20:40');
  assert.equal(secondPage.jobs.length, 20);
  assert.equal(secondPage.nextCursor, undefined);
  assert.deepEqual(offsets, [0, 20]);
});

await test('Workday advances offset by its fixed page size', async () => {
  let requestBody: { offset: number } | undefined;

  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async (_input, init) => {
        requestBody = JSON.parse(String(init?.body)) as { offset: number };

        return new Response(JSON.stringify({ total: null, jobPostings: [] }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    }),
  });

  await adapter.fetchJobs(
    {
      provider: 'workday',
      boardId: 'AcmeCareers',
      careerSiteUrl: 'https://acme.wd1.myworkdayjobs.com/AcmeCareers',
    },
    '40',
    context,
  );

  assert.equal(requestBody?.offset, 40);
});

await test('Workday rejects non-Workday career URLs before making a request', async () => {
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({ fetch: async () => new Response('{}') }),
  });

  await assert.rejects(
    adapter.fetchJobs(
      {
        provider: 'workday',
        boardId: 'acme',
        careerSiteUrl: 'https://careers.example.com/jobs',
      },
      undefined,
      context,
    ),
    (error: unknown) =>
      error instanceof Error && error.message.includes('public *.myworkdayjobs.com host'),
  );
});

await test('Workday refuses to silently truncate boards at the observed 2,000-result cap', async () => {
  let requested = false;
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async () => {
        requested = true;

        return new Response(
          JSON.stringify({
            total: 2_000,
            jobPostings: [{ title: 'Engineer', externalPath: '/job/Remote/Engineer_JR1' }],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  await assert.rejects(
    adapter.fetchJobs(
      {
        provider: 'workday',
        boardId: 'AcmeCareers',
        careerSiteUrl: 'https://acme.wd1.myworkdayjobs.com/AcmeCareers',
      },
      undefined,
      context,
    ),
    (error: unknown) =>
      error instanceof AdapterError &&
      error.code === 'UNSUPPORTED_OPERATION' &&
      error.message.includes('complete ingestion requires facet partitioning'),
  );

  assert.equal(requested, true);

  const verification = await adapter.verifyBoard(
    {
      boardId: 'AcmeCareers',
      careerSiteUrl: 'https://acme.wd1.myworkdayjobs.com/AcmeCareers',
    },
    context,
  );

  assert.equal(verification.status, 'unsupported');
});

await test('Workday refuses to page beyond 2,000 when the provider omits a reliable total', async () => {
  let requested = false;
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async () => {
        requested = true;

        return new Response(JSON.stringify({ total: null, jobPostings: [] }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    }),
  });

  await assert.rejects(
    adapter.fetchJobs(
      {
        provider: 'workday',
        boardId: 'AcmeCareers',
        careerSiteUrl: 'https://acme.wd1.myworkdayjobs.com/AcmeCareers',
      },
      '2000',
      context,
    ),
    (error: unknown) =>
      error instanceof AdapterError &&
      error.code === 'UNSUPPORTED_OPERATION' &&
      error.message.includes('complete ingestion requires facet partitioning'),
  );

  assert.equal(requested, false);
});

await test('Workday rejects non-HTTPS and malformed shard career URLs', async () => {
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({ fetch: async () => new Response('{}') }),
  });

  for (const careerSiteUrl of [
    'http://acme.wd1.myworkdayjobs.com/AcmeCareers',
    'https://acme.foo.myworkdayjobs.com/AcmeCareers',
  ]) {
    await assert.rejects(
      adapter.fetchJobs(
        { provider: 'workday', boardId: 'AcmeCareers', careerSiteUrl },
        undefined,
        context,
      ),
      (error: unknown) => error instanceof AdapterError && error.code === 'INVALID_RESPONSE',
    );
  }
});

await test('Workday rejects a board ID that does not match the career-site path', async () => {
  let requested = false;
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async () => {
        requested = true;

        return new Response('{}');
      },
    }),
  });

  await assert.rejects(
    adapter.fetchJobs(
      {
        provider: 'workday',
        boardId: 'DifferentSite',
        careerSiteUrl: 'https://acme.wd1.myworkdayjobs.com/AcmeCareers',
      },
      undefined,
      context,
    ),
    (error: unknown) =>
      error instanceof AdapterError &&
      error.message === 'Workday boardId must match the site identifier in careerSiteUrl',
  );

  assert.equal(requested, false);
});
