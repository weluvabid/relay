import * as z from 'zod';

import { CompensationSchema, CountryCodeSchema } from '@relay/domain';
import type {
  Compensation,
  CompensationInterval,
  EmploymentType,
  JobLocation,
  WorkplaceType,
} from '@relay/domain';

const ISODateTimeWithOffsetSchema = z.iso.datetime({ offset: true });
const ISODateSchema = z.iso.date();

export const OptionalStringSchema = z.string().nullish();
export const OptionalNumberSchema = z.number().finite().nullish();

export function optionalString(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null || value.trim().length === 0) {
    return undefined;
  }

  return value.trim();
}

export function normalizeCountryCode(value: string | null | undefined): string | undefined {
  const countryCode = optionalString(value)?.toUpperCase();

  if (countryCode === undefined) {
    return undefined;
  }

  const parsed = CountryCodeSchema.safeParse(countryCode);

  return parsed.success ? parsed.data : undefined;
}

export function dateToIso(value: string | number | null | undefined): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }

  let timestamp: number;

  if (typeof value === 'number') {
    timestamp = value;
  } else if (ISODateTimeWithOffsetSchema.safeParse(value).success) {
    timestamp = Date.parse(value);
  } else if (ISODateSchema.safeParse(value).success) {
    // Date-only provider values represent a calendar date, not local machine time.
    timestamp = Date.parse(`${value}T00:00:00.000Z`);
  } else {
    return undefined;
  }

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
  const countryCode = normalizeCountryCode(details.countryCode);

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

  if (countryCode !== undefined) {
    location.countryCode = countryCode;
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

  if (
    normalized.includes('twoweek') ||
    normalized.includes('2week') ||
    normalized.includes('biweek') ||
    normalized.includes('fortnight')
  ) {
    return 'BIWEEK';
  }

  if (
    normalized.includes('semimonth') ||
    normalized.includes('twiceamonth') ||
    normalized.includes('twicepermonth')
  ) {
    return 'SEMIMONTH';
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
  const result: JobLocation[] = [];
  const byName = new Map<string, Set<number>>();
  const byGeography = new Map<string, Set<number>>();

  for (const rawLocation of locations) {
    const location = normalizeLocationForDedup(rawLocation);
    const nameKey = locationNameIndexKey(location);
    const geographyKey = locationGeographyIndexKey(location);
    const nameCandidates = nameKey === undefined ? undefined : byName.get(nameKey);
    const geographyCandidates =
      geographyKey === undefined ? undefined : byGeography.get(geographyKey);
    const candidateCount = (nameCandidates?.size ?? 0) + (geographyCandidates?.size ?? 0);
    const candidates = new Set<number>();
    let matchIndex: number | undefined;
    let matchCount = 0;

    // Large candidate buckets are ambiguous; skip merging rather than scan an
    // unbounded set or risk collapsing distinct offices.
    if (candidateCount <= 64) {
      for (const index of nameCandidates ?? []) {
        candidates.add(index);
      }

      for (const index of geographyCandidates ?? []) {
        candidates.add(index);
      }

      for (const index of candidates) {
        const candidate = result[index];

        if (candidate !== undefined && locationsAreCompatible(candidate, location)) {
          matchIndex = index;
          matchCount += 1;

          if (matchCount > 1) {
            break;
          }
        }
      }
    }

    if (matchCount === 1 && matchIndex !== undefined) {
      const existing = result[matchIndex];

      if (existing !== undefined) {
        const merged = mergeLocationMetadata(existing, location);

        result[matchIndex] = merged;
        indexLocation(byName, byGeography, merged, matchIndex);
        continue;
      }
    }

    const index = result.push(location) - 1;

    indexLocation(byName, byGeography, location, index);
  }

  return result;
}

function normalizeLocationForDedup(location: JobLocation): JobLocation {
  const name = normalizeLocationDisplayValue(location.name);
  const city = normalizeLocationDisplayValue(location.city);
  const region = normalizeLocationDisplayValue(location.region);
  const countryCode = normalizeCountryCode(location.countryCode);

  return {
    workplaceType: location.workplaceType,
    ...(name === undefined ? {} : { name }),
    ...(city === undefined ? {} : { city }),
    ...(region === undefined ? {} : { region }),
    ...(countryCode === undefined ? {} : { countryCode }),
  };
}

function normalizeLocationDisplayValue(value: string | undefined): string | undefined {
  const normalized = value?.normalize('NFKC').trim().replace(/\s+/gu, ' ');

  return normalized === undefined || normalized.length === 0 ? undefined : normalized;
}

function locationNameIndexKey(location: JobLocation): string | undefined {
  const name = normalizeLocationIdentityPart(location.name);

  return name.length === 0 ? undefined : JSON.stringify([name, location.workplaceType]);
}

function locationGeographyIndexKey(location: JobLocation): string | undefined {
  const city = normalizeLocationIdentityPart(location.city);
  const countryCode = normalizeLocationIdentityPart(location.countryCode);

  return city.length === 0 || countryCode.length === 0
    ? undefined
    : JSON.stringify([city, countryCode, location.workplaceType]);
}

function indexLocation(
  byName: Map<string, Set<number>>,
  byGeography: Map<string, Set<number>>,
  location: JobLocation,
  index: number,
): void {
  const nameKey = locationNameIndexKey(location);
  const geographyKey = locationGeographyIndexKey(location);

  if (nameKey !== undefined) {
    const indexes = byName.get(nameKey) ?? new Set<number>();

    indexes.add(index);
    byName.set(nameKey, indexes);
  }

  if (geographyKey !== undefined) {
    const indexes = byGeography.get(geographyKey) ?? new Set<number>();

    indexes.add(index);
    byGeography.set(geographyKey, indexes);
  }
}

function locationsAreCompatible(left: JobLocation, right: JobLocation): boolean {
  if (left.workplaceType !== right.workplaceType) {
    return false;
  }

  const leftName = normalizeLocationIdentityPart(left.name);
  const rightName = normalizeLocationIdentityPart(right.name);

  if (leftName.length > 0 && rightName.length > 0 && leftName !== rightName) {
    return false;
  }

  for (const field of ['city', 'region', 'countryCode'] as const) {
    const leftValue = normalizeLocationIdentityPart(left[field]);
    const rightValue = normalizeLocationIdentityPart(right[field]);

    if (leftValue.length > 0 && rightValue.length > 0 && leftValue !== rightValue) {
      return false;
    }
  }

  const geographicFields = ['city', 'region', 'countryCode'] as const;
  const leftHasGeography = geographicFields.some(
    (field) => normalizeLocationIdentityPart(left[field]).length > 0,
  );
  const rightHasGeography = geographicFields.some(
    (field) => normalizeLocationIdentityPart(right[field]).length > 0,
  );
  // Merge same-named locations when both records have geographic metadata or
  // neither does. Missing fields can complement one another; a generic
  // name-only record must not absorb a geographically qualified location.
  const sameName =
    leftName.length > 0 && leftName === rightName && leftHasGeography === rightHasGeography;
  const leftCity = normalizeLocationIdentityPart(left.city);
  const rightCity = normalizeLocationIdentityPart(right.city);
  const leftCountry = normalizeLocationIdentityPart(left.countryCode);
  const rightCountry = normalizeLocationIdentityPart(right.countryCode);
  const sameGeography =
    leftCity.length > 0 &&
    leftCity === rightCity &&
    leftCountry.length > 0 &&
    leftCountry === rightCountry;

  return sameName || sameGeography;
}

function mergeLocationMetadata(existing: JobLocation, incoming: JobLocation): JobLocation {
  return {
    ...existing,
    ...(existing.name === undefined && incoming.name !== undefined ? { name: incoming.name } : {}),
    ...(existing.city === undefined && incoming.city !== undefined ? { city: incoming.city } : {}),
    ...(existing.region === undefined && incoming.region !== undefined
      ? { region: incoming.region }
      : {}),
    ...(existing.countryCode === undefined && incoming.countryCode !== undefined
      ? { countryCode: incoming.countryCode }
      : {}),
  };
}

function normalizeLocationIdentityPart(value: string | undefined): string {
  return value === undefined
    ? ''
    : value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US');
}

function finiteNonNegative(value: number | null | undefined): number | undefined {
  if (value === undefined || value === null || !Number.isFinite(value) || value < 0) {
    return undefined;
  }

  return value;
}
