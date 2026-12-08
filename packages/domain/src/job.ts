import * as z from 'zod';

import { getCountryCode } from 'countries-list';
import { findOneByCode } from 'country-codes-list';

import { ATSProviderSchema } from './provider.ts';

export const NonBlankStringSchema = z.string().refine((value) => value.trim().length > 0, {
  error: 'Must contain at least one non-whitespace character',
});

const boundedNonBlankString = (maximumLength: number) =>
  z
    .string()
    .max(maximumLength)
    .refine((value) => value.trim().length > 0, {
      error: 'Must contain at least one non-whitespace character',
    });

export const HttpUrlSchema = z.httpUrl().refine(
  (value) => {
    if (!URL.canParse(value)) {
      return false;
    }

    const url = new URL(value);

    return url.username.length === 0 && url.password.length === 0;
  },
  { error: 'URL must not contain embedded credentials' },
);
const BoundedHttpUrlSchema = HttpUrlSchema.pipe(z.string().max(4_096));

export const ISODateTimeSchema = z.iso.datetime({ offset: true });
export function normalizeCountryCode(value: string): string | undefined {
  const normalized = value.trim();

  if (normalized.length === 0) return undefined;

  const upper = normalized.toUpperCase();
  const byCode = findOneByCode(upper);

  if (byCode !== undefined) {
    // Two-letter inputs must be official Alpha-2 codes. The dataset also
    // resolves legacy aliases (UK, EL), which are not canonical ISO codes.
    if (upper.length === 2 && byCode.countryCode !== upper) return undefined;

    return byCode.countryCode;
  }

  // Provider payloads may contain English/native country names. Resolve the
  // resulting code through the ISO dataset before returning the canonical ID.
  const byName = getCountryCode(normalized);

  if (typeof byName !== 'string') return undefined;

  return findOneByCode(byName)?.countryCode;
}

export const CountryCodeSchema = z.string().transform((value, ctx) => {
  const normalized = value.trim().toUpperCase();
  const country = findOneByCode(normalized);

  // Domain/API/CLI contracts are intentionally strict: only canonical
  // ISO 3166-1 Alpha-2 identifiers are accepted here. Provider adapters use
  // normalizeCountryCode() for broader source-data resolution.
  if (normalized.length !== 2 || country?.countryCode !== normalized) {
    ctx.addIssue({
      code: 'custom',
      message: 'Must be a valid ISO 3166-1 Alpha-2 country code',
    });

    return z.NEVER;
  }

  return normalized;
});

export const EmploymentTypeSchema = z.enum([
  'FULL_TIME',
  'PART_TIME',
  'CONTRACT',
  'TEMPORARY',
  'INTERNSHIP',
  'OTHER',
  'UNKNOWN',
]);

export const WorkplaceTypeSchema = z.enum(['REMOTE', 'HYBRID', 'ONSITE', 'UNSPECIFIED']);

export const CompensationIntervalSchema = z.enum([
  'HOUR',
  'DAY',
  'WEEK',
  'BIWEEK',
  'SEMIMONTH',
  'MONTH',
  'YEAR',
  'UNKNOWN',
]);

export const ExternalReferenceSchema = z
  .strictObject({
    provider: ATSProviderSchema,
    boardId: boundedNonBlankString(512),
    externalId: boundedNonBlankString(512),
    canonicalUrl: BoundedHttpUrlSchema,
  })
  .readonly();

export const JobLocationSchema = z
  .strictObject({
    name: boundedNonBlankString(512).optional(),
    city: boundedNonBlankString(512).optional(),
    region: boundedNonBlankString(512).optional(),
    countryCode: CountryCodeSchema.optional(),
    workplaceType: WorkplaceTypeSchema,
  })
  .readonly();

const CompensationObjectSchema = z.strictObject({
  currency: z.currencyCode(),
  minAmount: z.number().finite().nonnegative().optional(),
  maxAmount: z.number().finite().nonnegative().optional(),
  interval: CompensationIntervalSchema,
});

export const CompensationSchema = CompensationObjectSchema.refine(
  ({ minAmount, maxAmount }) =>
    minAmount === undefined || maxAmount === undefined || minAmount <= maxAmount,
  {
    error: 'Minimum compensation must not exceed maximum compensation',
    path: ['maxAmount'],
  },
).readonly();

const JobFieldsSchema = {
  source: ExternalReferenceSchema,
  title: boundedNonBlankString(512),
  description: z.string().max(100_000).optional(),
  department: boundedNonBlankString(512).optional(),
  team: boundedNonBlankString(512).optional(),
  employmentType: EmploymentTypeSchema,
  locations: z.array(JobLocationSchema).max(100).readonly(),
  compensation: CompensationSchema.optional(),
  publishedAt: ISODateTimeSchema.optional(),
  updatedAt: ISODateTimeSchema.optional(),
  applicationUrl: BoundedHttpUrlSchema,
};

export const JobSchema = z
  .strictObject({
    id: boundedNonBlankString(128),
    ...JobFieldsSchema,
  })
  .readonly();

export const JobDraftSchema = z.strictObject(JobFieldsSchema).readonly();

export type EmploymentType = z.infer<typeof EmploymentTypeSchema>;
export type WorkplaceType = z.infer<typeof WorkplaceTypeSchema>;
export type CompensationInterval = z.infer<typeof CompensationIntervalSchema>;
export type ExternalReference = z.infer<typeof ExternalReferenceSchema>;
export type JobLocation = z.infer<typeof JobLocationSchema>;
export type Compensation = z.infer<typeof CompensationSchema>;
export type Job = z.infer<typeof JobSchema>;
export type JobDraft = z.infer<typeof JobDraftSchema>;
