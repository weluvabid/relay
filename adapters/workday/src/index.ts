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

const WorkdayPostingSchema = z.object({
  title: z.string(),
  externalPath: z.string(),
  locationsText: z.string().nullish(),
  remoteType: z.string().nullish(),
  postedOn: z.string().nullish(),
});

interface WorkdayFacetNode {
  readonly facetParameter?: string | null | undefined;
  readonly id?: string | null | undefined;
  readonly count?: number | null | undefined;
  readonly descriptor?: string | null | undefined;
  readonly values?: readonly WorkdayFacetNode[] | null | undefined;
}

const WorkdayFacetNodeSchema: z.ZodType<WorkdayFacetNode> = z.lazy(() =>
  z.object({
    facetParameter: z.string().min(1).nullish(),
    id: z.string().min(1).nullish(),
    count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish(),
    descriptor: z.string().nullish(),
    values: z.array(WorkdayFacetNodeSchema).nullish(),
  }),
);

interface WorkdayFacetPartition {
  readonly facetParameter: string;
  readonly values: readonly {
    readonly id: string;
    readonly count: number;
  }[];
  readonly isNested: boolean;
}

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

const WORKDAY_QUERY_RESULT_LIMIT = 2_000;
const WORKDAY_PAGE_SIZE = 20;
const WORKDAY_DETAIL_CONCURRENCY = 2;
const WORKDAY_MAX_FACET_QUERIES = 512;
const WORKDAY_MAX_FACET_DEPTH = 8;
const WORKDAY_MAX_FACET_TREE_DEPTH = 16;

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

interface WorkdayQuery {
  readonly appliedFacets: Record<string, string[]>;
  readonly offset: number;
  readonly total?: number | undefined;
  readonly expectedTotal?: number | undefined;
  readonly depth: number;
}

interface WorkdayCursor {
  readonly pendingQueries: readonly WorkdayQuery[];
}

const WorkdayQuerySchema = z.strictObject({
  appliedFacets: z.record(z.string().min(1), z.array(z.string().min(1))),
  offset: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  expectedTotal: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  depth: z.number().int().nonnegative().max(WORKDAY_MAX_FACET_DEPTH),
});

const WorkdayCursorSchema = z.strictObject({
  version: z.literal(2),
  pendingQueries: z.array(WorkdayQuerySchema).min(1).max(WORKDAY_MAX_FACET_QUERIES),
});

function parseCursor(cursor: string | undefined): WorkdayCursor {
  if (cursor !== undefined && cursor.length > 65_536) {
    throw invalidWorkdayCursor();
  }

  if (cursor === undefined) {
    return {
      pendingQueries: [{ appliedFacets: {}, offset: 0, depth: 0 }],
    };
  }

  if (/^\d+$/u.test(cursor)) {
    return {
      pendingQueries: [{ appliedFacets: {}, offset: validateOffset(Number(cursor)), depth: 0 }],
    };
  }

  const legacyMatch = /^v1:(\d+):(\d*)$/u.exec(cursor);

  if (legacyMatch !== null) {
    const offset = validateOffset(Number(legacyMatch[1]));
    const total = legacyMatch[2] === '' ? undefined : Number(legacyMatch[2]);

    if (total !== undefined && (!Number.isSafeInteger(total) || total < 0)) {
      throw invalidWorkdayCursor();
    }

    return {
      pendingQueries: [
        {
          appliedFacets: {},
          offset,
          depth: 0,
          ...(total === undefined ? {} : { total }),
        },
      ],
    };
  }

  if (!cursor.startsWith('v2:')) {
    throw invalidWorkdayCursor();
  }

  try {
    const encoded = cursor.slice(3);

    if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) {
      throw invalidWorkdayCursor();
    }

    const decoded = Buffer.from(encoded, 'base64url').toString('utf8');

    if (Buffer.from(decoded).toString('base64url') !== encoded) {
      throw invalidWorkdayCursor();
    }

    const parsed = WorkdayCursorSchema.safeParse(JSON.parse(decoded) as unknown);

    if (!parsed.success) {
      throw invalidWorkdayCursor();
    }

    for (const query of parsed.data.pendingQueries) {
      validateOffset(query.offset);

      if (query.total !== undefined && query.offset >= query.total) {
        throw invalidWorkdayCursor();
      }

      if (
        query.expectedTotal !== undefined &&
        (query.offset >= query.expectedTotal ||
          (query.total !== undefined && query.expectedTotal < query.total))
      ) {
        throw invalidWorkdayCursor();
      }

      if (
        Object.values(query.appliedFacets).some(
          (values) => values.length === 0 || new Set(values).size !== values.length,
        )
      ) {
        throw invalidWorkdayCursor();
      }
    }

    return { pendingQueries: parsed.data.pendingQueries };
  } catch (cause) {
    if (cause instanceof AdapterError) {
      throw cause;
    }

    throw invalidWorkdayCursor();
  }
}

