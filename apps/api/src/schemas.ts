import * as z from 'zod';

import { BoardRecordSchema, BoardStatusSchema, DiscoveryCandidateSchema } from '@relay/discovery';
import {
  ATSProviderSchema,
  HttpUrlSchema,
  NonBlankStringSchema,
  JobDraftSchema,
} from '@relay/domain';
import { SyncRunSchema, SyncRunStatusSchema, SyncFailureSchema } from '@relay/ingestion';

export const PaginationQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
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

export const JobListQuerySchema = PaginationQuerySchema.extend({
  provider: ATSProviderSchema.optional(),
  boardId: NonBlankStringSchema.optional(),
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
    })
    .optional(),
});

export const DiscoverManyBodySchema = z.strictObject({
  urls: z.array(HttpUrlSchema).min(1).max(250),
  metadata: z
    .strictObject({
      companyName: NonBlankStringSchema.optional(),
      companyWebsite: HttpUrlSchema.optional(),
    })
    .optional(),
});

export const ImportCandidatesBodySchema = z.strictObject({
  candidates: z.array(DiscoveryCandidateSchema).min(1).max(250),
});

export const BoardRecordResponseSchema = BoardRecordSchema;
export const BoardListResponseSchema = PageResponseSchema(BoardRecordSchema);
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
