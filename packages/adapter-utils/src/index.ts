import * as z from 'zod';

import { AdapterError, AdapterPageSchema } from '@relay/adapter-sdk';
import type {
  AdapterExecutionContext,
  AdapterOperation,
  AdapterPage,
  BoardConfig,
  BoardInput,
} from '@relay/adapter-sdk';
import { CompensationSchema, JobDraftSchema } from '@relay/domain';
import type {
  ATSProvider,
  Compensation,
  CompensationInterval,
  EmploymentType,
  JobDraft,
  JobLocation,
  WorkplaceType,
} from '@relay/domain';
import { HttpClient, HttpRequestError } from '@relay/transport';
import type { HttpRequestOptions, HttpResponse, RuntimeSchema } from '@relay/transport';

const OptionalSecretSchema = z.preprocess(
  (value: unknown) => (typeof value === 'string' && value.trim().length === 0 ? undefined : value),
  z.string().trim().min(1).optional(),
);

export const AdapterEnvironmentSchema = z.object({
  RECRUITEE_CAREERS_SITE_TOKEN: OptionalSecretSchema,
  TEAMTAILOR_API_TOKEN: OptionalSecretSchema,
  TEAMTAILOR_REGION: z.enum(['eu', 'na', 'au']).default('eu'),
});

export type AdapterEnvironment = z.infer<typeof AdapterEnvironmentSchema>;

export function parseAdapterEnvironment(
  environment: Record<string, string | undefined>,
): AdapterEnvironment {
  return AdapterEnvironmentSchema.parse(environment);
}

export interface AdapterDependencies {
  readonly httpClient?: HttpClient;
}

export const OptionalStringSchema = z.string().nullish();
export const OptionalNumberSchema = z.number().finite().nullish();

export function optionalString(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null || value.trim().length === 0) {
    return undefined;
  }

  return value.trim();
}

export function dateToIso(value: string | number | null | undefined): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }

  const timestamp = typeof value === 'number' ? value : Date.parse(value);

  if (!Number.isFinite(timestamp)) {
    return undefined;
  }

  const date = new Date(timestamp);

  return Number.isNaN(date.valueOf()) ? undefined : date.toISOString();
}

export function normalizeEmploymentType(value: string | null | undefined): EmploymentType {
  const normalized = value
    ?.toLowerCase()
    .replaceAll(' ', '')
    .replaceAll('-', '')
    .replaceAll('_', '')
    .replaceAll('/', '');

  switch (normalized) {
    case 'fulltime':
    case 'fully':
    case 'permanent':
    case 'permanentfulltime':
    case 'fulltimepermanent':
      return 'FULL_TIME';
    case 'part':
    case 'parttime':
    case 'permanentparttime':
      return 'PART_TIME';
    case 'contract':
    case 'contracttemp':
    case 'fixedtermcontract':
    case 'fixedtermfulltime':
    case 'fixedtermparttime':
    case 'freelance':
    case 'contracttohire':
      return 'CONTRACT';
    case 'temporary':
    case 'temp':
    case 'seasonal':
    case 'seasonalfulltime':
    case 'seasonalparttime':
      return 'TEMPORARY';
    case 'intern':
    case 'internship':
      return 'INTERNSHIP';
    case 'apprentice':
    case 'apprenticeship':
    case 'flexible':
    case 'programme':
    case 'volunteer':
    case 'zerohours':
      return 'OTHER';
    default:
      return 'UNKNOWN';
  }
}

export function normalizeWorkplaceType(
  value: string | null | undefined,
  flags: { readonly remote?: boolean; readonly hybrid?: boolean; readonly onsite?: boolean } = {},
): WorkplaceType {
  const normalized = value?.toLowerCase().replace(/[\s_-]+/gu, '');

  if (['remote', 'fully', 'fullyremote', 'workfromhome', 'wfh'].includes(normalized ?? '')) {
    return 'REMOTE';
  }

  if (normalized === 'hybrid') {
    return 'HYBRID';
  }

  if (normalized === 'onsite' || normalized === 'officebased') {
    return 'ONSITE';
  }

  const flaggedTypes: WorkplaceType[] = [];

  if (flags.remote === true) {
    flaggedTypes.push('REMOTE');
  }

  if (flags.hybrid === true) {
    flaggedTypes.push('HYBRID');
  }

  if (flags.onsite === true) {
    flaggedTypes.push('ONSITE');
  }

  if (flaggedTypes.length === 1) {
    const [flaggedType] = flaggedTypes;

    if (flaggedType !== undefined) {
      return flaggedType;
    }
  }

  return 'UNSPECIFIED';
}

