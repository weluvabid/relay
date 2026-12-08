import * as z from 'zod';

import { ATSProviderSchema, ISODateTimeSchema, NonBlankStringSchema } from '@relay/domain';

export const SyncRunStatusSchema = z.enum(['running', 'succeeded', 'failed', 'cancelled']);

export const SyncFailureCodeSchema = z.enum([
  'ABORTED',
  'AUTH_REQUIRED',
  'BOARD_NOT_FOUND',
  'INVALID_PAGE',
  'INVALID_RESPONSE',
  'EMPTY_SYNC_RESULT',
  'PAGE_LIMIT_EXCEEDED',
  'RATE_LIMITED',
  'SYNC_ALREADY_RUNNING',
  'SYNC_NOT_ALLOWED',
  'UNEXPECTED',
  'UNSUPPORTED_OPERATION',
  'UPSTREAM_TIMEOUT',
  'UPSTREAM_UNAVAILABLE',
]);

export const SyncFailureSchema = z
  .strictObject({
    code: SyncFailureCodeSchema,
    message: NonBlankStringSchema,
    retryable: z.boolean(),
  })
  .readonly();

const SyncRunFieldsSchema = z.strictObject({
  id: NonBlankStringSchema,
  provider: ATSProviderSchema,
  boardId: NonBlankStringSchema,
  status: SyncRunStatusSchema,
  startedAt: ISODateTimeSchema,
  updatedAt: ISODateTimeSchema,
  leaseGeneration: z.number().int().positive(),
  completedAt: ISODateTimeSchema.optional(),
  pagesFetched: z.number().int().nonnegative(),
  jobsFetched: z.number().int().nonnegative(),
  uniqueJobsFetched: z.number().int().nonnegative(),
  nextCursor: NonBlankStringSchema.optional(),
  failure: SyncFailureSchema.optional(),
});

type SyncRunFields = z.infer<typeof SyncRunFieldsSchema>;

export const SyncRunSchema = SyncRunFieldsSchema.refine(
  (run: SyncRunFields) => {
    if (run.status === 'running') {
      return run.completedAt === undefined && run.failure === undefined;
    }

    if (run.completedAt === undefined) {
      return false;
    }

    if (run.status === 'succeeded') {
      return run.failure === undefined && run.nextCursor === undefined;
    }

    return run.failure !== undefined;
  },
  { error: 'Sync run status, completion timestamp, checkpoint, and failure are inconsistent' },
).readonly();

export type SyncRunStatus = z.infer<typeof SyncRunStatusSchema>;
export type SyncFailureCode = z.infer<typeof SyncFailureCodeSchema>;
export type SyncFailure = z.infer<typeof SyncFailureSchema>;
export type SyncRun = z.infer<typeof SyncRunSchema>;
