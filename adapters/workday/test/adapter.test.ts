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
                ...Array.from({ length: 19 }, (_, index) => ({
                  title: `Engineer ${index + 1}`,
                  externalPath: `/job/Pune/Engineer_${index + 1}`,
                })),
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
              jobReqId: url.pathname.endsWith('/Senior-Engineer_JR123') ? 'JR123' : null,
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

  assert.equal(
    requested[0],
    'POST https://nvidia.wd5.myworkdayjobs.com/wday/cxs/NVIDIA/NVIDIAExternalCareerSite/jobs',
  );
  assert.equal(
    requested[1],
    'GET https://nvidia.wd5.myworkdayjobs.com/wday/cxs/NVIDIA/NVIDIAExternalCareerSite' +
      '/job/Pune/Senior-Engineer_JR123',
  );
  assert.equal(requested.length, 21);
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
  assert.ok(result.nextCursor?.startsWith('v2:'));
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
  const firstCursor = firstPage.nextCursor;

  if (firstCursor === undefined) {
    throw new Error('Expected a Workday continuation cursor');
  }

  assert.ok(firstCursor.startsWith('v2:'));
  const cursorPayload = JSON.parse(
    Buffer.from(firstCursor.slice(3), 'base64url').toString('utf8'),
  ) as {
    pendingQueries: Array<{ offset: number; total?: number }>;
  };

  assert.deepEqual(cursorPayload.pendingQueries[0], {
    appliedFacets: {},
    offset: 20,
    total: 40,
    expectedTotal: 40,
    depth: 0,
  });
  assert.equal(secondPage.jobs.length, 20);
  assert.equal(secondPage.nextCursor, undefined);
  assert.deepEqual(offsets, [0, 20]);
});

