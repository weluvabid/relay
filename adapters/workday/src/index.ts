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
import type { JobDraft, JobLocation } from '@relay/domain';
import {
  createJobDraft,
  createLocation,
  dateToIso,
  getHttpClient,
  mapWithConcurrency,
  normalizeEmploymentType,
  normalizeWorkplaceType,
  optionalString,
  requestJson,
  verifyUsingCount,
} from '@relay/adapter-utils';
import type { AdapterDependencies } from '@relay/adapter-utils';

const WorkdayPostingSchema = z.object({
  title: z.string(),
  externalPath: z.string(),
  locationsText: z.string().nullish(),
  remoteType: z.string().nullish(),
  postedOn: z.string().nullish(),
});

const WorkdayResponseSchema = z.object({
  total: z.number().int().nonnegative().nullish(),
  jobPostings: z.array(WorkdayPostingSchema),
});

const WorkdayJobDetailSchema = z.object({
  jobPostingInfo: z.object({
    title: z.string().nullish(),
    jobDescription: z.string().nullish(),
    location: z.string().nullish(),
    additionalLocations: z.array(z.string()).nullish(),
    startDate: z.string().nullish(),
    timeType: z.string().nullish(),
    jobReqId: z.string().nullish(),
    remoteType: z.string().nullish(),
    externalUrl: z.string().nullish(),
    jobRequisitionLocation: z
      .object({
        country: z.object({ alpha2Code: z.string().nullish() }).nullish(),
      })
      .nullish(),
  }),
  hiringOrganization: z.object({ name: z.string().nullish() }).nullish(),
});

type WorkdayPosting = z.infer<typeof WorkdayPostingSchema>;
type WorkdayJobDetail = z.infer<typeof WorkdayJobDetailSchema>;

// Public Workday CXS searches have been observed to cap total at 2,000 results.
// Until facet partitioning is implemented, fail closed rather than silently truncate a board.
const WORKDAY_QUERY_RESULT_LIMIT = 2_000;
const WORKDAY_PAGE_SIZE = 20;
const WORKDAY_DETAIL_CONCURRENCY = 2;

interface WorkdayBoardDetails {
  readonly tenant: string;
  readonly site: string;
  readonly origin: string;
  readonly sitePath: string;
  readonly apiSitePath: string;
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
    const configuredBoard: BoardConfig = { ...parsedBoard, provider: this.provider };

