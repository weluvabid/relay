import * as z from 'zod';

import {
  BoardRecordSchema,
  BoardVerificationAttemptSchema,
  BoardStatusSchema,
  DiscoveryCandidateSchema,
  DiscoveryProvenanceSchema,
  SourceCatalogRecordSchema,
} from '@relay/discovery';
import {
  ATSProviderSchema,
  CountryCodeSchema,
  EmploymentTypeSchema,
  HttpUrlSchema,
  ISODateTimeSchema,
  JobDraftSchema,
  NonBlankStringSchema,
  normalizeSearchQuery,
  SearchLimitSchema,
  WorkplaceTypeSchema,
} from '@relay/domain';
import { SyncRunSchema, SyncRunStatusSchema, SyncFailureSchema } from '@relay/ingestion';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_OFFSET, MAX_PAGE_SIZE } from './shared/pagination.ts';
import {
  RelayEventTypeSchema,
  WebhookDeliveryAttemptStatusSchema,
  WebhookDeliveryStatusSchema,
  WebhookSubscriptionDisabledReasonSchema,
} from '@relay/events';

export const PaginationQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).max(MAX_PAGE_OFFSET).default(0),
});

export const PaginationMetadataSchema = z.strictObject({
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});

export const PageResponseSchema = <T extends z.ZodType>(itemSchema: T) =>
  z.strictObject({
    data: z.array(itemSchema),
    page: PaginationMetadataSchema,
  });

export const BoardParamsSchema = z.strictObject({
  provider: ATSProviderSchema,
  boardId: NonBlankStringSchema,
});

export const RunParamsSchema = z.strictObject({
  runId: NonBlankStringSchema,
});

export const BoardListQuerySchema = PaginationQuerySchema.extend({
  provider: ATSProviderSchema.optional(),
  status: BoardStatusSchema.optional(),
});

export const SourceListQuerySchema = PaginationQuerySchema.extend({
  provider: ATSProviderSchema.optional(),
});

export const BoardVerificationAttemptListQuerySchema = PaginationQuerySchema;

export const JobListQuerySchema = PaginationQuerySchema.extend({
  provider: ATSProviderSchema.optional(),
  boardId: NonBlankStringSchema.optional(),
});

const SearchStringSet = <T extends z.ZodType>(itemSchema: T) =>
  z.preprocess(
    (value: unknown) => (typeof value === 'string' ? [value] : value),
    z.array(itemSchema).max(20).optional(),
  );

export const JobSearchQuerySchema = z.strictObject({
  query: z.string().transform((value, context) => {
    try {
      return normalizeSearchQuery(value);
    } catch {
      context.addIssue({
        code: 'custom',
        message: 'query must contain 1–256 UTF-8 bytes after normalization',
      });

      return z.NEVER;
    }
  }),
  provider: ATSProviderSchema.optional(),
  boardId: NonBlankStringSchema.optional(),
  employmentTypes: SearchStringSet(EmploymentTypeSchema),
  countryCodes: SearchStringSet(CountryCodeSchema),
  workplaceTypes: SearchStringSet(WorkplaceTypeSchema),
  publishedAfter: ISODateTimeSchema.optional(),
  publishedBefore: ISODateTimeSchema.optional(),
  limit: SearchLimitSchema,
  cursor: z.string().min(1).max(2_048).optional(),
});

export const JobSearchResponseSchema = z.strictObject({
  data: z.array(JobDraftSchema).readonly(),
  page: z.strictObject({
    limit: z.number().int().positive(),
    hasMore: z.boolean(),
    nextCursor: z.string().optional(),
  }),
});

export const SyncRunListQuerySchema = PaginationQuerySchema.extend({
  provider: ATSProviderSchema.optional(),
  boardId: NonBlankStringSchema.optional(),
  status: SyncRunStatusSchema.optional(),
});

export const DiscoverBodySchema = z.strictObject({
  url: HttpUrlSchema,
  metadata: z
    .strictObject({
      companyName: NonBlankStringSchema.optional(),
      companyWebsite: HttpUrlSchema.optional(),
      provenance: DiscoveryProvenanceSchema.optional(),
    })
    .optional(),
});

export const DiscoverManyBodySchema = z.strictObject({
  urls: z.array(HttpUrlSchema).min(1).max(250),
  metadata: z
    .strictObject({
      companyName: NonBlankStringSchema.optional(),
      companyWebsite: HttpUrlSchema.optional(),
      provenance: DiscoveryProvenanceSchema.optional(),
    })
    .optional(),
});

export const ImportCandidatesBodySchema = z.strictObject({
  candidates: z.array(DiscoveryCandidateSchema).min(1).max(250),
});

export const BoardRecordResponseSchema = BoardRecordSchema;
export const BoardListResponseSchema = PageResponseSchema(BoardRecordSchema);
export const SourceListResponseSchema = PageResponseSchema(SourceCatalogRecordSchema);
export const BoardVerificationAttemptListResponseSchema = PageResponseSchema(
  BoardVerificationAttemptSchema,
);
export const SyncRunResponseSchema = SyncRunSchema;
export const SyncRunListResponseSchema = PageResponseSchema(SyncRunSchema);
export const JobListResponseSchema = PageResponseSchema(JobDraftSchema);

export const SyncBoardResultSchema = z.strictObject({
  provider: ATSProviderSchema,
  boardId: NonBlankStringSchema,
  status: z.enum(['succeeded', 'failed', 'cancelled']),
  run: SyncRunSchema.optional(),
  failure: SyncFailureSchema.optional(),
  warning: NonBlankStringSchema.optional(),
});

export const SyncBoardResultsResponseSchema = z.array(SyncBoardResultSchema);

export const HealthResponseSchema = z.strictObject({
  status: z.literal('ok'),
});

export const WebhookSubscriptionResponseSchema = z.strictObject({
  id: z.uuid(),
  url: z.url(),
  description: z.string().optional(),
  eventTypes: z.array(RelayEventTypeSchema).readonly(),
  enabled: z.boolean(),
  consecutiveFailures: z.number().int().nonnegative(),
  lastFailureAt: z.iso.datetime().optional(),
  disabledReason: WebhookSubscriptionDisabledReasonSchema.optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const CreatedWebhookSubscriptionResponseSchema = WebhookSubscriptionResponseSchema.extend({
  secret: z.string().min(1),
});

export const WebhookDeliveryResponseSchema = z.strictObject({
  id: z.uuid(),
  eventId: z.uuid(),
  subscriptionId: z.uuid(),
  status: WebhookDeliveryStatusSchema,
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: z.iso.datetime().optional(),
  deliveredAt: z.iso.datetime().optional(),
  lastError: z.string().optional(),
  createdAt: z.iso.datetime(),
});

export const WebhookDeliveryAttemptResponseSchema = z.strictObject({
  id: z.uuid(),
  deliveryId: z.uuid(),
  attemptNumber: z.number().int().positive(),
  status: WebhookDeliveryAttemptStatusSchema,
  startedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  error: z.string().optional(),
});

export const WebhookSubscriptionListResponseSchema = PageResponseSchema(
  WebhookSubscriptionResponseSchema,
);
export const WebhookDeliveryListResponseSchema = PageResponseSchema(WebhookDeliveryResponseSchema);
export const WebhookDeliveryAttemptListResponseSchema = PageResponseSchema(
  WebhookDeliveryAttemptResponseSchema,
);
