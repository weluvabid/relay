import * as z from 'zod';

import {
  ATSProviderSchema,
  HttpUrlSchema,
  ISODateTimeSchema,
  JobDraftSchema,
  NonBlankStringSchema,
} from '@relay/domain';
import type { ATSProvider, JobDraft } from '@relay/domain';

export type AdapterOperation = 'verify-board' | 'fetch-jobs';

export type AdapterErrorCode =
  | 'ABORTED'
  | 'AUTH_REQUIRED'
  | 'BOARD_NOT_FOUND'
  | 'INVALID_RESPONSE'
  | 'RATE_LIMITED'
  | 'UNSUPPORTED_OPERATION'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_UNAVAILABLE';

const RETRYABLE_ERROR_CODES: ReadonlySet<AdapterErrorCode> = new Set([
  'RATE_LIMITED',
  'UPSTREAM_TIMEOUT',
  'UPSTREAM_UNAVAILABLE',
]);

export interface AdapterErrorOptions {
  readonly cause?: unknown;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
}

export class AdapterError extends Error {
  readonly code: AdapterErrorCode;
  readonly provider: ATSProvider;
  readonly operation: AdapterOperation;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;

  constructor(
    provider: ATSProvider,
    operation: AdapterOperation,
    code: AdapterErrorCode,
    message: string,
    options: AdapterErrorOptions = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'AdapterError';
    this.code = code;
    this.provider = provider;
    this.operation = operation;
    this.retryable = RETRYABLE_ERROR_CODES.has(code);

    if (options.statusCode !== undefined) {
      this.statusCode = options.statusCode;
    }

    if (options.retryAfterMs !== undefined) {
      if (!Number.isSafeInteger(options.retryAfterMs) || options.retryAfterMs < 0) {
        throw new RangeError('retryAfterMs must be a non-negative safe integer');
      }

      this.retryAfterMs = options.retryAfterMs;
    }
  }
}

export const AdapterCapabilitiesSchema = z
  .strictObject({
    access: z.enum(['public', 'credentialed', 'mixed', 'unknown']),
    pagination: z.enum(['cursor', 'offset', 'page', 'none']),
    supportsBoardVerification: z.boolean(),
  })
  .readonly();

const BoardFieldsSchema = {
  boardId: NonBlankStringSchema,
  companyName: NonBlankStringSchema.optional(),
  careerSiteUrl: HttpUrlSchema.optional(),
};

export const BoardInputSchema = z.strictObject(BoardFieldsSchema).readonly();

export const BoardConfigSchema = z
  .strictObject({
    provider: ATSProviderSchema,
    ...BoardFieldsSchema,
  })
  .readonly();

export const BoardVerificationStatusSchema = z.enum([
  'verified',
  'not-found',
  'authentication-required',
  'unsupported',
  'unavailable',
]);

export const BoardVerificationSchema = z
  .strictObject({
    provider: ATSProviderSchema,
    boardId: NonBlankStringSchema,
    status: BoardVerificationStatusSchema,
    checkedAt: ISODateTimeSchema,
    jobCount: z.number().int().nonnegative().optional(),
  })
  .readonly();

export const AdapterPageSchema = z
  .strictObject({
    jobs: z.array(JobDraftSchema).readonly(),
    nextCursor: NonBlankStringSchema.optional(),
  })
  .readonly();

export type AdapterCapabilities = z.infer<typeof AdapterCapabilitiesSchema>;
export type BoardInput = z.infer<typeof BoardInputSchema>;
export type BoardConfig = z.infer<typeof BoardConfigSchema>;
export type BoardVerification = z.infer<typeof BoardVerificationSchema>;
export type BoardVerificationStatus = z.infer<typeof BoardVerificationStatusSchema>;
export type AdapterPage = z.infer<typeof AdapterPageSchema>;

export interface AdapterExecutionContext {
  readonly signal: AbortSignal;
  readonly requestId?: string;
}

export interface ATSAdapter {
  readonly provider: ATSProvider;
  readonly capabilities: AdapterCapabilities;

  verifyBoard(board: BoardInput, context: AdapterExecutionContext): Promise<BoardVerification>;

  fetchJobs(
    board: BoardConfig,
    cursor: string | undefined,
    context: AdapterExecutionContext,
  ): Promise<AdapterPage>;
}

export type { ATSProvider, JobDraft };