    return verifyUsingCount(this.provider, parsedBoard, async () => {
      const details = parseWorkdayBoard(configuredBoard);

      this.assertBoardIdentity(configuredBoard, details);

      const response = await this.fetchPostingPage(details, 0, context);

      return response.jobPostings.length;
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

    this.assertBoardIdentity(parsedBoard, details);

    const cursorState = parseCursor(cursor);
    const offset = cursorState.offset;
    const response = await this.fetchPostingPage(details, offset, context);
    const detailAbortController = new AbortController();
    const detailContext: AdapterExecutionContext = {
      ...context,
      signal: AbortSignal.any([context.signal, detailAbortController.signal]),
    };

    let jobs: JobDraft[];

    try {
      jobs = await mapWithConcurrency(
        response.jobPostings,
        WORKDAY_DETAIL_CONCURRENCY,
        async (posting) => {
          const detail = await this.fetchPostingDetail(details, posting, detailContext);

          return this.normalizeJob(parsedBoard, details, posting, detail);
        },
      );
    } catch (error) {
      detailAbortController.abort();
      throw error;
    }

    const total = cursorState.total ?? response.total ?? undefined;
    const nextOffset = offset + WORKDAY_PAGE_SIZE;
    const hasMore =
      total !== undefined && total > 0
        ? nextOffset < total
        : response.jobPostings.length === WORKDAY_PAGE_SIZE;

    return {
      jobs,
      ...(hasMore ? { nextCursor: createCursor(nextOffset, total) } : {}),
    };
  }

  private assertBoardIdentity(board: BoardConfig, details: WorkdayBoardDetails): void {
    if (board.boardId.toLowerCase() !== details.site.toLowerCase()) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Workday boardId must match the site identifier in careerSiteUrl',
      );
    }
  }

  private async fetchPostingPage(
    details: WorkdayBoardDetails,
    offset: number,
    context: AdapterExecutionContext,
  ): Promise<z.infer<typeof WorkdayResponseSchema>> {
    if (offset >= WORKDAY_QUERY_RESULT_LIMIT) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'UNSUPPORTED_OPERATION',
        `Workday pagination reached the observed ${WORKDAY_QUERY_RESULT_LIMIT}-result query ` +
          'boundary; complete ingestion requires facet partitioning',
      );
    }

    const url = new URL(`${details.apiSitePath}/jobs`, details.origin);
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
          limit: WORKDAY_PAGE_SIZE,
          offset,
          searchText: '',
        }),
      },
      WorkdayResponseSchema,
      context,
    );

    if (
      response.total !== undefined &&
      response.total !== null &&
      response.total >= WORKDAY_QUERY_RESULT_LIMIT
    ) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'UNSUPPORTED_OPERATION',
        `Workday reports ${response.total} jobs, reaching its observed ` +
          `${WORKDAY_QUERY_RESULT_LIMIT}-result query cap; ` +
          'complete ingestion requires facet partitioning',
      );
    }

    return response;
  }

  private async fetchPostingDetail(
    details: WorkdayBoardDetails,
    posting: WorkdayPosting,
    context: AdapterExecutionContext,
  ): Promise<WorkdayJobDetail> {
    const url = resolveWorkdayPath(
      this.provider,
      details,
      details.apiSitePath,
      posting.externalPath,
      'detail endpoint',
    );

    return requestJson<WorkdayJobDetail>(
      this.provider,
      'fetch-jobs',
      this.httpClient,
      { url, headers: { accept: 'application/json' } },
      WorkdayJobDetailSchema,
      context,
    );
  }

  private normalizeJob(
    board: BoardConfig,
    details: WorkdayBoardDetails,
    posting: WorkdayPosting,
    detail: WorkdayJobDetail,
  ): JobDraft {
    const canonicalUrl = resolveWorkdayPath(
      this.provider,
      details,
      details.sitePath,
      posting.externalPath,
      'career-site posting URL',
    ).toString();
    const info = detail.jobPostingInfo;
    const workplaceType = normalizeWorkplaceType(
      optionalString(info.remoteType) ??
        optionalString(posting.remoteType) ??
        posting.locationsText,
    );
    const primaryLocation = optionalString(info.location);
    const countryCode = optionalString(info.jobRequisitionLocation?.country?.alpha2Code);
    const locationNames = [primaryLocation, ...(info.additionalLocations ?? [])]
      .map(optionalString)
      .filter((location): location is string => location !== undefined);
    const uniqueLocationNames = [...new Set(locationNames)];
    const locations: JobLocation[] = [];

    const locationNamesToNormalize =
      uniqueLocationNames.length > 0 ? uniqueLocationNames : [posting.locationsText];

    for (const [index, name] of locationNamesToNormalize.entries()) {
      const location = createLocation(
        name,
        workplaceType,
        index === 0 && primaryLocation !== undefined && countryCode !== undefined
          ? { countryCode }
          : {},
      );

      if (location !== undefined) {
        locations.push(location);
      }
    }

    return createJobDraft(this.provider, board.boardId, {
      externalId: optionalString(info.jobReqId) ?? posting.externalPath,
      canonicalUrl,
      applicationUrl: optionalString(info.externalUrl) ?? canonicalUrl,
      title: optionalString(info.title) ?? posting.title,
      description: optionalString(info.jobDescription),
      employmentType: normalizeEmploymentType(info.timeType),
      locations,
      publishedAt: dateToIso(info.startDate),
    });
  }
}