await test('Workday accepts legacy numeric cursors and preserves their offsets', async () => {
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

await test('Workday resumes persisted v1 cursors', async () => {
  let requestOffset: number | undefined;
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async (input, init) => {
        const url = new URL(String(input));

        if (!url.pathname.endsWith('/jobs')) {
          return new Response(
            JSON.stringify({ jobPostingInfo: { title: 'Engineer', location: 'Pune' } }),
            { headers: { 'content-type': 'application/json' } },
          );
        }

        requestOffset = (JSON.parse(String(init?.body)) as { offset: number }).offset;

        return new Response(
          JSON.stringify({
            total: 60,
            jobPostings: Array.from({ length: 20 }, (_, index) => ({
              title: `Engineer ${40 + index}`,
              externalPath: `/job/Engineer_${40 + index}`,
            })),
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  const page = await adapter.fetchJobs(
    {
      provider: 'workday',
      boardId: 'AcmeCareers',
      careerSiteUrl: 'https://acme.wd1.myworkdayjobs.com/AcmeCareers',
    },
    'v1:40:60',
    context,
  );

  assert.equal(requestOffset, 40);
  assert.equal(page.jobs.length, 20);
  assert.equal(page.nextCursor, undefined);
});

await test('Workday rejects a short page before the reported result total', async () => {
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            total: 50,
            jobPostings: Array.from({ length: 10 }, (_, index) => ({
              title: `Engineer ${index}`,
              externalPath: `/job/Engineer_${index}`,
            })),
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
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
      error.code === 'INVALID_RESPONSE' &&
      error.message.includes('page size does not match the expected result window'),
  );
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

await test('Workday partitions large boards by facets and resumes each partition from an opaque cursor', async () => {
  const requests: Array<{ appliedFacets: Record<string, string[]>; offset: number }> = [];
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async (input, init) => {
        const url = new URL(String(input));

        if (url.pathname.endsWith('/jobs')) {
          const body = JSON.parse(String(init?.body)) as {
            appliedFacets: Record<string, string[]>;
            offset: number;
          };

          requests.push(body);

          if (Object.keys(body.appliedFacets).length === 0) {
            return new Response(
              JSON.stringify({
                total: 2_000,
                jobPostings: Array.from({ length: 20 }, (_, index) => ({
                  title: `Root Engineer ${index}`,
                  externalPath: `/job/Pune/Root-Engineer_${index}`,
                })),
                facets: [
                  {
                    facetParameter: 'jobFamilyGroup',
                    values: [
                      { id: 'engineering', count: 1_200 },
                      { id: 'operations', count: 1_200 },
                    ],
                  },
                  {
                    facetParameter: 'workerSubType',
                    values: [
                      { id: 'regular', count: 1_200 },
                      { id: 'temporary', count: 1_200 },
                    ],
                  },
                  {
                    facetParameter: 'timeType',
                    values: [
                      { id: 'full-time', count: 1_200 },
                      { id: 'part-time', count: 1_200 },
                    ],
                  },
                ],
              }),
              { headers: { 'content-type': 'application/json' } },
            );
          }

          const [partition] = body.appliedFacets.jobFamilyGroup ?? [];

          return new Response(
            JSON.stringify({
              total: 1,
              jobPostings: [
                {
                  title: `${partition} Engineer`,
                  externalPath: `/job/Pune/${partition}_JR${partition === 'engineering' ? 1 : 2}`,
                },
              ],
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

  assert.equal(firstPage.jobs.length, 20);
  assert.ok(firstPage.nextCursor?.startsWith('v2:'));
  const firstPartition = await adapter.fetchJobs(board, firstPage.nextCursor, context);

  assert.equal(firstPartition.jobs.length, 1);
  assert.ok(firstPartition.nextCursor?.startsWith('v2:'));
  const secondPartition = await adapter.fetchJobs(board, firstPartition.nextCursor, context);

  assert.equal(secondPartition.jobs.length, 1);
  assert.equal(secondPartition.nextCursor, undefined);
  assert.deepEqual(
    requests.map(({ appliedFacets, offset }) => ({ appliedFacets, offset })),
    [
      { appliedFacets: {}, offset: 0 },
      { appliedFacets: { jobFamilyGroup: ['engineering'] }, offset: 0 },
      { appliedFacets: { jobFamilyGroup: ['operations'] }, offset: 0 },
    ],
  );
});

await test('Workday recursively partitions a facet value that remains above the query cap', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async (input, init) => {
        const url = new URL(String(input));

        if (url.pathname.endsWith('/jobs')) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;

          requests.push(body);
          const appliedFacets = body.appliedFacets as Record<string, string[]>;

          if (Object.keys(appliedFacets).length === 0) {
            return new Response(
              JSON.stringify({
                total: 2_000,
                jobPostings: Array.from({ length: 20 }, (_, index) => ({
                  title: `Root ${index}`,
                  externalPath: `/job/Root_${index}`,
                })),
                facets: [
                  {
                    facetParameter: 'jobFamilyGroup',
                    values: [
                      { id: 'engineering', count: 1_200 },
                      { id: 'operations', count: 1_200 },
                    ],
                  },
                  {
                    facetParameter: 'workerSubType',
                    values: [
                      { id: 'all', count: 2_400 },
                      { id: 'none', count: 0 },
                    ],
                  },
                  {
                    facetParameter: 'timeType',
                    values: [
                      { id: 'all', count: 2_400 },
                      { id: 'none', count: 0 },
                    ],
                  },
                ],
              }),
              { headers: { 'content-type': 'application/json' } },
            );
          }

          if (
            appliedFacets.jobFamilyGroup?.[0] === 'engineering' &&
            appliedFacets.locationHierarchy1 === undefined
          ) {
            return new Response(
              JSON.stringify({
                total: 2_000,
                jobPostings: Array.from({ length: 20 }, (_, index) => ({
                  title: `Engineering root ${index}`,
                  externalPath: `/job/Engineering-Root_${index}`,
                })),
                facets: [
                  {
                    facetParameter: 'workerSubType',
                    values: [
                      { id: 'all', count: 2_400 },
                      { id: 'none', count: 0 },
                    ],
                  },
                  {
                    facetParameter: 'timeType',
                    values: [
                      { id: 'all', count: 2_400 },
                      { id: 'none', count: 0 },
                    ],
                  },
                  {
                    facetParameter: 'employmentType',
                    values: [
                      { id: 'all', count: 2_400 },
                      { id: 'none', count: 0 },
                    ],
                  },
                  {
                    descriptor: 'Location',
                    values: [
                      {
                        facetParameter: 'locationHierarchy1',
                        descriptor: 'Country',
                        values: [
                          { id: 'IN', descriptor: 'India', count: 1_500 },
                          { id: 'US', descriptor: 'United States', count: 1_500 },
                        ],
                      },
                    ],
                  },
                ],
              }),
              { headers: { 'content-type': 'application/json' } },
            );
          }

          const partition =
            appliedFacets.locationHierarchy1?.[0] ?? appliedFacets.jobFamilyGroup?.[0] ?? 'unknown';

          return new Response(
            JSON.stringify({
              total: 1,
              jobPostings: [
                {
                  title: `${partition} Engineer`,
                  externalPath: `/job/${partition}_JR1`,
                },
              ],
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        }

        return new Response(
          JSON.stringify({ jobPostingInfo: { title: 'Engineer', location: 'Remote' } }),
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

  let page = await adapter.fetchJobs(board, undefined, context);

  assert.equal(page.jobs.length, 20);

  while (page.nextCursor !== undefined) {
    page = await adapter.fetchJobs(board, page.nextCursor, context);
  }

  assert.deepEqual(
    requests.map((request) => {
      const appliedFacets = request.appliedFacets as Record<string, string[]>;

      return [
        appliedFacets.jobFamilyGroup?.[0] ?? '',
        appliedFacets.locationHierarchy1?.[0] ?? '',
      ].join(':');
    }),
    [':', 'engineering:', 'engineering:IN', 'engineering:US', 'operations:'],
  );
});

await test('Workday rejects a capped board when no complete facet partition is available', async () => {
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            total: 2_000,
            jobPostings: Array.from({ length: 20 }, (_, index) => ({
              title: `Root Engineer ${index}`,
              externalPath: `/job/Pune/Root-Engineer_${index}`,
            })),
            facets: [
              ...['jobFamilyGroup', 'workerSubType', 'timeType'].map((facetParameter) => ({
                facetParameter,
                values: [
                  { id: 'all', count: 2_400 },
                  { id: 'none', count: 0 },
                ],
              })),
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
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
      error.message.includes('no usable facet partition'),
  );
});

await test('Workday pages all 2,000 jobs when three flat facets corroborate that total', async () => {
  const requests: Array<{ offset: number; appliedFacets: Record<string, string[]> }> = [];
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async (input, init) => {
        const url = new URL(String(input));

        if (!url.pathname.endsWith('/jobs')) {
          return new Response(
            JSON.stringify({ jobPostingInfo: { title: 'Engineer', location: 'Pune' } }),
            { headers: { 'content-type': 'application/json' } },
          );
        }

        const body = JSON.parse(String(init?.body)) as {
          offset: number;
          appliedFacets: Record<string, string[]>;
        };

        requests.push(body);

        return new Response(
          JSON.stringify({
            total: body.offset === 0 ? 2_000 : 0,
            jobPostings: Array.from({ length: 20 }, (_, index) => ({
              title: `Engineer ${body.offset + index}`,
              externalPath: `/job/Engineer_${body.offset + index}`,
            })),
            ...(body.offset === 0
              ? {
                  facets: [
                    {
                      facetParameter: 'jobFamilyGroup',
                      values: [
                        { id: 'engineering', count: 1_000 },
                        { id: 'operations', count: 1_000 },
                      ],
                    },
                    {
                      facetParameter: 'workerSubType',
                      values: [
                        { id: 'all', count: 2_000 },
                        { id: 'none', count: 0 },
                      ],
                    },
                    {
                      facetParameter: 'timeType',
                      values: [
                        { id: 'all', count: 2_000 },
                        { id: 'none', count: 0 },
                      ],
                    },
                  ],
                }
              : {}),
          }),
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
  const cursor = firstPage.nextCursor;

  if (cursor === undefined) {
    throw new Error('Expected a Workday continuation cursor');
  }

  const cursorPayload = JSON.parse(Buffer.from(cursor.slice(3), 'base64url').toString('utf8')) as {
    pendingQueries: Array<{ offset: number; total?: number; expectedTotal?: number }>;
  };
  const secondPage = await adapter.fetchJobs(board, cursor, context);

  assert.equal(firstPage.jobs.length, 20);
  assert.equal(secondPage.jobs.length, 20);
  assert.equal(cursorPayload.pendingQueries[0]?.offset, 20);
  assert.equal(cursorPayload.pendingQueries[0]?.total, 2_000);
  assert.equal(cursorPayload.pendingQueries[0]?.expectedTotal, 2_000);
  assert.deepEqual(
    requests.map(({ offset }) => offset),
    [0, 20],
  );
});

await test('Workday refuses a capped total without three agreeing flat facets', async () => {
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            total: 2_000,
            jobPostings: Array.from({ length: 20 }, (_, index) => ({
              title: `Engineer ${index}`,
              externalPath: `/job/Engineer_${index}`,
            })),
            facets: [
              {
                facetParameter: 'jobFamilyGroup',
                values: [
                  { id: 'engineering', count: 1_000 },
                  { id: 'operations', count: 500 },
                ],
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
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
      error.message.includes('flat facets do not establish a reliable total'),
  );
});

await test('Workday rejects a flat facet sum that contradicts the corroborated total', async () => {
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            total: 2_000,
            jobPostings: Array.from({ length: 20 }, (_, index) => ({
              title: `Engineer ${index}`,
              externalPath: `/job/Engineer_${index}`,
            })),
            facets: [
              ...['jobFamilyGroup', 'workerSubType', 'timeType'].map((facetParameter) => ({
                facetParameter,
                values: [
                  { id: 'all', count: 2_400 },
                  { id: 'none', count: 0 },
                ],
              })),
              {
                facetParameter: 'locationHierarchy1',
                values: [
                  { id: 'IN', count: 1_500 },
                  { id: 'US', count: 1_500 },
                ],
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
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
      error.message.includes('flat facets do not establish a reliable total'),
  );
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
      error.code === 'INVALID_RESPONSE' &&
      error.message.includes('cursor is invalid'),
  );

  assert.equal(requested, false);
});

await test('Workday rejects non-decimal legacy cursor encodings before making a request', async () => {
  let requested = false;
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({
      fetch: async () => {
        requested = true;

        return new Response(JSON.stringify({ total: 0, jobPostings: [] }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    }),
  });

  for (const cursor of ['0x14', '+20', 'v1:0x14:60', 'v2:@@@']) {
    await assert.rejects(
      adapter.fetchJobs(
        {
          provider: 'workday',
          boardId: 'AcmeCareers',
          careerSiteUrl: 'https://acme.wd1.myworkdayjobs.com/AcmeCareers',
        },
        cursor,
        context,
      ),
      (error: unknown) =>
        error instanceof AdapterError && error.message.includes('cursor is invalid'),
    );
  }

  assert.equal(requested, false);
});

await test('Workday rejects non-HTTPS and malformed shard career URLs', async () => {
  const adapter = new WorkdayAdapter({
    httpClient: new HttpClient({ fetch: async () => new Response('{}') }),
  });

  for (const careerSiteUrl of [
    'http://acme.wd1.myworkdayjobs.com/AcmeCareers',
    'https://acme.foo.myworkdayjobs.com/AcmeCareers',
    'https://acme.wd0x1.myworkdayjobs.com/AcmeCareers',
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
