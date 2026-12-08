import { createRequire } from 'node:module';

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
  createAdapterPage,
  createJobDraft,
  createLocation,
  dateToIso,
  getHttpClient,
  optionalString,
  requestJsonWithMetadata,
  verifyUsingCount,
} from '@relay/adapter-utils';
import type { AdapterDependencies } from '@relay/adapter-utils';

const require = createRequire(import.meta.url);
const LinkHeader = require('http-link-header') as {
  parse(value: string): { refs: readonly { uri: string; rel?: string }[] };
};

const GreenhousePageParameterSchema = z
  .string()
  .regex(/^\d+$/u)
  .transform(Number)
  .pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER));

const GreenhouseJobSchema = z.object({
  id: z.union([z.string(), z.number()]),
  title: z.string(),
  updated_at: z.string().nullish(),
  first_published: z.string().nullish(),
  absolute_url: z.string().nullish(),
  content: z.string().nullish(),
  location: z.object({ name: z.string().nullish() }).nullish(),
  departments: z.array(z.object({ name: z.string().nullish() })).nullish(),
  offices: z
    .array(
      z.object({
        name: z.string().nullish(),
        location: z.string().nullish(),
      }),
    )
    .nullish(),
});

const GreenhouseResponseSchema = z.object({
  jobs: z.array(GreenhouseJobSchema),
  meta: z
    .object({
      total: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish(),
    })
    .nullish(),
});

type GreenhouseJob = z.infer<typeof GreenhouseJobSchema>;

export type GreenhouseAdapterOptions = AdapterDependencies;

export class GreenhouseAdapter implements ATSAdapter {
  readonly provider = 'greenhouse' as const;
  readonly capabilities: AdapterCapabilities = {
    access: 'public',
    pagination: 'cursor',
    supportsBoardVerification: true,
  };

  private readonly httpClient: HttpClient;

  constructor(options: GreenhouseAdapterOptions = {}) {
    this.httpClient = getHttpClient(options);
  }

  async verifyBoard(
    board: BoardInput,
    context: AdapterExecutionContext,
  ): Promise<BoardVerification> {
    const parsedBoard = BoardInputSchema.parse(board);

    return verifyUsingCount(this.provider, parsedBoard, async () => {
      const response = await requestJsonWithMetadata(
        this.provider,
        'verify-board',
        this.httpClient,
        { url: this.createInitialUrl({ ...parsedBoard, provider: this.provider }) },
        GreenhouseResponseSchema,
        context,
      );

      const total = response.data.meta?.total ?? undefined;

      if (
        (total !== undefined && total < response.data.jobs.length) ||
        (total !== undefined && total > 0 && response.data.jobs.length === 0)
      ) {
        throw new AdapterError(
          this.provider,
          'verify-board',
          'INVALID_RESPONSE',
          'Greenhouse returned an inconsistent first-page total',
        );
      }

      // Without provider total metadata, a full page or a page with a next
      // link may be only a partial result. Do not publish a misleading count.
      if (total !== undefined) {
        return total;
      }

      const hasNextPage =
        this.extractNextLink(
          response.headers.get('link'),
          { ...parsedBoard, provider: this.provider },
          'verify-board',
        ) !== undefined;

      return !hasNextPage && response.data.jobs.length < 100
        ? response.data.jobs.length
        : undefined;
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

    const url =
      cursor === undefined
        ? this.createInitialUrl(parsedBoard)
        : this.validateCursor(parsedBoard, cursor);
    const response = await requestJsonWithMetadata(
      this.provider,
      'fetch-jobs',
      this.httpClient,
      { url },
      GreenhouseResponseSchema,
      context,
    );
    const nextUrlFromHeader = this.extractNextLink(response.headers.get('link'), parsedBoard);

    const total = response.data.meta?.total;

    const pageNumber = parsePositivePageParameter(url.searchParams.get('page'), 1, 'page');
    const pageSize = parsePositivePageParameter(url.searchParams.get('per_page'), 100, 'per_page');
    const startOffset = (pageNumber - 1) * pageSize;
    const returnedThrough = startOffset + response.data.jobs.length;
    const nextPageNumber =
      nextUrlFromHeader === undefined
        ? undefined
        : parsePositivePageParameter(nextUrlFromHeader.searchParams.get('page'), 1, 'page');
    const nextPageSize =
      nextUrlFromHeader === undefined
        ? undefined
        : parsePositivePageParameter(
            nextUrlFromHeader.searchParams.get('per_page'),
            100,
            'per_page',
          );

    if (
      !Number.isSafeInteger(startOffset) ||
      !Number.isSafeInteger(returnedThrough) ||
      (nextUrlFromHeader !== undefined &&
        (nextPageNumber !== pageNumber + 1 || nextPageSize !== pageSize)) ||
      (total !== undefined &&
        total !== null &&
        (returnedThrough > total ||
          (response.data.jobs.length === 0 && startOffset < total) ||
          (nextUrlFromHeader === undefined && returnedThrough < total) ||
          (nextUrlFromHeader !== undefined && returnedThrough >= total)))
    ) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Greenhouse returned an inconsistent pagination page',
      );
    }

    // Greenhouse defaults to 100 records per page. If the provider omits both
    // total metadata and a Link header on a full page, probe the next page
    // rather than treating an ambiguous full page as a complete snapshot.
    const nextUrl =
      nextUrlFromHeader ??
      ((total === undefined || total === null) && response.data.jobs.length === pageSize
        ? this.createNextPageUrl(url, parsedBoard, pageNumber, pageSize)
        : undefined);

    return createAdapterPage(this.provider, parsedBoard, cursor, {
      jobs: response.data.jobs.map((job) => this.normalizeJob(parsedBoard, job)),
      ...(nextUrl === undefined ? {} : { nextCursor: nextUrl.toString() }),
    });
  }

