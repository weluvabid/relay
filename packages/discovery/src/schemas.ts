import * as z from 'zod';

import { BoardVerificationStatusSchema } from '@relay/adapter-sdk';
import {
  ATSProviderSchema,
  HttpUrlSchema,
  ISODateTimeSchema,
  NonBlankStringSchema,
} from '@relay/domain';

export const DiscoverySourceSchema = z.enum(['manual', 'seed', 'crawl', 'import']);

export const BoardStatusSchema = z.enum(['candidate', 'verified', 'inactive', 'quarantined']);

const CanonicalBoardIdSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      !Array.from(value).some((character) => {
        const codePoint = character.charCodeAt(0);

        return codePoint <= 0x1f || codePoint === 0x7f;
      }),
    { error: 'Board ID contains control characters' },
  );

export const ProviderBoardIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u, {
  error: 'Provider board ID contains unsupported characters',
});

function boundedJsonRecord(maxBytes: number, label: string) {
  return z.record(z.string(), z.json()).superRefine((value, context) => {
    const size = new TextEncoder().encode(JSON.stringify(value)).byteLength;

    if (size > maxBytes) {
      context.addIssue({
        code: 'custom',
        message: `${label} must not exceed ${maxBytes / 1_024} KiB`,
      });
    }
  });
}

export const DiscoveryProvenanceSchema = boundedJsonRecord(32_768, 'Discovery provenance');
const StoredSourceProvenanceSchema = boundedJsonRecord(65_536, 'Stored source provenance');

const discoveryMetadataShape = {
  companyName: NonBlankStringSchema.optional(),
  companyWebsite: HttpUrlSchema.optional(),
  provenance: DiscoveryProvenanceSchema.optional(),
};

export const DiscoveryMetadataSchema = z.strictObject(discoveryMetadataShape).readonly();

export const DiscoveryCandidateSchema = z
  .strictObject({
    provider: ATSProviderSchema,
    boardId: CanonicalBoardIdSchema,
    providerBoardId: ProviderBoardIdSchema.optional(),
    sourceUrl: HttpUrlSchema,
    careerSiteUrl: HttpUrlSchema.optional(),
    ...discoveryMetadataShape,
    source: DiscoverySourceSchema,
    discoveredAt: ISODateTimeSchema,
  })
  .readonly();

export const BoardRecordSchema = z
  .strictObject({
    provider: ATSProviderSchema,
    boardId: CanonicalBoardIdSchema,
    providerBoardId: ProviderBoardIdSchema,
    careerSiteUrl: HttpUrlSchema.optional(),
    companyName: NonBlankStringSchema.optional(),
    companyWebsite: HttpUrlSchema.optional(),
    source: DiscoverySourceSchema,
    sourceUrls: z.array(HttpUrlSchema).readonly(),
    status: BoardStatusSchema,
    createdAt: ISODateTimeSchema,
    updatedAt: ISODateTimeSchema,
    lastCheckedAt: ISODateTimeSchema.optional(),
    lastVerifiedAt: ISODateTimeSchema.optional(),
    lastSuccessfulSyncAt: ISODateTimeSchema.optional(),
    lastVerificationStatus: BoardVerificationStatusSchema.optional(),
    lastFailureMessage: NonBlankStringSchema.optional(),
    verificationFailures: z.number().int().nonnegative(),
    consecutiveNotFound: z.number().int().nonnegative(),
    jobCount: z.number().int().nonnegative().optional(),
  })
  .readonly();

export const BoardVerificationAttemptSchema = z
  .strictObject({
    id: NonBlankStringSchema,
    provider: ATSProviderSchema,
    boardId: CanonicalBoardIdSchema,
    status: BoardVerificationStatusSchema,
    checkedAt: ISODateTimeSchema,
    jobCount: z.number().int().nonnegative().optional(),
    failureMessage: NonBlankStringSchema.optional(),
  })
  .readonly();

export const CompanyEnrichmentSchema = z
  .strictObject({
    provider: ATSProviderSchema,
    boardId: CanonicalBoardIdSchema,
    canonicalDomain: z
      .string()
      .trim()
      .min(1)
      .max(253)
      .transform((value, context) => {
        const domain = value
          .toLowerCase()
          .replace(/^https?:\/\//u, '')
          .replace(/^www\./u, '')
          .replace(/\.$/u, '');
        const labels = domain.split('.');
        const topLevelLabel = labels.at(-1) ?? '';

        if (
          domain.includes('/') ||
          domain.includes('?') ||
          domain.includes('#') ||
          domain.includes('@') ||
          domain.includes(':') ||
          domain.includes('..') ||
          !domain.includes('.') ||
          domain.length > 253 ||
          topLevelLabel.length < 2 ||
          !/[a-z]/u.test(topLevelLabel) ||
          !labels.every(
            (label) =>
              label.length >= 1 &&
              label.length <= 63 &&
              /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
          )
        ) {
          context.addIssue({
            code: 'custom',
            message:
              'canonicalDomain must be a valid hostname without a URL path, port, or credentials',
          });

          return z.NEVER;
        }

        return domain;
      }),
    displayName: NonBlankStringSchema,
    evidenceUrl: HttpUrlSchema,
    evidenceType: z.enum(['official_site', 'official_careers_page']),
  })
  .superRefine((value, context) => {
    const evidenceUrl = new URL(value.evidenceUrl);
    const evidenceHost = evidenceUrl.hostname
      .toLowerCase()
      .replace(/^www\./u, '')
      .replace(/\.$/u, '');

    if (evidenceUrl.protocol !== 'https:' || evidenceUrl.username || evidenceUrl.password) {
      context.addIssue({
        code: 'custom',
        path: ['evidenceUrl'],
        message: 'Evidence URL must use HTTPS and must not contain credentials',
      });
    }

    if (
      evidenceHost !== value.canonicalDomain &&
      !evidenceHost.endsWith(`.${value.canonicalDomain}`)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['evidenceUrl'],
        message:
          'Evidence URL must be hosted on the canonical company domain or one of its subdomains',
      });
    }
  })
  .readonly();

