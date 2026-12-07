import assert from 'node:assert/strict';
import test from 'node:test';

import { AshbyAdapter } from '@relay/adapter-ashby';
import { GreenhouseAdapter } from '@relay/adapter-greenhouse';
import { LeverAdapter } from '@relay/adapter-lever';
import { PinpointAdapter } from '@relay/adapter-pinpoint';
import { RecruiteeAdapter } from '@relay/adapter-recruitee';
import { AdapterCapabilitiesSchema, BoardVerificationSchema } from '@relay/adapter-sdk';
import { SmartRecruitersAdapter } from '@relay/adapter-smartrecruiters';
import { TeamtailorAdapter } from '@relay/adapter-teamtailor';
import { WorkableAdapter } from '@relay/adapter-workable';
import { WorkdayAdapter } from '@relay/adapter-workday';
import { ATS_PROVIDERS, JobDraftSchema } from '@relay/domain';
import type { ATSAdapter, BoardConfig, BoardInput } from '@relay/adapter-sdk';
import { HttpClient } from '@relay/transport';

const context = { signal: new AbortController().signal };
const boardId = 'relay-readiness';

interface AdapterReadinessCase {
  readonly adapter: ATSAdapter;
  readonly board: BoardConfig;
  readonly verificationBoard: BoardInput;
  readonly expectedCapabilities: {
    readonly access: 'public' | 'credentialed' | 'mixed' | 'unknown';
    readonly pagination: 'cursor' | 'offset' | 'page' | 'none';
    readonly supportsBoardVerification: boolean;
  };
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    headers: { 'content-type': 'application/json' },
  });
}

function client(payload: unknown): HttpClient {
  return new HttpClient({ fetch: async () => jsonResponse(payload) });
}

