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
  optionalString,
  requestJson,
  verifyUsingFirstPage,
} from '@relay/adapter-utils';
import type { AdapterDependencies } from '@relay/adapter-utils';

const GreenhouseJobSchema = z.object({
  id: z.union([z.string(), z.number()]),
  title: z.string(),
  updated_at: z.string().nullish(),
  first_published: z.string().nullish(),
  absolute_url: z.string().nullish(),
  content: z.string().nullish(),
  location: z.object({ name: z.string().nullish() }).nullish(),
  departments: z.array(z.object({ name: z.string().nullish() })).optional(),
  offices: z
    .array(
      z.object({
        name: z.string().nullish(),
        location: z.string().nullish(),
      }),
    )
    .optional(),
});

const GreenhouseResponseSchema = z.object({
  jobs: z.array(GreenhouseJobSchema),
  meta: z.object({ total: z.number().int().nonnegative().optional() }).optional(),
});

type GreenhouseJob = z.infer<typeof GreenhouseJobSchema>;

export type GreenhouseAdapterOptions = AdapterDependencies;

export class GreenhouseAdapter implements ATSAdapter {
  readonly provider = 'greenhouse' as const;
  readonly capabilities: AdapterCapabilities = {
    access: 'public',
    pagination: 'none',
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

    if (cursor !== undefined) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'UNSUPPORTED_OPERATION',
        'Greenhouse returns all published jobs in one response',
      );
    }

    const url = new URL(
      `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(parsedBoard.boardId)}/jobs`,
    );
    url.searchParams.set('content', 'true');

    const response = await requestJson<z.infer<typeof GreenhouseResponseSchema>>(
      this.provider,
      'fetch-jobs',
      this.httpClient,
      { url },
      GreenhouseResponseSchema,
      context,
    );

    return { jobs: response.jobs.map((job) => this.normalizeJob(parsedBoard, job)) };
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
    const offices = job.offices ?? [];

    for (const office of offices) {
      const location = createLocation(office.location ?? office.name, 'UNSPECIFIED');

      if (location !== undefined) {
        locations.push(location);
      }
    }

    if (locations.length === 0) {
      const location = createLocation(job.location?.name, 'UNSPECIFIED');

      if (location !== undefined) {
        locations.push(location);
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

export function createGreenhouseAdapter(
  options: GreenhouseAdapterOptions = {},
): GreenhouseAdapter {
  return new GreenhouseAdapter(options);
}