export const SOURCE_REGISTRY_SCHEMA_VERSION = 1 as const;

export const SourceCatalogStatusSchema = z.enum([
  'candidate',
  'needs_review',
  'verified',
  'rejected',
]);

export const SourceCatalogRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(SOURCE_REGISTRY_SCHEMA_VERSION),
    sourceKey: NonBlankStringSchema,
    provider: ATSProviderSchema,
    boardId: CanonicalBoardIdSchema,
    providerBoardId: ProviderBoardIdSchema,
    careerSiteUrl: HttpUrlSchema.optional(),
    status: SourceCatalogStatusSchema,
    source: DiscoverySourceSchema,
    sourceUrls: z.array(HttpUrlSchema).readonly(),
    discoveredAt: ISODateTimeSchema,
    lastVerifiedAt: ISODateTimeSchema.optional(),
    company: z
      .strictObject({
        id: NonBlankStringSchema,
        canonicalDomain: NonBlankStringSchema,
        displayName: NonBlankStringSchema,
        aliases: z.array(NonBlankStringSchema).readonly(),
      })
      .optional(),
    provenance: StoredSourceProvenanceSchema.readonly(),
  })
  .readonly();

/**
 * Normalize provider-native identifiers into Relay's stable source identity.
 * Workday site IDs are tenant-scoped; every other supported provider currently
 * exposes a globally scoped board slug or tenant host in its parsed boardId.
 */
export function normalizeDiscoveryCandidate(candidate: unknown): DiscoveryCandidate {
  const parsed = DiscoveryCandidateSchema.parse(candidate);

  if (new URL(parsed.sourceUrl).protocol !== 'https:') {
    throw new Error('Discovery sourceUrl must use HTTPS');
  }

  if (parsed.careerSiteUrl !== undefined && new URL(parsed.careerSiteUrl).protocol !== 'https:') {
    throw new Error('Career site URL must use HTTPS');
  }

  if (parsed.provider !== 'workday') {
    const providerBoardId = parsed.providerBoardId ?? parsed.boardId;

    if (providerBoardId !== parsed.boardId) {
      throw new Error(`${parsed.provider} providerBoardId must match boardId`);
    }

    return DiscoveryCandidateSchema.parse({ ...parsed, providerBoardId });
  }

  if (parsed.careerSiteUrl === undefined) {
    throw new Error('Workday discovery candidates require careerSiteUrl for tenant identity');
  }

  const url = new URL(parsed.careerSiteUrl);
  const hostMatch = /^(?<tenant>[a-z0-9-]+)\.wd[0-9]+\.myworkdayjobs\.com$/u.exec(
    url.hostname.toLowerCase(),
  );
  let site: string | undefined;

  try {
    const encodedSite = url.pathname.split('/').filter(Boolean).at(-1);

    site = encodedSite === undefined ? undefined : decodeURIComponent(encodedSite);
  } catch {
    throw new Error('Workday careerSiteUrl contains invalid site URL encoding');
  }

  const tenant = hostMatch?.groups?.tenant;

  if (tenant === undefined || site === undefined || url.search.length > 0 || url.hash.length > 0) {
    throw new Error('Workday careerSiteUrl must identify a Workday tenant and site');
  }

  const providerBoardId = parsed.providerBoardId ?? site;

  if (providerBoardId !== site) {
    throw new Error('Workday providerBoardId must match the site identifier in careerSiteUrl');
  }

  const canonicalBoardId = `workday~${tenant}~${site}`;

  if (parsed.boardId !== site && parsed.boardId !== canonicalBoardId) {
    throw new Error(
      'Workday boardId must be the site identifier or its canonical tenant-scoped ID',
    );
  }

  return DiscoveryCandidateSchema.parse({
    ...parsed,
    boardId: canonicalBoardId,
    providerBoardId,
  });
}

export type DiscoverySource = z.infer<typeof DiscoverySourceSchema>;
export type DiscoveryMetadataInput = z.infer<typeof DiscoveryMetadataSchema>;
export type BoardStatus = z.infer<typeof BoardStatusSchema>;
export type DiscoveryCandidate = z.infer<typeof DiscoveryCandidateSchema>;
export type BoardRecord = z.infer<typeof BoardRecordSchema>;
export type BoardVerificationAttempt = z.infer<typeof BoardVerificationAttemptSchema>;
export type SourceCatalogStatus = z.infer<typeof SourceCatalogStatusSchema>;
export type SourceCatalogRecord = z.infer<typeof SourceCatalogRecordSchema>;
export type CompanyEnrichment = z.infer<typeof CompanyEnrichmentSchema>;
