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
  normalizeCompensation,
  normalizeEmploymentType,
  normalizeWorkplaceType,
  optionalString,
  requestJson,
  verifyUsingCount,
} from '@relay/adapter-utils';
import type { AdapterDependencies } from '@relay/adapter-utils';

const LeverOffsetCursorSchema = z
  .string()
  .regex(/^\d+$/u)
  .transform(Number)
  .pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER));

const LeverPostingSchema = z.object({
  id: z.string(),
  text: z.string(),
  hostedUrl: z.string().nullish(),
  applyUrl: z.string().nullish(),
  descriptionPlain: z.string().nullish(),
  description: z.string().nullish(),
  createdAt: z.union([z.number(), z.string()]).nullish(),
  country: z.string().nullish(),
  workplaceType: z.string().nullish(),
  categories: z
    .object({
      team: z.string().nullish(),
      department: z.string().nullish(),
      location: z.string().nullish(),
      allLocations: z.array(z.string()).optional(),
      commitment: z.string().nullish(),
    })
    .nullish(),
  salaryRange: z
    .object({
      min: z.number().nullish(),
      max: z.number().nullish(),
      currency: z.string().nullish(),
      interval: z.string().nullish(),
    })
    .nullish(),
});

const LeverResponseSchema = z.array(LeverPostingSchema);

type LeverPosting = z.infer<typeof LeverPostingSchema>;

export interface LeverAdapterOptions extends AdapterDependencies {
  readonly region?: 'global' | 'eu';
}

export class LeverAdapter implements ATSAdapter {
  readonly provider = 'lever' as const;
  readonly capabilities: AdapterCapabilities = {
    access: 'public',
    pagination: 'offset',
    supportsBoardVerification: true,
  };

  private readonly httpClient: HttpClient;
  private readonly region: 'global' | 'eu';

  constructor(options: LeverAdapterOptions = {}) {
    this.httpClient = getHttpClient(options);
    this.region = options.region ?? 'global';
  }

  async verifyBoard(
    board: BoardInput,
    context: AdapterExecutionContext,
  ): Promise<BoardVerification> {
    const parsedBoard = BoardInputSchema.parse(board);

    return verifyUsingCount(this.provider, parsedBoard, async () => {
      const page = await this.fetchJobs(
        { ...parsedBoard, provider: this.provider },
        undefined,
        context,
      );

      // A full page may be either exactly 100 jobs or the first page of a
      // larger board. Lever exposes no authoritative total in this response.
      return page.jobs.length < 100 ? page.jobs.length : undefined;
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

    const offset = parseOffset(cursor);
    const region = this.resolveRegion(parsedBoard);
    const apiHost = region === 'eu' ? 'api.eu.lever.co' : 'api.lever.co';
    const url = new URL(
      `https://${apiHost}/v0/postings/${encodeURIComponent(parsedBoard.boardId)}`,
    );

    url.searchParams.set('mode', 'json');
    url.searchParams.set('skip', String(offset));
    url.searchParams.set('limit', '100');

    const postings = await requestJson<z.infer<typeof LeverResponseSchema>>(
      this.provider,
      'fetch-jobs',
      this.httpClient,
      { url },
      LeverResponseSchema,
      context,
    );

    if (postings.length > 100) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Lever returned more postings than the requested page size',
      );
    }

    const jobs = postings.map((posting) => this.normalizeJob(parsedBoard, posting));
    const nextOffset = offset + postings.length;

    return createAdapterPage(this.provider, parsedBoard, cursor, {
      jobs,
      ...(postings.length === 100 ? { nextCursor: String(nextOffset) } : {}),
    });
  }

  private resolveRegion(board: BoardConfig): 'global' | 'eu' {
    if (board.careerSiteUrl !== undefined) {
      const hostname = new URL(board.careerSiteUrl).hostname;

      if (hostname === 'jobs.eu.lever.co') {
        return 'eu';
      }
    }

    return this.region;
  }

  private normalizeJob(board: BoardConfig, posting: LeverPosting): JobDraft {
    const canonicalUrl = optionalString(posting.hostedUrl) ?? optionalString(posting.applyUrl);

    if (canonicalUrl === undefined) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Lever posting is missing hostedUrl and applyUrl',
      );
    }

    const locations: JobLocation[] = [];
    const locationNames = posting.categories?.allLocations ?? [];
    const workplaceType = normalizeWorkplaceType(posting.workplaceType);

    for (const name of locationNames) {
      const location = createLocation(name, workplaceType, {
        ...(posting.country !== undefined ? { countryCode: posting.country } : {}),
      });

      if (location !== undefined) {
        locations.push(location);
      }
    }

    if (locations.length === 0) {
      const location = createLocation(posting.categories?.location, workplaceType, {
        ...(posting.country !== undefined ? { countryCode: posting.country } : {}),
      });

      if (location !== undefined) {
        locations.push(location);
      }
    }

    const compensation = normalizeCompensation({
      minAmount: posting.salaryRange?.min,
      maxAmount: posting.salaryRange?.max,
      currency: posting.salaryRange?.currency,
      interval: posting.salaryRange?.interval,
    });

    return createJobDraft(this.provider, board.boardId, {
      externalId: posting.id,
      canonicalUrl,
      applicationUrl: optionalString(posting.applyUrl) ?? canonicalUrl,
      title: posting.text,
      description: optionalString(posting.descriptionPlain) ?? optionalString(posting.description),
      department: optionalString(posting.categories?.department),
      team: optionalString(posting.categories?.team),
      employmentType: normalizeEmploymentType(posting.categories?.commitment),
      locations,
      compensation,
      publishedAt: dateToIso(posting.createdAt),
    });
  }
}

function parseOffset(cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }

  const parsed = LeverOffsetCursorSchema.safeParse(cursor);

  if (!parsed.success) {
    throw new AdapterError('lever', 'fetch-jobs', 'INVALID_RESPONSE', 'Lever cursor is invalid');
  }

  return parsed.data;
}

export function createLeverAdapter(options: LeverAdapterOptions = {}): LeverAdapter {
  return new LeverAdapter(options);
}
