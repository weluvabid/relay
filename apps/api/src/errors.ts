import { AdapterError } from '@relay/adapter-sdk';

export class ApiHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(statusCode: number, code: string, message: string, retryable = false) {
    super(message);
    this.name = 'ApiHttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.retryable = retryable;
  }
}

export function toApiError(error: unknown): {
  readonly statusCode: number;
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
} {
  if (error instanceof ApiHttpError) {
    return {
      statusCode: error.statusCode,
      code: error.code,
      message: error.message,
      ...(error.retryable ? { retryable: true } : {}),
    };
  }

  if (error instanceof AdapterError) {
    const statusCode = adapterErrorStatus(error);

    return {
      statusCode,
      code: error.code,
      message: error.message,
      ...(error.retryable ? { retryable: true } : {}),
    };
  }

  if (isValidationError(error)) {
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
    };
  }

  const clientError = fastifyClientError(error);

  if (clientError !== undefined) {
    return clientError;
  }

  return {
    statusCode: 500,
    code: 'INTERNAL_ERROR',
    message: 'An unexpected error occurred',
  };
}

function adapterErrorStatus(error: AdapterError): number {
  switch (error.code) {
    case 'BOARD_NOT_FOUND':
      return 404;
    case 'AUTH_REQUIRED':
      return 424;
    case 'UNSUPPORTED_OPERATION':
      return 501;
    case 'RATE_LIMITED':
    case 'UPSTREAM_UNAVAILABLE':
      return 503;
    case 'UPSTREAM_TIMEOUT':
      return 504;
    case 'INVALID_RESPONSE':
      return 502;
    case 'ABORTED':
      return 408;
    default:
      return 500;
  }
}

function isValidationError(error: unknown): boolean {
  return error instanceof Error && 'validation' in error && Array.isArray(error.validation);
}

function fastifyClientError(
  error: unknown,
): { readonly statusCode: number; readonly code: string; readonly message: string } | undefined {
  if (!(error instanceof Error) || !('statusCode' in error)) {
    return undefined;
  }

  const statusCode = error.statusCode;

  if (typeof statusCode !== 'number' || statusCode < 400 || statusCode >= 500) {
    return undefined;
  }

  if (statusCode === 413) {
    return {
      statusCode,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request payload exceeds the allowed size',
    };
  }

  if (statusCode === 415) {
    return {
      statusCode,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'Request content type is not supported',
    };
  }

  return {
    statusCode,
    code: 'BAD_REQUEST',
    message: 'Request could not be processed',
  };
}
