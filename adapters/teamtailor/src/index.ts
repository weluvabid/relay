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

const TeamtailorResourceSchema = z.object({
  id: z.string(),
  type: z.string(),
  attributes: z.object({
    title: z.string().nullish(),
    body: z.string().nullish(),
    pitch: z.string().nullish(),
    'employment-type': z.string().nullish(),
    'remote-status': z.string().nullish(),
    'external-application-url': z.string().nullish(),
    'published-at': z.string().nullish(),
    'updated-at': z.string().nullish(),
  }),
  links: z.record(z.string(), z.string()).optional(),
  relationships: z
    .object({
      department: z
        .object({ data: z.object({ id: z.string(), type: z.string() }).nullable() })
        .optional(),
      locations: z
        .object({
          data: z.array(z.object({ id: z.string(), type: z.string() })),
        })
        .optional(),
    })
    .optional(),
});

const TeamtailorIncludedSchema = z.object({
  id: z.string(),
  type: z.string(),
  attributes: z.object({
    name: z.string().nullish(),
    city: z.string().nullish(),
    region: z.string().nullish(),
    country: z.string().nullish(),
    'country-code': z.string().nullish(),
  }),
});

const TeamtailorResponseSchema = z.object({
  data: z.array(TeamtailorResourceSchema),
  included: z.array(TeamtailorIncludedSchema).optional(),
  links: z.object({ next: z.string().nullish() }).optional(),
});

type TeamtailorResource = z.infer<typeof TeamtailorResourceSchema>;
type TeamtailorIncluded = z.infer<typeof TeamtailorIncludedSchema>;

export interface TeamtailorAdapterOptions extends AdapterDependencies {
  readonly apiToken?: string;
  readonly region?: 'eu' | 'na' | 'au';
}

export class TeamtailorAdapter implements ATSAdapter {
  readonly provider = 'teamtailor' as const;
  readonly capabilities: AdapterCapabilities = {
    access: 'credentialed',
    pagination: 'cursor',
    supportsBoardVerification: true,
  };

  private readonly httpClient: HttpClient;
  private readonly apiToken: string | undefined;
  private readonly apiHost: string;