  private createNextPageUrl(
    currentUrl: URL,
    board: BoardConfig,
    currentPage: number,
    pageSize: number,
  ): URL {
    const nextPage = currentPage + 1;

    if (!Number.isSafeInteger(nextPage)) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Greenhouse pagination page exceeds the supported range',
      );
    }

    const nextUrl = new URL(currentUrl);

    nextUrl.searchParams.set('page', String(nextPage));
    nextUrl.searchParams.set('per_page', String(pageSize));

    return this.validateCursor(board, nextUrl.toString());
  }

  private createInitialUrl(board: BoardConfig): URL {
    const url = new URL(
      `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board.boardId)}/jobs`,
    );

    url.searchParams.set('content', 'true');
    url.searchParams.set('per_page', '100');

    return url;
  }

  private validateCursor(board: BoardConfig, cursor: string): URL {
    if (cursor.trim().length === 0) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Greenhouse pagination cursor is empty',
      );
    }

    let url: URL;

    try {
      url = new URL(cursor, this.createInitialUrl(board));
    } catch (cause) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Greenhouse pagination cursor is not a valid URL',
        { cause },
      );
    }

    const expectedPath = this.createInitialUrl(board).pathname;

    if (
      url.origin !== 'https://boards-api.greenhouse.io' ||
      url.pathname !== expectedPath ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.hash.length > 0
    ) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Greenhouse pagination cursor points outside the configured jobs endpoint',
      );
    }

    const allowedQueryParameters = new Set(['content', 'page', 'per_page']);

    if (
      [...url.searchParams.keys()].some((key) => !allowedQueryParameters.has(key)) ||
      ['content', 'page', 'per_page'].some((key) => url.searchParams.getAll(key).length > 1)
    ) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Greenhouse pagination cursor contains unsupported query parameters',
      );
    }

    const page = parsePositivePageParameter(url.searchParams.get('page'), 1, 'page');
    const pageSize = parsePositivePageParameter(url.searchParams.get('per_page'), 100, 'per_page');

    if (page <= 1) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Greenhouse pagination cursor did not advance to a later page',
      );
    }

    if (pageSize > 100) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Greenhouse pagination cursor exceeds the supported page size',
      );
    }

    url.searchParams.set('content', 'true');

    return url;
  }

  private extractNextLink(
    header: string | null,
    board: BoardConfig,
    operation: 'verify-board' | 'fetch-jobs' = 'fetch-jobs',
  ): URL | undefined {
    if (header === null) {
      return undefined;
    }

    let links: ReturnType<typeof LinkHeader.parse>;

    try {
      links = LinkHeader.parse(header);
    } catch (cause) {
      throw new AdapterError(
        this.provider,
        operation,
        'INVALID_RESPONSE',
        'Greenhouse returned a malformed pagination Link header',
        { cause },
      );
    }

    const nextLink = links.refs.find((link) =>
      link.rel?.toLowerCase().split(/\s+/u).includes('next'),
    );

    return nextLink === undefined ? undefined : this.validateCursor(board, nextLink.uri);
  }

  private normalizeJob(board: BoardConfig, job: GreenhouseJob): JobDraft {
    const canonicalUrl = optionalString(job.absolute_url);

    if (canonicalUrl === undefined) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Greenhouse posting is missing absolute_url',
      );
    }

    const locations: JobLocation[] = [];
    const primaryLocation = createLocation(job.location?.name, 'UNSPECIFIED');

    if (primaryLocation !== undefined) {
      locations.push(primaryLocation);
    } else {
      for (const office of job.offices ?? []) {
        const location = createLocation(office.location ?? office.name, 'UNSPECIFIED');

        if (location !== undefined) {
          locations.push(location);
        }
      }
    }

    return createJobDraft(this.provider, board.boardId, {
      externalId: String(job.id),
      canonicalUrl,
      applicationUrl: canonicalUrl,
      title: job.title,
      description: optionalString(job.content),
      department: optionalString(job.departments?.[0]?.name),
      employmentType: 'UNKNOWN',
      locations,
      publishedAt: dateToIso(job.first_published),
      updatedAt: dateToIso(job.updated_at),
    });
  }
}

function parsePositivePageParameter(value: string | null, fallback: number, name: string): number {
  if (value === null) {
    return fallback;
  }

  const result = GreenhousePageParameterSchema.safeParse(value);

  if (!result.success) {
    throw new AdapterError(
      'greenhouse',
      'fetch-jobs',
      'INVALID_RESPONSE',
      `Greenhouse pagination parameter ${name} is invalid`,
    );
  }

  return result.data;
}

export function createGreenhouseAdapter(options: GreenhouseAdapterOptions = {}): GreenhouseAdapter {
  return new GreenhouseAdapter(options);
}
