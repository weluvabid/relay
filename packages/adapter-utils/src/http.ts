import { AdapterError } from '@relay/adapter-sdk';
import type { AdapterExecutionContext, AdapterOperation } from '@relay/adapter-sdk';
import type { ATSProvider } from '@relay/domain';
import { HttpRequestError } from '@relay/transport';
import type { HttpRequestOptions, HttpResponse, RuntimeSchema, HttpClient } from '@relay/transport';

export async function requestJsonWithMetadata<T>(
  provider: ATSProvider,
  operation: AdapterOperation,
  client: HttpClient,
  request: HttpRequestOptions,
  schema: RuntimeSchema<T>,
  context: AdapterExecutionContext,
): Promise<HttpResponse<T>> {
  try {
    return await client.requestJson(
      {
        ...request,
        signal: context.signal,
      },
      schema,
    );
  } catch (cause) {
    if (cause instanceof AdapterError) {
      throw cause;
    }

    if (cause instanceof HttpRequestError) {
      throw toAdapterError(provider, operation, cause);
    }

    throw new AdapterError(
      provider,
      operation,
      'UPSTREAM_UNAVAILABLE',
      'Provider request failed unexpectedly',
      { cause },
    );
  }
}

export async function requestJson<T>(
  provider: ATSProvider,
  operation: AdapterOperation,
  client: HttpClient,
  request: HttpRequestOptions,
  schema: RuntimeSchema<T>,
  context: AdapterExecutionContext,
): Promise<T> {
  return (await requestJsonWithMetadata(provider, operation, client, request, schema, context))
    .data;
}

export function toAdapterError(
  provider: ATSProvider,
  operation: AdapterOperation,
  error: HttpRequestError,
): AdapterError {
  let code: ConstructorParameters<typeof AdapterError>[2];

  switch (error.code) {
    case 'ABORTED':
      code = 'ABORTED';
      break;
    case 'TIMEOUT':
      code = 'UPSTREAM_TIMEOUT';
      break;
    case 'HTTP_STATUS':
      if (error.statusCode === 401 || error.statusCode === 403) {
        code = 'AUTH_REQUIRED';
      } else if (error.statusCode === 404) {
        code = 'BOARD_NOT_FOUND';
      } else if (error.statusCode === 408) {
        code = 'UPSTREAM_TIMEOUT';
      } else if (error.statusCode === 425) {
        code = 'UPSTREAM_UNAVAILABLE';
      } else if (error.statusCode === 429) {
        code = 'RATE_LIMITED';
      } else if (error.statusCode !== undefined && error.statusCode >= 500) {
        code = 'UPSTREAM_UNAVAILABLE';
      } else {
        code = 'INVALID_RESPONSE';
      }

      break;
    case 'NETWORK_ERROR':
      code = 'UPSTREAM_UNAVAILABLE';
      break;
    default:
      code = 'INVALID_RESPONSE';
      break;
  }

  const options: {
    cause: unknown;
    statusCode?: number;
    retryAfterMs?: number;
  } = { cause: error };

  if (error.statusCode !== undefined) {
    options.statusCode = error.statusCode;
  }

  if (error.retryAfterMs !== undefined) {
    options.retryAfterMs = error.retryAfterMs;
  }

  return new AdapterError(provider, operation, code, error.message, options);
}