  constructor(options: TeamtailorAdapterOptions = {}) {
    this.httpClient = getHttpClient(options);
    this.apiToken = options.apiToken;
    this.apiHost = resolveApiHost(options.region ?? 'eu');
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

    if (this.apiToken === undefined || this.apiToken.trim().length === 0) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'AUTH_REQUIRED',
        'Teamtailor requires a customer-issued Public Read API token',
      );
    }

    const url = cursor === undefined ? this.createInitialUrl() : this.validateCursor(cursor);
    const headers = new Headers({
      authorization: `Token token=${this.apiToken}`,
      'x-api-version': '20240404',
    });
    const response = await requestJson<z.infer<typeof TeamtailorResponseSchema>>(
      this.provider,
      'fetch-jobs',
      this.httpClient,
      { url, headers },
      TeamtailorResponseSchema,
      context,
    );

    const included = new Map<string, TeamtailorIncluded>(
      (response.included ?? []).map((resource): [string, TeamtailorIncluded] => [
        `${resource.type}:${resource.id}`,
        resource,
      ]),
    );
    const jobs = response.data.map((resource) =>
      this.normalizeJob(parsedBoard, resource, included),
    );
    const nextUrl = optionalString(response.links?.next);

    return createAdapterPage(this.provider, parsedBoard, cursor, {
      jobs,
      ...(nextUrl === undefined ? {} : { nextCursor: this.validateCursor(nextUrl).toString() }),
    });
  }

  private createInitialUrl(): URL {
    const url = new URL(`https://${this.apiHost}/v1/jobs`);

    url.searchParams.set('filter[status]', 'published');
    url.searchParams.set('include', 'department,locations');
    url.searchParams.set('page[size]', '30');

    return url;
  }

  private validateCursor(cursor: string): URL {
    let url: URL;

    try {
      url = new URL(cursor);
    } catch (cause) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Teamtailor pagination cursor is not a valid URL',
        { cause },
      );
    }

    if (
      url.origin !== `https://${this.apiHost}` ||
      url.pathname !== '/v1/jobs' ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.hash.length > 0
    ) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Teamtailor pagination cursor points outside the configured jobs endpoint',
      );
    }

    const allowedQueryParameters = new Set([
      'page[after]',
      'page[size]',
      'filter[status]',
      'include',
    ]);
    const queryKeys = [...url.searchParams.keys()];

    if (
      queryKeys.some((key) => !allowedQueryParameters.has(key)) ||
      [...allowedQueryParameters].some((key) => url.searchParams.getAll(key).length > 1)
    ) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Teamtailor pagination cursor contains unsupported query parameters',
      );
    }

    const after = url.searchParams.get('page[after]');
    const pageSize = url.searchParams.get('page[size]');
    const status = url.searchParams.get('filter[status]');
    const include = url.searchParams.get('include');

    if (
      after === null ||
      after.trim().length === 0 ||
      (pageSize !== null && pageSize !== '30') ||
      (status !== null && status !== 'published') ||
      (include !== null && include !== 'department,locations')
    ) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Teamtailor pagination cursor contains invalid pagination state',
      );
    }

    if (pageSize === null) {
      url.searchParams.set('page[size]', '30');
    }

    if (status === null) {
      url.searchParams.set('filter[status]', 'published');
    }

    if (include === null) {
      url.searchParams.set('include', 'department,locations');
    }

    return url;
  }

  private normalizeJob(
    board: BoardConfig,
    resource: TeamtailorResource,
    included: ReadonlyMap<string, TeamtailorIncluded>,
  ): JobDraft {
    const attributes = resource.attributes;
    const title = optionalString(attributes.title);

    if (title === undefined) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Teamtailor posting is missing a non-empty title',
      );
    }

    const links = resource.links ?? {};
    const externalApplicationUrl =
      optionalString(links['careersite-job-apply-url']) ??
      optionalString(attributes['external-application-url']);
    const careersiteUrl =
      optionalString(links['careersite-job-url']) ??
      externalApplicationUrl ??
      this.buildCareerSiteUrl(board, resource.id);
    const applicationUrl = externalApplicationUrl ?? careersiteUrl;

    const locations: JobLocation[] = [];
    const locationRelations = resource.relationships?.locations?.data ?? [];

    for (const relation of locationRelations) {
      const locationResource = included.get(`${relation.type}:${relation.id}`);

      if (locationResource === undefined) {
        continue;
      }

      const location = createLocation(
        locationResource.attributes.name,
        normalizeWorkplaceType(attributes['remote-status']),
        {
          ...(locationResource.attributes.city !== undefined
            ? { city: locationResource.attributes.city }
            : {}),
          ...(locationResource.attributes.region !== undefined
            ? { region: locationResource.attributes.region }
            : {}),
          ...(locationResource.attributes['country-code'] !== undefined
            ? { countryCode: locationResource.attributes['country-code'] }
            : {}),
        },
      );

      if (location !== undefined) {
        locations.push(location);
      }
    }

    const departmentRelation = resource.relationships?.department?.data;
    const department =
      departmentRelation === undefined || departmentRelation === null
        ? undefined
        : optionalString(
            included.get(`${departmentRelation.type}:${departmentRelation.id}`)?.attributes.name,
          );

    return createJobDraft(this.provider, board.boardId, {
      externalId: resource.id,
      canonicalUrl: careersiteUrl,
      applicationUrl,
      title,
      description: optionalString(
        [attributes.pitch, attributes.body]
          .filter((section) => section !== null && section !== undefined)
          .join('\n\n'),
      ),
      department,
      employmentType: normalizeEmploymentType(attributes['employment-type']),
      locations,
      publishedAt: dateToIso(attributes['published-at']),
      updatedAt: dateToIso(attributes['updated-at']),
    });
  }

  private buildCareerSiteUrl(board: BoardConfig, jobId: string): string {
    if (board.careerSiteUrl === undefined) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Teamtailor job is missing a career-site URL and the board has no careerSiteUrl',
      );
    }

    return new URL(`/jobs/${encodeURIComponent(jobId)}`, board.careerSiteUrl).toString();
  }
}

function resolveApiHost(region: 'eu' | 'na' | 'au'): string {
  switch (region) {
    case 'na':
      return 'api.na.teamtailor.com';
    case 'au':
      return 'api.au.teamtailor.com';
    default:
      return 'api.teamtailor.com';
  }
}

export function createTeamtailorAdapter(options: TeamtailorAdapterOptions = {}): TeamtailorAdapter {
  return new TeamtailorAdapter(options);
}
