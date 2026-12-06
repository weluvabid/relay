import * as z from 'zod';

import { AdapterError, BoardConfigSchema, BoardInputSchema } from '@relay/adapter-sdk';
import type {
  ATSAdapter,
  AdapterCapabilities,
  AdapterExecutionContext,
  AdapterPage,
  BoardConfig,
  BoardInput,
  BoardVerification,
} from '@relay/adapter-sdk';
import type { HttpClient } from '@relay/transport';
import type { JobDraft } from '@relay/domain';
import {
  createJobDraft,
  createLocation,
  normalizeWorkplaceType,
  getHttpClient,
  requestJson,
  verifyUsingFirstPage,
} from '@relay/adapter-utils';
import type { AdapterDependencies } from '@relay/adapter-utils';

const WorkdayPostingSchema = z.object({
  title: z.string(),
  externalPath: z.string(),
  locationsText: z.string().nullish(),
  postedOn: z.string().nullish(),
});

const WorkdayResponseSchema = z.object({
  total: z.number().int().nonnegative().optional(),
  jobPostings: z.array(WorkdayPostingSchema),
});

type WorkdayPosting = z.infer<typeof WorkdayPostingSchema>;

interface WorkdayBoardDetails {
  readonly tenant: string;
  readonly site: string;
  readonly origin: string;
  readonly sitePath: string;
}

export type WorkdayAdapterOptions = AdapterDependencies;

export class WorkdayAdapter implements ATSAdapter {
  readonly provider = 'workday' as const;
  readonly capabilities: AdapterCapabilities = {
    access: 'public',
    pagination: 'offset',
    supportsBoardVerification: true,
  };

  private readonly httpClient: HttpClient;

  constructor(options: WorkdayAdapterOptions = {}) {
    this.httpClient = getHttpClient(options);
  }

  async verifyBoard(
    board: BoardInput,
    context: AdapterExecutionContext,
  ): Promise<BoardVerification> {
    const parsedBoard = BoardInputSchema.parse(board);

    return verifyUsingFirstPage(this.provider, parsedBoard, async () => {
      const page = await this.fetchJobs(
        { ...parsedBoard, provider: this.provider },
        undefined,
        context,
      );

      return page.jobs;
    });
  }

  async fetchJobs(
    board: BoardConfig,
    cursor: string | undefined,
    context: AdapterExecutionContext,
  ): Promise<AdapterPage> {
    const parsedBoard = BoardConfigSchema.parse(board);

    if (parsedBoard.provider !== this.provider) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'UNSUPPORTED_OPERATION',
        'Provider mismatch',
      );
    }

    const details = parseWorkdayBoard(parsedBoard);
    const offset = parseOffset(cursor);
    const url = new URL(
      `/wday/cxs/${encodeURIComponent(details.tenant)}/${encodeURIComponent(details.site)}/jobs`,
      details.origin,
    );
    const response = await requestJson<z.infer<typeof WorkdayResponseSchema>>(
      this.provider,
      'fetch-jobs',
      this.httpClient,
      {
        url,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          appliedFacets: {},
          limit: 20,
          offset,
          searchText: '',
        }),
      },
      WorkdayResponseSchema,
      context,
    );

    const jobs = response.jobPostings.map((posting) =>
      this.normalizeJob(parsedBoard, details, posting),
    );
    const nextOffset = offset + 20;
    const hasMore =
      response.total !== undefined && response.total > 0
        ? nextOffset < response.total
        : response.jobPostings.length === 20;

    return {
      jobs,
      ...(hasMore ? { nextCursor: String(nextOffset) } : {}),
    };
  }

  private normalizeJob(
    board: BoardConfig,
    details: WorkdayBoardDetails,
    posting: WorkdayPosting,
  ): JobDraft {
    if (!posting.externalPath.startsWith('/')) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Workday posting externalPath must be an absolute path',
      );
    }

    const postingUrl = new URL(`${details.sitePath}${posting.externalPath}`, details.origin);

    if (!postingUrl.pathname.startsWith(`${details.sitePath}/`)) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Workday posting externalPath escaped the configured career-site path',
      );
    }

    const canonicalUrl = postingUrl.toString();

    return createJobDraft(this.provider, board.boardId, {
      externalId: posting.externalPath,
      canonicalUrl,
      applicationUrl: canonicalUrl,
      title: posting.title,
      locations: [
        createLocation(
          posting.locationsText,
          normalizeWorkplaceType(posting.locationsText),
        ),
      ].filter(
        (location): location is NonNullable<typeof location> =>
          location !== undefined,
      ),
      employmentType: 'UNKNOWN',
    });
  }
}

function parseWorkdayBoard(board: BoardConfig): WorkdayBoardDetails {
  if (board.careerSiteUrl === undefined) {
    throw new AdapterError(
      'workday',
      'verify-board',
      'UNSUPPORTED_OPERATION',
      'Workday requires the complete public career-site URL',
    );
  }

  const url = new URL(board.careerSiteUrl);
  const labels = url.hostname.split('.');
  const isWorkdayHost =
    labels.length >= 4 &&
    labels[labels.length - 2] === 'myworkdayjobs' &&
    labels[labels.length - 1] === 'com';
  const segments = url.pathname.split('/').filter((segment) => segment.length > 0);

  if (!isWorkdayHost || labels[0] === undefined || segments.length === 0) {
    throw new AdapterError(
      'workday',
      'verify-board',
      'INVALID_RESPONSE',
      'Career-site URL must use a public *.myworkdayjobs.com host and include a site path',
    );
  }

  const site = segments[segments.length - 1];

  if (site === undefined) {
    throw new AdapterError(
      'workday',
      'verify-board',
      'INVALID_RESPONSE',
      'Workday career-site URL is missing its site identifier',
    );
  }

  const locale = segments.length > 1 ? segments[segments.length - 2] : undefined;
  const sitePath = locale === undefined ? `/${site}` : `/${locale}/${site}`;

  return {
    tenant: labels[0],
    site,
    origin: url.origin,
    sitePath,
  };
}

function parseOffset(cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }

  const offset = Number(cursor);

  if (!Number.isSafeInteger(offset) || offset < 0 || offset % 20 !== 0) {
    throw new AdapterError(
      'workday',
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Workday cursor is invalid',
    );
  }

  return offset;
}

export function createWorkdayAdapter(options: WorkdayAdapterOptions = {}): WorkdayAdapter {
  return new WorkdayAdapter(options);
}
