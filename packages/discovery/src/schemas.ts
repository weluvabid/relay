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

export const DiscoveryCandidateSchema = z
  .strictObject({
    provider: ATSProviderSchema,
    boardId: NonBlankStringSchema,
    sourceUrl: HttpUrlSchema,
    careerSiteUrl: HttpUrlSchema.optional(),
    companyName: NonBlankStringSchema.optional(),
    companyWebsite: HttpUrlSchema.optional(),
    source: DiscoverySourceSchema,
    discoveredAt: ISODateTimeSchema,
  })
  .readonly();

export const BoardRecordSchema = z
  .strictObject({
    provider: ATSProviderSchema,
    boardId: NonBlankStringSchema,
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

export type DiscoverySource = z.infer<typeof DiscoverySourceSchema>;
export type BoardStatus = z.infer<typeof BoardStatusSchema>;
export type DiscoveryCandidate = z.infer<typeof DiscoveryCandidateSchema>;
export type BoardRecord = z.infer<typeof BoardRecordSchema>;
