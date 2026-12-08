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
  createTenantUrl,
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

const RecruiteeLocationSchema = z.object({
  name: z.string().nullish(),
  city: z.string().nullish(),
  state: z.string().nullish(),
  state_name: z.string().nullish(),
  country: z.string().nullish(),
  country_code: z.string().nullish(),
});

const RecruiteeOfferSchema = z.object({
  id: z.union([z.string(), z.number()]),
  slug: z.string().nullish(),
  title: z.string(),
  status: z.string().nullish(),
  description: z.string().nullish(),
  requirements: z.string().nullish(),
  highlight: z.string().nullish(),
  department: z.string().nullish(),
  locations: z.array(RecruiteeLocationSchema).nullish(),
  location: z.string().nullish(),
  city: z.string().nullish(),
  state: z.string().nullish(),
  state_name: z.string().nullish(),
  country: z.string().nullish(),
  country_code: z.string().nullish(),
  remote: z.boolean().nullish(),
  hybrid: z.boolean().nullish(),
  on_site: z.boolean().nullish(),
  employment_type_code: z.string().nullish(),
  published_at: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  careers_url: z.string().nullish(),
  careers_apply_url: z.string().nullish(),
  salary: z
    .object({
      min: z.union([z.number(), z.string()]).nullish(),
      max: z.union([z.number(), z.string()]).nullish(),
      period: z.string().nullish(),
      currency: z.string().nullish(),
    })
    .nullish(),
});

const RecruiteeResponseSchema = z.object({
  offers: z.array(RecruiteeOfferSchema),
});

type RecruiteeOffer = z.infer<typeof RecruiteeOfferSchema>;

export interface RecruiteeAdapterOptions extends AdapterDependencies {
  readonly careersSiteToken?: string;
}

export class RecruiteeAdapter implements ATSAdapter {
  readonly provider = 'recruitee' as const;
  readonly capabilities: AdapterCapabilities = {
    access: 'mixed',
    pagination: 'none',
    supportsBoardVerification: true,
  };

  private readonly httpClient: HttpClient;
  private readonly careersSiteToken?: string;

  constructor(options: RecruiteeAdapterOptions = {}) {
    this.httpClient = getHttpClient(options);

    if (options.careersSiteToken !== undefined) {
      this.careersSiteToken = options.careersSiteToken;
    }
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
        'Recruitee Careers Site API returns all published offers in one response',
      );
    }

    const url = createTenantUrl(
      this.provider,
      parsedBoard.boardId,
      'recruitee.com',
      '/api/offers/',
    );
    const headers = new Headers();

    if (this.careersSiteToken !== undefined) {
      headers.set('x-careers-sites-token', this.careersSiteToken);
    }

    const response = await requestJson<z.infer<typeof RecruiteeResponseSchema>>(
      this.provider,
      'fetch-jobs',
      this.httpClient,
      { url, headers },
      RecruiteeResponseSchema,
      context,
    );

    const offers = response.offers.filter((offer) => {
      const status = offer.status?.trim().toLowerCase();

      return status === undefined || status === 'published';
    });

    return createAdapterPage(this.provider, parsedBoard, cursor, {
      jobs: offers.map((offer) => this.normalizeJob(parsedBoard, offer)),
    });
  }

  private normalizeJob(board: BoardConfig, offer: RecruiteeOffer): JobDraft {
    const fallbackUrl =
      offer.slug === undefined || offer.slug === null
        ? undefined
        : new URL(
            `/o/${encodeURIComponent(offer.slug)}`,
            `https://${board.boardId}.recruitee.com`,
          ).toString();
    const canonicalUrl = optionalString(offer.careers_url) ?? fallbackUrl;

    if (canonicalUrl === undefined) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Recruitee offer is missing careers_url and slug',
      );
    }

    const workplaceType = normalizeWorkplaceType(undefined, {
      ...(typeof offer.remote === 'boolean' ? { remote: offer.remote } : {}),
      ...(typeof offer.hybrid === 'boolean' ? { hybrid: offer.hybrid } : {}),
      ...(typeof offer.on_site === 'boolean' ? { onsite: offer.on_site } : {}),
    });
    const locations: JobLocation[] = [];

    for (const item of offer.locations ?? []) {
      const region = item.state_name ?? item.state;
      const location = createLocation(item.name, workplaceType, {
        ...(item.city !== undefined ? { city: item.city } : {}),
        ...(region !== undefined ? { region } : {}),
        ...(item.country_code !== undefined ? { countryCode: item.country_code } : {}),
      });

      if (location !== undefined) {
        locations.push(location);
      }
    }

    if (locations.length === 0) {
      const region = offer.state_name ?? offer.state;
      const location = createLocation(offer.location, workplaceType, {
        ...(offer.city !== undefined ? { city: offer.city } : {}),
        ...(region !== undefined ? { region } : {}),
        ...(offer.country_code !== undefined ? { countryCode: offer.country_code } : {}),
      });

      if (location !== undefined) {
        locations.push(location);
      }
    }

    const minSalary = toFiniteNumber(offer.salary?.min);
    const maxSalary = toFiniteNumber(offer.salary?.max);
    const hasPublishedSalary = (minSalary ?? 0) > 0 || (maxSalary ?? 0) > 0;
    const compensation = hasPublishedSalary
      ? normalizeCompensation({
          minAmount: minSalary,
          maxAmount: maxSalary,
          currency: offer.salary?.currency,
          interval: offer.salary?.period,
        })
      : undefined;

    return createJobDraft(this.provider, board.boardId, {
      externalId: String(offer.id),
      canonicalUrl,
      applicationUrl: optionalString(offer.careers_apply_url) ?? canonicalUrl,
      title: offer.title,
      description: optionalString(
        [offer.highlight, offer.description, offer.requirements].filter(Boolean).join('\n\n'),
      ),
      department: optionalString(offer.department),
      employmentType: normalizeEmploymentType(offer.employment_type_code),
      locations,
      compensation,
      publishedAt: parseRecruiteeDate(offer.published_at) ?? parseRecruiteeDate(offer.created_at),
      updatedAt: parseRecruiteeDate(offer.updated_at),
    });
  }
}

function parseRecruiteeDate(value: string | null | undefined): string | undefined {
  const normalized = optionalString(value);

  if (normalized === undefined) {
    return undefined;
  }

  const utcTimestamp = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/u.exec(normalized);
  const isoTimestamp =
    utcTimestamp === null ? normalized : `${utcTimestamp[1]}T${utcTimestamp[2]}Z`;

  return dateToIso(isoTimestamp);
}

function toFiniteNumber(value: number | string | null | undefined): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  if (typeof value === 'string' && value.trim().length === 0) {
    return undefined;
  }

  const parsed = typeof value === 'number' ? value : Number(value);

  return Number.isFinite(parsed) ? parsed : undefined;
}

export function createRecruiteeAdapter(options: RecruiteeAdapterOptions = {}): RecruiteeAdapter {
  return new RecruiteeAdapter(options);
}