function validateOffset(offset: number): number {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset % WORKDAY_PAGE_SIZE !== 0 ||
    offset >= WORKDAY_QUERY_RESULT_LIMIT
  ) {
    throw invalidWorkdayCursor();
  }

  return offset;
}

function createCursor(pendingQueries: readonly WorkdayQuery[]): string {
  const payload = WorkdayCursorSchema.parse({
    version: 2,
    pendingQueries: [...pendingQueries],
  });

  const cursor = `v2:${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;

  if (cursor.length > 65_536) {
    throw new AdapterError(
      'workday',
      'fetch-jobs',
      'UNSUPPORTED_OPERATION',
      'Workday facet cursor exceeds the supported size limit',
    );
  }

  return cursor;
}

function collectFacetPartitions(
  nodes: readonly WorkdayFacetNode[],
  result: WorkdayFacetPartition[] = [],
  depth = 0,
  isNested = false,
  seenFlatParameters = new Set(
    result.filter((facet) => !facet.isNested).map(({ facetParameter }) => facetParameter),
  ),
): WorkdayFacetPartition[] {
  if (depth > WORKDAY_MAX_FACET_TREE_DEPTH) {
    if (isNested) {
      return result;
    }

    throw new AdapterError(
      'workday',
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Workday facet tree exceeded the supported nesting depth',
    );
  }

  for (const node of nodes) {
    const childNodes = node.values ?? [];
    const leafValues = childNodes.filter(
      (value): value is WorkdayFacetNode & { readonly id: string; readonly count: number } =>
        typeof value.id === 'string' &&
        typeof value.count === 'number' &&
        (value.values?.length ?? 0) === 0,
    );

    if (
      node.facetParameter !== undefined &&
      node.facetParameter !== null &&
      leafValues.length > 0
    ) {
      if (new Set(leafValues.map(({ id }) => id)).size !== leafValues.length) {
        if (!isNested) {
          throw new AdapterError(
            'workday',
            'fetch-jobs',
            'INVALID_RESPONSE',
            `Workday returned duplicate values for facet ${node.facetParameter}`,
          );
        }
      } else {
        if (!isNested && seenFlatParameters.has(node.facetParameter)) {
          throw new AdapterError(
            'workday',
            'fetch-jobs',
            'INVALID_RESPONSE',
            `Workday returned duplicate flat facet parameter ${node.facetParameter}`,
          );
        }

        if (!isNested) {
          seenFlatParameters.add(node.facetParameter);
        }

        result.push({
          facetParameter: node.facetParameter,
          values: leafValues,
          isNested,
        });
      }
    }

    const childIsNested =
      isNested ||
      node.facetParameter === undefined ||
      node.facetParameter === null ||
      leafValues.length !== childNodes.length;

    collectFacetPartitions(childNodes, result, depth + 1, childIsNested, seenFlatParameters);
  }

  return result;
}

function sumFacetValues(facet: WorkdayFacetPartition): number {
  return facet.values.reduce(
    (sum, value) => Math.min(Number.MAX_SAFE_INTEGER, sum + value.count),
    0,
  );
}

function deriveExpectedTotal(
  total: number | undefined,
  facets: readonly WorkdayFacetNode[],
): number | undefined {
  if (total === undefined) {
    return undefined;
  }

  if (total !== WORKDAY_QUERY_RESULT_LIMIT) {
    return total;
  }

  // A capped count is trusted only when three flat facets agree; nested facets do not vote.
  const flatFacetSums = collectFacetPartitions(facets)
    .filter((facet) => !facet.isNested)
    .map(sumFacetValues);
  const frequencies = new Map<number, number>();

  for (const count of flatFacetSums) {
    frequencies.set(count, (frequencies.get(count) ?? 0) + 1);
  }

  const candidates = [...frequencies]
    .filter(([count, frequency]) => count >= total && frequency >= 3)
    .sort((left, right) => right[1] - left[1] || left[0] - right[0]);
  const expectedTotal = candidates[0]?.[0];

  // A larger flat sum below 2x is evidence that the candidate is still too small.
  if (
    expectedTotal === undefined ||
    flatFacetSums.some((count) => count > expectedTotal && count < expectedTotal * 2)
  ) {
    return undefined;
  }

  return expectedTotal;
}

function createFacetPartitions(
  facets: readonly WorkdayFacetNode[],
  appliedFacets: Record<string, string[]>,
  depth: number,
  total: number,
): WorkdayQuery[] {
  if (depth >= WORKDAY_MAX_FACET_DEPTH) {
    return [];
  }

  const preferredFacets = new Map<string, WorkdayFacetPartition>();

  for (const facet of collectFacetPartitions(facets)) {
    const existing = preferredFacets.get(facet.facetParameter);

    if (existing === undefined || (existing.isNested && !facet.isNested)) {
      preferredFacets.set(facet.facetParameter, facet);
    }
  }

  const candidates = [...preferredFacets.values()]
    .filter(
      (facet) =>
        !Object.hasOwn(appliedFacets, facet.facetParameter) &&
        facet.values.filter((value) => value.count > 0).length > 1,
    )
    .map((facet) => ({
      facet,
      countSum: sumFacetValues(facet),
      maxCount: Math.max(...facet.values.map((value) => value.count)),
    }))
    // Counts may overlap; require at least the parent total to reject non-job facets.
    .filter(({ countSum }) => countSum >= total);

  // Prefer a single-valued facet whose counts exactly cover the expected total.
  const exactCandidates = candidates.filter(({ countSum }) => countSum === total);
  const partitionCandidates = exactCandidates.length > 0 ? exactCandidates : candidates;
  const boundedCandidates = partitionCandidates.filter(
    ({ maxCount }) => maxCount < WORKDAY_QUERY_RESULT_LIMIT,
  );
  const selected = (boundedCandidates.length > 0 ? boundedCandidates : partitionCandidates).sort(
    (left, right) =>
      left.facet.values.length - right.facet.values.length || left.maxCount - right.maxCount,
  )[0]?.facet;

  if (selected === undefined) {
    return [];
  }

  const uniqueValues = new Set(
    selected.values.filter((value) => value.count > 0).map(({ id }) => id),
  );

  const partitions = [...uniqueValues].map((id): WorkdayQuery => ({
    appliedFacets: {
      ...appliedFacets,
      [selected.facetParameter]: [id],
    },
    offset: 0,
    depth: depth + 1,
  }));

  return partitions.length > 1 ? partitions : [];
}

function invalidWorkdayCursor(): AdapterError {
  return new AdapterError('workday', 'fetch-jobs', 'INVALID_RESPONSE', 'Workday cursor is invalid');
}

export function createWorkdayAdapter(options: WorkdayAdapterOptions = {}): WorkdayAdapter {
  return new WorkdayAdapter(options);
}