export function createLocation(
  name: string | null | undefined,
  workplaceType: WorkplaceType,
  details: {
    readonly city?: string | null;
    readonly region?: string | null;
    readonly countryCode?: string | null;
  } = {},
): JobLocation | undefined {
  const locationName = optionalString(name);
  const city = optionalString(details.city);
  const region = optionalString(details.region);
  const countryCode = optionalString(details.countryCode);

  if (
    locationName === undefined &&
    city === undefined &&
    region === undefined &&
    countryCode === undefined
  ) {
    return undefined;
  }

  const location: {
    name?: string;
    city?: string;
    region?: string;
    countryCode?: string;
    workplaceType: WorkplaceType;
  } = { workplaceType };

  if (locationName !== undefined) {
    location.name = locationName;
  }

  if (city !== undefined) {
    location.city = city;
  }

  if (region !== undefined) {
    location.region = region;
  }

  if (countryCode !== undefined && countryCode.length === 2) {
    location.countryCode = countryCode.toUpperCase();
  }

  return location;
}

export function normalizeCompensation(input: {
  readonly minAmount?: number | null | undefined;
  readonly maxAmount?: number | null | undefined;
  readonly currency?: string | null | undefined;
  readonly interval?: string | null | undefined;
}): Compensation | undefined {
  const currency = optionalString(input.currency)?.toUpperCase();
  const minAmount = finiteNonNegative(input.minAmount);
  const maxAmount = finiteNonNegative(input.maxAmount);

  if (currency === undefined || (minAmount === undefined && maxAmount === undefined)) {
    return undefined;
  }

  const interval = normalizeCompensationInterval(input.interval);
  const candidate: {
    currency: string;
    minAmount?: number;
    maxAmount?: number;
    interval: CompensationInterval;
  } = { currency, interval };

  if (minAmount !== undefined) {
    candidate.minAmount = minAmount;
  }

  if (maxAmount !== undefined) {
    candidate.maxAmount = maxAmount;
  }

  const parsed = CompensationSchema.safeParse(candidate);

  return parsed.success ? parsed.data : undefined;
}

export function normalizeCompensationInterval(
  value: string | null | undefined,
): CompensationInterval {
  const normalized = value
    ?.toLowerCase()
    .replaceAll(' ', '')
    .replaceAll('-', '')
    .replaceAll('_', '');

  if (normalized === undefined) {
    return 'UNKNOWN';
  }

  if (normalized.includes('hour')) {
    return 'HOUR';
  }

  if (normalized.includes('day')) {
    return 'DAY';
  }

  if (normalized.includes('twoweek') || normalized.includes('biweek')) {
    return 'UNKNOWN';
  }

  if (normalized.includes('week')) {
    return 'WEEK';
  }

  if (normalized.includes('month')) {
    return 'MONTH';
  }

  if (normalized.includes('year') || normalized.includes('annual')) {
    return 'YEAR';
  }

  return 'UNKNOWN';
}

export function dedupeLocations(locations: readonly JobLocation[]): JobLocation[] {
  const seen = new Set<string>();
  const result: JobLocation[] = [];

  for (const location of locations) {
    const key = [
      location.name,
      location.city,
      location.region,
      location.countryCode,
      location.workplaceType,
    ]
      .map((value) => value?.trim().toLocaleLowerCase('en-US') ?? '')
      .join('|');

    if (!seen.has(key)) {
      seen.add(key);
      result.push(location);
    }
  }

  return result;
}

