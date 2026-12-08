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
  normalizeEmploymentType,
  normalizeWorkplaceType,
  optionalString,
  requestJson,
  verifyUsingFirstPage,
} from '@relay/adapter-utils';
import type { AdapterDependencies } from '@relay/adapter-utils';

const WorkableLocationSchema = z.object({
  name: z.string().nullish(),
  city: z.string().nullish(),
  state: z.string().nullish(),
  region: z.string().nullish(),
  country: z.string().nullish(),
  country_code: z.string().nullish(),
  countryCode: z.string().nullish(),
  telecommuting: z.boolean().nullish(),
  workplace_type: z.string().nullish(),
  hidden: z.boolean().nullish(),
});

const WorkableJobSchema = z.object({
  title: z.string(),
  shortcode: z.string(),
  url: z.string().nullish(),
  shortlink: z.string().nullish(),
  application_url: z.string().nullish(),
  published_on: z.string().nullish(),
  created_at: z.string().nullish(),
  employment_type: z.string().nullish(),
  department: z.string().nullish(),
  telecommuting: z.boolean().nullish(),
  location: z.union([z.string(), WorkableLocationSchema]).nullish(),
  locations: z.array(z.union([z.string(), WorkableLocationSchema])).nullish(),
  city: z.string().nullish(),
  state: z.string().nullish(),
  region: z.string().nullish(),
  country: z.string().nullish(),
  country_code: z.string().nullish(),
  description: z.string().nullish(),
  full_description: z.string().nullish(),
});

const WorkableResponseSchema = z.object({
  name: z.string().nullish(),
  jobs: z.array(WorkableJobSchema),
});

type WorkableJob = z.infer<typeof WorkableJobSchema>;

export type WorkableAdapterOptions = AdapterDependencies;

export class WorkableAdapter implements ATSAdapter {
  readonly provider = 'workable' as const;
  readonly capabilities: AdapterCapabilities = {
    access: 'public',
    pagination: 'none',
    supportsBoardVerification: true,
  };

  private readonly httpClient: HttpClient;

  constructor(options: WorkableAdapterOptions = {}) {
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
        'Workable widget endpoint does not expose a supported pagination cursor',
      );
    }

    const url = new URL(
      `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(parsedBoard.boardId)}`,
    );

    url.searchParams.set('details', 'true');

    const response = await requestJson<z.infer<typeof WorkableResponseSchema>>(
      this.provider,
      'fetch-jobs',
      this.httpClient,
      { url },
      WorkableResponseSchema,
      context,
    );

    const grouped = new Map<string, WorkableJob>();

    for (const job of response.jobs) {
      const existing = grouped.get(job.shortcode);

      if (existing === undefined) {
        grouped.set(job.shortcode, {
          ...job,
          locations: extractLocations(job),
        });
      } else {
        grouped.set(job.shortcode, {
          ...existing,
          locations: [...(existing.locations ?? []), ...extractLocations(job)],
        });
      }
    }

    return createAdapterPage(this.provider, parsedBoard, cursor, {
      jobs: [...grouped.values()].map((job) => this.normalizeJob(parsedBoard, job)),
    });
  }

  private normalizeJob(board: BoardConfig, job: WorkableJob): JobDraft {
    const canonicalUrl = optionalString(job.url) ?? optionalString(job.shortlink);

    if (canonicalUrl === undefined) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Workable posting is missing url and shortlink',
      );
    }

    const locations: JobLocation[] = [];
    const remote = job.telecommuting === true;
    const workplaceType = normalizeWorkplaceType(undefined, { remote });

    for (const item of job.locations ?? []) {
      let location: JobLocation | undefined;

      if (typeof item === 'string') {
        location = createLocation(item, workplaceType);
      } else {
        const hidden = item.hidden === true;
        const region = hidden ? undefined : (item.state ?? item.region);
        const city = hidden ? undefined : item.city;
        const countryCode = item.country_code ?? item.countryCode;
        const country = optionalString(item.country);
        const name = hidden
          ? undefined
          : (optionalString(item.name) ??
            [city, region, country].map(optionalString).filter(Boolean).join(', '));

        location = createLocation(
          name,
          normalizeWorkplaceType(item.workplace_type, {
            remote: item.telecommuting ?? remote,
          }),
          {
            ...(city !== undefined ? { city } : {}),
            ...(region !== undefined ? { region } : {}),
            ...(countryCode !== undefined ? { countryCode } : {}),
          },
        );
      }

      if (location !== undefined) {
        locations.push(location);
      }
    }

    if (locations.length === 0) {
      if (typeof job.location === 'string') {
        const location = createLocation(job.location, workplaceType);

        if (location !== undefined) {
          locations.push(location);
        }
      } else if (job.location !== null && job.location !== undefined) {
        const hidden = job.location.hidden === true;
        const region = hidden ? undefined : (job.location.state ?? job.location.region);
        const city = hidden ? undefined : job.location.city;
        const countryCode = job.location.country_code ?? job.location.countryCode;
        const country = optionalString(job.location.country);
        const name = hidden
          ? undefined
          : (optionalString(job.location.name) ??
            [city, region, country].map(optionalString).filter(Boolean).join(', '));
        const location = createLocation(
          name,
          normalizeWorkplaceType(job.location.workplace_type, {
            remote: job.location.telecommuting ?? remote,
          }),
          {
            ...(city !== undefined ? { city } : {}),
            ...(region !== undefined ? { region } : {}),
            ...(countryCode !== undefined ? { countryCode } : {}),
          },
        );

        if (location !== undefined) {
          locations.push(location);
        }
      } else {
        const region = job.state ?? job.region;
        const countryCode = job.country_code;
        const location = createLocation(undefined, workplaceType, {
          ...(job.city !== undefined ? { city: job.city } : {}),
          ...(region !== undefined ? { region } : {}),
          ...(countryCode !== undefined ? { countryCode } : {}),
        });

        if (location !== undefined) {
          locations.push(location);
        }
      }
    }

    return createJobDraft(this.provider, board.boardId, {
      externalId: job.shortcode,
      canonicalUrl,
      applicationUrl: optionalString(job.application_url) ?? canonicalUrl,
      title: job.title,
      description: optionalString(job.full_description) ?? optionalString(job.description),
      department: optionalString(job.department),
      employmentType: normalizeEmploymentType(job.employment_type),
      locations,
      publishedAt: dateToIso(job.published_on) ?? dateToIso(job.created_at),
    });
  }
}

function extractLocations(job: WorkableJob): z.infer<typeof WorkableLocationSchema>[] {
  const locations = (job.locations ?? []).map((location) =>
    typeof location === 'string' ? { name: location } : location,
  );

  if (typeof job.location === 'string') {
    locations.push({ name: job.location });
  } else if (job.location !== undefined && job.location !== null) {
    locations.push(job.location);
  } else if (
    job.city !== undefined ||
    job.state !== undefined ||
    job.region !== undefined ||
    job.country_code !== undefined
  ) {
    locations.push({
      city: job.city,
      state: job.state,
      country: job.country,
      country_code: job.country_code,
    });
  }

  const seen = new Set<string>();

  return locations.filter((location) => {
    const key = [
      location.name ?? '',
      location.city ?? '',
      location.state ?? '',
      location.country_code ?? location.countryCode ?? '',
      location.workplace_type ?? '',
      location.telecommuting === true ? 'remote' : '',
    ].join('|');

    if (seen.has(key)) {
      return false;
    }

    seen.add(key);

    return true;
  });
}

export function createWorkableAdapter(options: WorkableAdapterOptions = {}): WorkableAdapter {
  return new WorkableAdapter(options);
}
