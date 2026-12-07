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
  normalizeCompensation,
  normalizeEmploymentType,
  normalizeWorkplaceType,
  optionalString,
  requestJson,
  verifyUsingFirstPage,
} from '@relay/adapter-utils';
import type { AdapterDependencies } from '@relay/adapter-utils';

const AshbyAddressSchema = z.object({
  addressLocality: z.string().nullish(),
  addressRegion: z.string().nullish(),
  addressCountry: z.string().nullish(),
});

const AshbyJobSchema = z.object({
  id: z.string().optional(),
  title: z.string(),
  location: z.string().nullish(),
  secondaryLocations: z
    .array(
      z.object({
        location: z.string().nullish(),
        address: AshbyAddressSchema.nullish(),
      }),
    )
    .optional(),
  department: z.string().nullish(),
  team: z.string().nullish(),
  isListed: z.boolean().optional(),
  isRemote: z.boolean().nullish(),
  workplaceType: z.string().nullish(),
  employmentType: z.string().nullish(),
  descriptionPlain: z.string().nullish(),
  descriptionHtml: z.string().nullish(),
  publishedAt: z.string().nullish(),
  jobUrl: z.string().nullish(),
  applyUrl: z.string().nullish(),
  address: z.object({ postalAddress: AshbyAddressSchema.nullish() }).nullish(),
  compensation: z
    .object({
      compensationTiers: z
        .array(
          z.object({
            components: z.array(
              z.object({
                compensationType: z.string().optional(),
                interval: z.string().nullish(),
                currencyCode: z.string().nullish(),
                minValue: z.number().nullish(),
                maxValue: z.number().nullish(),
              }),
            ),
          }),
        )
        .optional(),
      summaryComponents: z
        .array(
          z.object({
            compensationType: z.string().optional(),
            interval: z.string().nullish(),
            currencyCode: z.string().nullish(),
            minValue: z.number().nullish(),
            maxValue: z.number().nullish(),
          }),
        )
        .optional(),
    })
    .nullish(),
});

const AshbyResponseSchema = z.object({
  jobs: z.array(AshbyJobSchema),
});

type AshbyJob = z.infer<typeof AshbyJobSchema>;

export type AshbyAdapterOptions = AdapterDependencies;

export class AshbyAdapter implements ATSAdapter {
  readonly provider = 'ashby' as const;
  readonly capabilities: AdapterCapabilities = {
    access: 'public',
    pagination: 'none',
    supportsBoardVerification: true,
  };

  private readonly httpClient: HttpClient;

  constructor(options: AshbyAdapterOptions = {}) {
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
        'Ashby job boards return a complete posting list without pagination',
      );
    }

    const url = new URL(
      `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(parsedBoard.boardId)}`,
    );

    url.searchParams.set('includeCompensation', 'true');

    const response = await requestJson<z.infer<typeof AshbyResponseSchema>>(
      this.provider,
      'fetch-jobs',
      this.httpClient,
      { url },
      AshbyResponseSchema,
      context,
    );

    const jobs = response.jobs
      .filter((job) => job.isListed !== false)
      .map((job) => this.normalizeJob(parsedBoard, job));

    return { jobs };
  }

  private normalizeJob(board: BoardConfig, job: AshbyJob): JobDraft {
    const canonicalUrl = optionalString(job.jobUrl) ?? optionalString(job.applyUrl);

    if (canonicalUrl === undefined) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Ashby posting is missing both jobUrl and applyUrl',
      );
    }

    const locations: JobLocation[] = [];
    const workplaceType =
      job.workplaceType === undefined || job.workplaceType === null
        ? normalizeWorkplaceType(undefined, {
            ...(typeof job.isRemote === 'boolean' ? { remote: job.isRemote } : {}),
          })
        : normalizeWorkplaceType(job.workplaceType);
    const primaryAddress = job.address?.postalAddress;
    const primaryLocation = createLocation(job.location, workplaceType, {
      ...(primaryAddress?.addressLocality !== undefined
        ? { city: primaryAddress.addressLocality }
        : {}),
      ...(primaryAddress?.addressRegion !== undefined
        ? { region: primaryAddress.addressRegion }
        : {}),
      ...(primaryAddress?.addressCountry !== undefined
        ? { countryCode: primaryAddress.addressCountry }
        : {}),
    });

    if (primaryLocation !== undefined) {
      locations.push(primaryLocation);
    }

    for (const secondary of job.secondaryLocations ?? []) {
      const address = secondary.address;
      const location = createLocation(secondary.location, workplaceType, {
        ...(address?.addressLocality !== undefined ? { city: address.addressLocality } : {}),
        ...(address?.addressRegion !== undefined ? { region: address.addressRegion } : {}),
        ...(address?.addressCountry !== undefined ? { countryCode: address.addressCountry } : {}),
      });

      if (location !== undefined) {
        locations.push(location);
      }
    }

    const salaryComponents =
      job.compensation?.summaryComponents ??
      job.compensation?.compensationTiers?.flatMap((tier) => tier.components) ??
      [];
    const salary = salaryComponents.find(
      (component) => component.compensationType?.toLowerCase() === 'salary',
    );
    const compensation = normalizeCompensation({
      currency: salary?.currencyCode,
      interval: salary?.interval,
      minAmount: salary?.minValue,
      maxAmount: salary?.maxValue,
    });

    return createJobDraft(this.provider, board.boardId, {
      externalId: job.id ?? canonicalUrl,
      canonicalUrl,
      applicationUrl: optionalString(job.applyUrl) ?? canonicalUrl,
      title: job.title,
      description: optionalString(job.descriptionPlain ?? job.descriptionHtml),
      department: optionalString(job.department),
      team: optionalString(job.team),
      employmentType: normalizeEmploymentType(job.employmentType),
      locations,
      compensation,
      publishedAt: dateToIso(job.publishedAt),
    });
  }
}

export function createAshbyAdapter(options: AshbyAdapterOptions = {}): AshbyAdapter {
  return new AshbyAdapter(options);
}