export function createAdapterPage(
  provider: ATSProvider,
  board: BoardConfig,
  currentCursor: string | undefined,
  page: AdapterPage,
): AdapterPage {
  let parsed: AdapterPage;

  try {
    parsed = AdapterPageSchema.parse(page);
  } catch (cause) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Adapter returned a page outside the canonical adapter contract',
      { cause },
    );
  }

  const externalIds = new Set<string>();

  for (const job of parsed.jobs) {
    if (job.source.provider !== provider || job.source.boardId !== board.boardId) {
      throw new AdapterError(
        provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Adapter returned a job belonging to a different provider or board',
      );
    }

    if (externalIds.has(job.source.externalId)) {
      throw new AdapterError(
        provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        `Adapter returned duplicate external ID ${job.source.externalId} within one page`,
      );
    }

    externalIds.add(job.source.externalId);
  }

  if (parsed.nextCursor !== undefined && parsed.nextCursor === currentCursor) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Adapter pagination cursor did not advance',
    );
  }

  return parsed;
}

export function createJobDraft(
  provider: ATSProvider,
  boardId: string,
  input: {
    readonly externalId: string;
    readonly canonicalUrl: string;
    readonly applicationUrl: string;
    readonly title: string;
    readonly description?: string | undefined;
    readonly department?: string | undefined;
    readonly team?: string | undefined;
    readonly employmentType?: EmploymentType | undefined;
    readonly locations?: readonly JobLocation[] | undefined;
    readonly compensation?: Compensation | undefined;
    readonly publishedAt?: string | undefined;
    readonly updatedAt?: string | undefined;
  },
): JobDraft {
  const candidate: Record<string, unknown> = {
    source: {
      provider,
      boardId,
      externalId: input.externalId.trim(),
      canonicalUrl: input.canonicalUrl,
    },
    title: input.title.trim(),
    employmentType: input.employmentType ?? 'UNKNOWN',
    locations: dedupeLocations(input.locations ?? []),
    applicationUrl: input.applicationUrl,
  };

  if (input.description !== undefined) {
    candidate.description = input.description;
  }

  if (input.department !== undefined) {
    candidate.department = input.department;
  }

  if (input.team !== undefined) {
    candidate.team = input.team;
  }

  if (input.compensation !== undefined) {
    candidate.compensation = input.compensation;
  }

  if (input.publishedAt !== undefined) {
    candidate.publishedAt = input.publishedAt;
  }

  if (input.updatedAt !== undefined) {
    candidate.updatedAt = input.updatedAt;
  }

  const parsed = JobDraftSchema.safeParse(candidate);

  if (!parsed.success) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Provider job could not be normalized to the canonical job contract',
      { cause: parsed.error },
    );
  }

  return parsed.data;
}

export async function requestJsonWithMetadata<T>(
  provider: ATSProvider,
  operation: AdapterOperation,
  client: HttpClient,
  request: HttpRequestOptions,
  schema: RuntimeSchema<T>,
  context: AdapterExecutionContext,
): Promise<HttpResponse<T>> {
  try {
    return await client.requestJson(
      {
        ...request,
        signal: context.signal,
      },
      schema,
    );
  } catch (cause) {
    if (cause instanceof AdapterError) {
      throw cause;
    }

    if (cause instanceof HttpRequestError) {
      throw toAdapterError(provider, operation, cause);
    }

    throw new AdapterError(
      provider,
      operation,
      'UPSTREAM_UNAVAILABLE',
      'Provider request failed unexpectedly',
      { cause },
    );
  }
}

export async function requestJson<T>(
  provider: ATSProvider,
  operation: AdapterOperation,
  client: HttpClient,
  request: HttpRequestOptions,
  schema: RuntimeSchema<T>,
  context: AdapterExecutionContext,
): Promise<T> {
  return (await requestJsonWithMetadata(provider, operation, client, request, schema, context))
    .data;
}