function resolveWorkdayPath(
  provider: 'workday',
  details: WorkdayBoardDetails,
  basePath: string,
  externalPath: string,
  label: string,
): URL {
  if (!externalPath.startsWith('/') || externalPath.includes('?') || externalPath.includes('#')) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      `Workday ${label} must be an absolute path without query or fragment components`,
    );
  }

  const url = new URL(`${basePath}${externalPath}`, details.origin);

  if (!url.pathname.startsWith(`${basePath}/`)) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      `Workday ${label} escaped the configured site path`,
    );
  }

  return url;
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
  const rawAuthority = /^https:\/\/([^/?#]+)/iu.exec(board.careerSiteUrl)?.[1];
  const rawHostname = rawAuthority?.split('@').at(-1)?.replace(/:\d+$/u, '');
  const rawLabels = rawHostname?.split('.');
  const labels = url.hostname.split('.');
  const isWorkdayHost =
    url.protocol === 'https:' &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    labels.length === 4 &&
    labels[0] !== '' &&
    rawLabels?.length === 4 &&
    labels[1] !== undefined &&
    /^wd\d+$/u.test(labels[1]) &&
    labels[2] === 'myworkdayjobs' &&
    labels[3] === 'com';
  const segments = url.pathname.split('/').filter((segment) => segment.length > 0);
  const tenant = rawLabels?.[0];

  if (
    !isWorkdayHost ||
    tenant === undefined ||
    tenant.length === 0 ||
    segments.length === 0 ||
    segments.length > 2
  ) {
    throw new AdapterError(
      'workday',
      'verify-board',
      'INVALID_RESPONSE',
      'Career-site URL must use a public *.myworkdayjobs.com host and include a site path',
    );
  }

  let site: string;

  try {
    site = decodeURIComponent(segments[segments.length - 1] ?? '');
  } catch (cause) {
    throw new AdapterError(
      'workday',
      'verify-board',
      'INVALID_RESPONSE',
      'Workday career-site path contains invalid URL encoding',
      { cause },
    );
  }

  if (site.length === 0) {
    throw new AdapterError(
      'workday',
      'verify-board',
      'INVALID_RESPONSE',
      'Workday career-site URL is missing its site identifier',
    );
  }

  // URL.hostname is normalized to lowercase, but Workday's CXS tenant path is case-sensitive.
  const sitePath = url.pathname.replace(/\/+$/u, '');
  const apiSitePath = `/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(site)}`;

  return {
    tenant,
    site,
    origin: url.origin,
    sitePath,
    apiSitePath,
  };
}

interface WorkdayCursor {
  readonly offset: number;
  readonly total?: number;
}

function parseCursor(cursor: string | undefined): WorkdayCursor {
  if (cursor === undefined) {
    return { offset: 0 };
  }

  // Accept the original numeric cursor format for in-flight runs created before this change.
  if (/^\d+$/u.test(cursor)) {
    return { offset: validateOffset(Number(cursor)) };
  }

  const match = /^v1:(\d+):(\d*)$/u.exec(cursor);

  if (match === null) {
    throw invalidWorkdayCursor();
  }

  const offset = validateOffset(Number(match[1]));
  const total = match[2] === '' ? undefined : Number(match[2]);

  if (total !== undefined && (!Number.isSafeInteger(total) || total < 0)) {
    throw invalidWorkdayCursor();
  }

  return {
    offset,
    ...(total !== undefined ? { total } : {}),
  };
}

function validateOffset(offset: number): number {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % WORKDAY_PAGE_SIZE !== 0) {
    throw invalidWorkdayCursor();
  }

  return offset;
}

function createCursor(offset: number, total: number | null | undefined): string {
  return `v1:${offset}:${total ?? ''}`;
}

function invalidWorkdayCursor(): AdapterError {
  return new AdapterError('workday', 'fetch-jobs', 'INVALID_RESPONSE', 'Workday cursor is invalid');
}

export function createWorkdayAdapter(options: WorkdayAdapterOptions = {}): WorkdayAdapter {
  return new WorkdayAdapter(options);
}
