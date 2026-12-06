import { AdapterError } from '@relay/adapter-sdk';

import type { SyncFailure, SyncFailureCode } from './schemas.ts';

export class IngestionError extends Error {
  readonly code: SyncFailureCode;
  readonly retryable: boolean;

  constructor(code: SyncFailureCode, message: string, retryable: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = 'IngestionError';
    this.code = code;
    this.retryable = retryable;
  }
}

export function toSyncFailure(error: unknown): SyncFailure {
  if (error instanceof AdapterError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
    };
  }

  if (error instanceof IngestionError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
    };
  }

  return {
    code: 'UNEXPECTED',
    message: error instanceof Error ? error.message : 'Unexpected ingestion failure',
    retryable: false,
  };
}
