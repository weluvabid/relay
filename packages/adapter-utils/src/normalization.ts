import * as z from 'zod';

import { CompensationSchema } from '@relay/domain';
import type {
  Compensation,
  CompensationInterval,
  EmploymentType,
  JobLocation,
  WorkplaceType,
} from '@relay/domain';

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

function finiteNonNegative(value: number | null | undefined): number | undefined {
  if (value === undefined || value === null || !Number.isFinite(value) || value < 0) {
    return undefined;
  }

  return value;
}