const readinessCases: readonly AdapterReadinessCase[] = [
  {
    adapter: new AshbyAdapter({
      httpClient: client({
        jobs: [
          {
            id: 'readiness-job',
            title: 'Readiness Engineer',
            isListed: true,
            jobUrl: 'https://jobs.ashbyhq.com/relay-readiness/readiness-job',
          },
        ],
      }),
    }),
    board: { provider: 'ashby', boardId },
    verificationBoard: { boardId },
    expectedCapabilities: {
      access: 'public',
      pagination: 'none',
      supportsBoardVerification: true,
    },
  },
  {
    adapter: new GreenhouseAdapter({
      httpClient: client({
        jobs: [
          {
            id: 101,
            title: 'Readiness Engineer',
            absolute_url: 'https://boards.greenhouse.io/relay-readiness/jobs/101',
          },
        ],
      }),
    }),
    board: { provider: 'greenhouse', boardId },
    verificationBoard: { boardId },
    expectedCapabilities: {
      access: 'public',
      pagination: 'cursor',
      supportsBoardVerification: true,
    },
  },
  {
    adapter: new LeverAdapter({
      httpClient: client([
        {
          id: 'readiness-job',
          text: 'Readiness Engineer',
          hostedUrl: 'https://jobs.lever.co/relay-readiness/readiness-job',
        },
      ]),
    }),
    board: { provider: 'lever', boardId },
    verificationBoard: { boardId },
    expectedCapabilities: {
      access: 'public',
      pagination: 'offset',
      supportsBoardVerification: true,
    },
  },
  {
    adapter: new PinpointAdapter({
      httpClient: client({
        data: [
          {
            id: 'readiness-job',
            title: 'Readiness Engineer',
            url: 'https://relay-readiness.pinpointhq.com/postings/readiness-job',
          },
        ],
      }),
    }),
    board: { provider: 'pinpoint', boardId },
    verificationBoard: { boardId },
    expectedCapabilities: {
      access: 'public',
      pagination: 'none',
      supportsBoardVerification: true,
    },
  },
  {
    adapter: new RecruiteeAdapter({
      httpClient: client({
        offers: [
          {
            id: 'readiness-job',
            slug: 'readiness-job',
            title: 'Readiness Engineer',
            status: 'published',
          },
        ],
      }),
    }),
    board: { provider: 'recruitee', boardId },
    verificationBoard: { boardId },
    expectedCapabilities: {
      access: 'mixed',
      pagination: 'none',
      supportsBoardVerification: true,
    },
  },
  {
    adapter: new SmartRecruitersAdapter({
      httpClient: new HttpClient({
        fetch: async (input) => {
          const url = new URL(String(input));

          if (url.pathname.endsWith('/postings/readiness-job')) {
            return jsonResponse({
              id: 'readiness-job',
              name: 'Readiness Engineer',
              postingUrl: 'https://jobs.smartrecruiters.com/relay-readiness/readiness-job',
            });
          }

          return jsonResponse({
            limit: 100,
            offset: 0,
            totalFound: 1,
            content: [{ id: 'readiness-job', name: 'Readiness Engineer' }],
          });
        },
      }),
    }),
    board: { provider: 'smartrecruiters', boardId },
    verificationBoard: { boardId },
    expectedCapabilities: {
      access: 'public',
      pagination: 'offset',
      supportsBoardVerification: true,
    },
  },
  {
    adapter: new TeamtailorAdapter({
      apiToken: 'readiness-public-read-token',
      httpClient: client({
        data: [
          {
            id: 'readiness-job',
            type: 'jobs',
            attributes: { title: 'Readiness Engineer' },
            links: {
              'careersite-job-url': 'https://relay-readiness.teamtailor.com/jobs/readiness-job',
            },
          },
        ],
      }),
    }),
    board: {
      provider: 'teamtailor',
      boardId,
      careerSiteUrl: 'https://relay-readiness.teamtailor.com',
    },
    verificationBoard: {
      boardId,
      careerSiteUrl: 'https://relay-readiness.teamtailor.com',
    },
    expectedCapabilities: {
      access: 'credentialed',
      pagination: 'cursor',
      supportsBoardVerification: true,
    },
  },
  {
    adapter: new WorkableAdapter({
      httpClient: client({
        name: 'Relay Readiness',
        jobs: [
          {
            title: 'Readiness Engineer',
            shortcode: 'READINESS1',
            url: 'https://apply.workable.com/relay-readiness/j/READINESS1/',
          },
        ],
      }),
    }),
    board: { provider: 'workable', boardId },
    verificationBoard: { boardId },
    expectedCapabilities: {
      access: 'public',
      pagination: 'none',
      supportsBoardVerification: true,
    },
  },
  {
    adapter: new WorkdayAdapter({
      httpClient: new HttpClient({
        fetch: async (input) => {
          const url = new URL(String(input));

          if (url.pathname.endsWith('/jobs')) {
            return jsonResponse({
              total: 1,
              jobPostings: [
                {
                  title: 'Readiness Engineer',
                  externalPath: '/job/Remote/Readiness-Engineer_R123',
                },
              ],
            });
          }

          return jsonResponse({
            jobPostingInfo: {
              title: 'Readiness Engineer',
              location: 'Remote',
              timeType: 'Full time',
            },
          });
        },
      }),
    }),
    board: {
      provider: 'workday',
      boardId: 'RelayReadinessCareerSite',
      careerSiteUrl: 'https://relay.wd5.myworkdayjobs.com/RelayReadinessCareerSite',
    },
    verificationBoard: {
      boardId: 'RelayReadinessCareerSite',
      careerSiteUrl: 'https://relay.wd5.myworkdayjobs.com/RelayReadinessCareerSite',
    },
    expectedCapabilities: {
      access: 'public',
      pagination: 'offset',
      supportsBoardVerification: true,
    },
  },
];

await test('adapter readiness matrix covers every registered ATS provider exactly once', () => {
  const registeredProviders = [...ATS_PROVIDERS].sort();
  const coveredProviders = readinessCases.map(({ adapter }) => adapter.provider).sort();

  assert.deepEqual(coveredProviders, registeredProviders);
  assert.equal(new Set(coveredProviders).size, coveredProviders.length);
});

for (const readinessCase of readinessCases) {
  const { adapter, board, verificationBoard, expectedCapabilities } = readinessCase;

  await test(`${adapter.provider} adapter satisfies the readiness contract`, async () => {
    assert.deepEqual(
      AdapterCapabilitiesSchema.parse(adapter.capabilities),
      expectedCapabilities,
      'declared capabilities must match the provider integration',
    );
    assert.equal(adapter.provider, board.provider);

    const page = await adapter.fetchJobs(board, undefined, context);

    assert.equal(page.jobs.length, 1, 'fixture must produce one canonical job');

    const job = JobDraftSchema.parse(page.jobs[0]);

    assert.equal(job.source.provider, adapter.provider);
    assert.equal(job.source.boardId, board.boardId);
    assert.ok(job.source.externalId.length > 0);
    assert.equal(new URL(job.source.canonicalUrl).protocol, 'https:');
    assert.equal(new URL(job.applicationUrl).protocol, 'https:');

    const verification = BoardVerificationSchema.parse(
      await adapter.verifyBoard(verificationBoard, context),
    );

    assert.equal(verification.provider, adapter.provider);
    assert.equal(verification.boardId, board.boardId);
    assert.equal(verification.status, 'verified');
    assert.equal(verification.jobCount, 1);
  });
}
