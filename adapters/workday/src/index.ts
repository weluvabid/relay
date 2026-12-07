import * as z from 'zod';

import { mapWithConcurrency } from '@relay/async';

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
  createAdapterPage,
  createJobDraft,
  createLocation,
  dateToIso,
  getHttpClient,
  normalizeEmploymentType,
  normalizeWorkplaceType,
  optionalString,
  requestJson,
  verifyUsingCount,
} from '@relay/adapter-utils';
import type { AdapterDependencies } from '@relay/adapter-utils';

import { parseWorkdayBoard, resolveWorkdayPath } from './board.ts';
import type { WorkdayBoardDetails } from './board.ts';
import {
  WORKDAY_DETAIL_CONCURRENCY,
  WORKDAY_MAX_FACET_QUERIES,
  WORKDAY_PAGE_SIZE,
  WORKDAY_QUERY_RESULT_LIMIT,
} from './config.ts';
import { createCursor, parseCursor } from './cursor.ts';
import type { WorkdayQuery } from './cursor.ts';
import { createFacetPartitions, deriveExpectedTotal, WorkdayFacetNodeSchema } from './facets.ts';

const WorkdayPostingSchema = z.object({
  title: z.string(),
  externalPath: z.string(),
  locationsText: z.string().nullish(),
  remoteType: z.string().nullish(),
  postedOn: z.string().nullish(),
});

const WorkdayResponseSchema = z.object({
  total: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish(),
  jobPostings: z.array(WorkdayPostingSchema),
  facets: z.array(WorkdayFacetNodeSchema).nullish(),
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

      const response = await this.fetchPostingPage(
        details,
        { appliedFacets: {}, offset: 0, depth: 0 },
        context,
      );

      const reportedTotal =
        response.total === undefined ||
        response.total === null ||
        (response.total === 0 && response.jobPostings.length > 0)
          ? response.jobPostings.length
          : response.total;
      const expectedTotal = deriveExpectedTotal(reportedTotal, response.facets ?? []);

      if (response.total === WORKDAY_QUERY_RESULT_LIMIT && expectedTotal === undefined) {
        throw new AdapterError(
          this.provider,
          'verify-board',
          'UNSUPPORTED_OPERATION',
          'Workday capped the result count but its flat facets do not establish a reliable total',
        );
      }

      return expectedTotal ?? reportedTotal;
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
    const pendingQueries = [...cursorState.pendingQueries];

    while (pendingQueries.length > 0) {
      const query = pendingQueries.shift();

      if (query === undefined) {
        break;
      }

      const response = await this.fetchPostingPage(details, query, context);
      const reportedTotal = query.total ?? response.total ?? undefined;
      const total =
        reportedTotal === 0 && response.jobPostings.length > 0 ? undefined : reportedTotal;
      const expectedTotal =
        query.expectedTotal ?? deriveExpectedTotal(total, response.facets ?? []);
      let partitionedAtBoundary = false;

      const expectedPageSize =
        expectedTotal === undefined
          ? undefined
          : Math.min(WORKDAY_PAGE_SIZE, Math.max(0, expectedTotal - query.offset));

      if (
        response.jobPostings.length > WORKDAY_PAGE_SIZE ||
        (expectedPageSize !== undefined && response.jobPostings.length !== expectedPageSize)
      ) {
        throw new AdapterError(
          this.provider,
          'fetch-jobs',
          'INVALID_RESPONSE',
          'Workday page size does not match the expected result window',
        );
      }

      if (total === WORKDAY_QUERY_RESULT_LIMIT && expectedTotal === undefined) {
        throw new AdapterError(
          this.provider,
          'fetch-jobs',
          'UNSUPPORTED_OPERATION',
          'Workday capped the result count but its flat facets do not establish a reliable total',
        );
      }

      if (
        query.offset === 0 &&
        expectedTotal !== undefined &&
        expectedTotal > WORKDAY_QUERY_RESULT_LIMIT
      ) {
        const partitions = createFacetPartitions(
          response.facets ?? [],
          query.appliedFacets,
          query.depth,
          expectedTotal,
        );

        if (partitions.length === 0) {
          throw new AdapterError(
            this.provider,
            'fetch-jobs',
            'UNSUPPORTED_OPERATION',
            `Workday query reached the observed ${WORKDAY_QUERY_RESULT_LIMIT}-result boundary ` +
              'and returned no usable facet partition',
          );
        }

        if (pendingQueries.length + partitions.length > WORKDAY_MAX_FACET_QUERIES) {
          throw new AdapterError(
            this.provider,
            'fetch-jobs',
            'UNSUPPORTED_OPERATION',
            'Workday facet partition produced too many queries to represent safely',
          );
        }

        pendingQueries.unshift(...partitions);
        partitionedAtBoundary = true;
      }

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

      const nextOffset = query.offset + WORKDAY_PAGE_SIZE;
      const hasMore =
        !partitionedAtBoundary &&
        (expectedTotal !== undefined
          ? nextOffset < expectedTotal
          : response.jobPostings.length === WORKDAY_PAGE_SIZE);

      if (hasMore) {
        if (nextOffset >= WORKDAY_QUERY_RESULT_LIMIT) {
          throw new AdapterError(
            this.provider,
            'fetch-jobs',
            'UNSUPPORTED_OPERATION',
            `Workday facet query reached the observed ${WORKDAY_QUERY_RESULT_LIMIT}-result ` +
              'boundary',
          );
        }

        pendingQueries.unshift({
          ...query,
          offset: nextOffset,
          ...(total === undefined ? {} : { total }),
          ...(expectedTotal === undefined ? {} : { expectedTotal }),
        });
      }

      return createAdapterPage(this.provider, parsedBoard, cursor, {
        jobs,
        ...(pendingQueries.length > 0 ? { nextCursor: createCursor(pendingQueries) } : {}),
      });
    }

    return createAdapterPage(this.provider, parsedBoard, cursor, { jobs: [] });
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
    query: WorkdayQuery,
    context: AdapterExecutionContext,
  ): Promise<z.infer<typeof WorkdayResponseSchema>> {
    if (query.offset >= WORKDAY_QUERY_RESULT_LIMIT) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'UNSUPPORTED_OPERATION',
        `Workday pagination reached the observed ${WORKDAY_QUERY_RESULT_LIMIT}-result query ` +
          'boundary',
      );
    }

    const url = new URL(`${details.apiSitePath}/jobs`, details.origin);

    return requestJson<z.infer<typeof WorkdayResponseSchema>>(
      this.provider,
      'fetch-jobs',
      this.httpClient,
      {
        url,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          appliedFacets: query.appliedFacets,
          limit: WORKDAY_PAGE_SIZE,
          offset: query.offset,
          searchText: '',
        }),
      },
      WorkdayResponseSchema,
      context,
    );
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

export function createWorkdayAdapter(options: WorkdayAdapterOptions = {}): WorkdayAdapter {
  return new WorkdayAdapter(options);
}
