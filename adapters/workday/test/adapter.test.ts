import assert from 'node:assert/strict';
import test from 'node:test';

import { HttpClient } from '@relay/transport';

import { WorkdayAdapter } from '../src/index.ts';

const context = { signal: new AbortController().signal };

await test('Workday derives the tenant and site from a public career URL', async () => {
  let requestedUrl = '';
  let requestBody: unknown;

  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async (input, init) => {
        requestedUrl = String(input);
        requestBody = JSON.parse(String(init?.body));

        return new Response(
          JSON.stringify({
            total: 21,
            jobPostings: [
              {
                title: 'Senior Engineer',
                externalPath: '/job/Pune/Senior-Engineer_JR123',
                locationsText: 'Pune, India',
                postedOn: 'Posted 2 Days Ago',
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const result = await adapter.fetchJobs(
    {
      provider: 'workday',
      boardId: 'NVIDIAExternalCareerSite',
      careerSiteUrl: 'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite',
    },
    undefined,
    context,
  );

  assert.equal(
    requestedUrl,
    'https://nvidia.wd5.myworkdayjobs.com/wday/cxs/nvidia/NVIDIAExternalCareerSite/jobs',
  );
  assert.deepEqual(requestBody, {
    appliedFacets: {},
    limit: 20,
    offset: 0,
    searchText: '',
  });
  assert.equal(result.jobs[0]?.source.externalId, '/job/Pune/Senior-Engineer_JR123');
  assert.equal(
    result.jobs[0]?.applicationUrl,
    'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite/job/Pune/Senior-Engineer_JR123',
  );
  assert.equal(result.jobs[0]?.publishedAt, undefined);
  assert.equal(result.nextCursor, '20');
});

await test('Workday advances offset by its fixed page size', async () => {
  let requestBody: { offset: number } | undefined;

  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async (_input, init) => {
        requestBody = JSON.parse(String(init?.body)) as { offset: number };

        return new Response(JSON.stringify({ total: 0, jobPostings: [] }), {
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