export function toAdapterError(
  provider: ATSProvider,
  operation: AdapterOperation,
  error: HttpRequestError,
): AdapterError {
  let code: ConstructorParameters<typeof AdapterError>[2];

  switch (error.code) {
    case 'ABORTED':
      code = 'ABORTED';
      break;
    case 'TIMEOUT':
      code = 'UPSTREAM_TIMEOUT';
      break;
    case 'HTTP_STATUS':
      if (error.statusCode === 401 || error.statusCode === 403) {
        code = 'AUTH_REQUIRED';
      } else if (error.statusCode === 404) {
        code = 'BOARD_NOT_FOUND';
      } else if (error.statusCode === 408) {
        code = 'UPSTREAM_TIMEOUT';
      } else if (error.statusCode === 425) {
        code = 'UPSTREAM_UNAVAILABLE';
      } else if (error.statusCode === 429) {
        code = 'RATE_LIMITED';
      } else if (error.statusCode !== undefined && error.statusCode >= 500) {
        code = 'UPSTREAM_UNAVAILABLE';
      } else {
        code = 'INVALID_RESPONSE';
      }

      break;
    case 'NETWORK_ERROR':
      code = 'UPSTREAM_UNAVAILABLE';
      break;
    default:
      code = 'INVALID_RESPONSE';
      break;
  }

  const options: {
    cause: unknown;
    statusCode?: number;
    retryAfterMs?: number;
  } = { cause: error };

  if (error.statusCode !== undefined) {
    options.statusCode = error.statusCode;
  }

  if (error.retryAfterMs !== undefined) {
    options.retryAfterMs = error.retryAfterMs;
  }

  return new AdapterError(provider, operation, code, error.message, options);
}

export async function verifyUsingFirstPage(
  provider: ATSProvider,
  board: BoardInput,
  fetchFirstPage: () => Promise<readonly JobDraft[]>,
) {
  return verifyUsingCount(provider, board, async () => (await fetchFirstPage()).length);
}

export async function verifyUsingCount(
  provider: ATSProvider,
  board: BoardInput,
  fetchCount: () => Promise<number>,
) {
  try {
    const jobCount = await fetchCount();

    return createVerification(provider, board.boardId, 'verified', jobCount);
  } catch (error) {
    if (error instanceof AdapterError && error.code === 'BOARD_NOT_FOUND') {
      return createVerification(provider, board.boardId, 'not-found');
    }

    if (error instanceof AdapterError && error.code === 'AUTH_REQUIRED') {
      return createVerification(provider, board.boardId, 'authentication-required');
    }

    if (error instanceof AdapterError && error.code === 'UNSUPPORTED_OPERATION') {
      return createVerification(provider, board.boardId, 'unsupported');
    }

    throw error;
  }
}

export function createTenantUrl(
  provider: ATSProvider,
  boardId: string,
  domain: string,
  path: string,
): URL {
  if (boardId.includes('.')) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Board identifier must be a single provider tenant label',
    );
  }

  try {
    const hostname = `${boardId}.${domain}`;
    const url = new URL(`https://${hostname}${path}`);

    if (url.hostname !== hostname || url.username.length > 0 || url.password.length > 0) {
      throw new Error('Provider tenant URL escaped its expected hostname');
    }

    return url;
  } catch (cause) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Board identifier cannot be used as a provider tenant hostname',
      { cause },
    );
  }
}

export function getHttpClient(dependencies: AdapterDependencies = {}): HttpClient {
  return dependencies.httpClient ?? new HttpClient();
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError('Concurrency must be a positive safe integer');
  }

  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;

      if (index >= items.length) {
        return;
      }

      nextIndex += 1;
      const item = items[index];

      if (item === undefined) {
        throw new Error('Concurrent mapper encountered an empty input slot');
      }

      results[index] = await mapper(item, index);
    }
  };

  const workerCount = Math.min(concurrency, items.length);

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return results;
}

export function createVerification(
  provider: ATSProvider,
  boardId: string,
  status: 'verified' | 'not-found' | 'authentication-required' | 'unsupported' | 'unavailable',
  jobCount?: number,
) {
  const result: {
    provider: ATSProvider;
    boardId: string;
    status: 'verified' | 'not-found' | 'authentication-required' | 'unsupported' | 'unavailable';
    checkedAt: string;
    jobCount?: number;
  } = {
    provider,
    boardId,
    status,
    checkedAt: new Date().toISOString(),
  };

  if (jobCount !== undefined) {
    result.jobCount = jobCount;
  }

  return result;
}

function finiteNonNegative(value: number | null | undefined): number | undefined {
  if (value === undefined || value === null || !Number.isFinite(value) || value < 0) {
    return undefined;
  }

  return value;
}
