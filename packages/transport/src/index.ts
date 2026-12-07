const IMF_FIXDATE_PATTERN =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u;
const RFC850_DATE_PATTERN =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/u;
const ASCTIME_DATE_PATTERN =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: [1-9]|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/u;

/** Parse the HTTP Retry-After header into a non-negative millisecond delay. */
export function parseRetryAfter(
  value: string | null,
  nowMilliseconds = Date.now(),
): number | undefined {
  if (value === null || value.trim().length === 0) {
    return undefined;
  }

  const normalized = value.trim();

  if (/^\d+$/u.test(normalized)) {
    const seconds = Number(normalized);

    return Number.isSafeInteger(seconds) && seconds <= Number.MAX_SAFE_INTEGER / 1_000
      ? seconds * 1_000
      : undefined;
  }

  // Date.parse accepts non-date numeric strings such as decimals and exponents.
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu.test(normalized)) {
    return undefined;
  }

  if (
    !IMF_FIXDATE_PATTERN.test(normalized) &&
    !RFC850_DATE_PATTERN.test(normalized) &&
    !ASCTIME_DATE_PATTERN.test(normalized)
  ) {
    return undefined;
  }

  const timestamp = Date.parse(normalized);

  if (Number.isNaN(timestamp) || !Number.isFinite(nowMilliseconds)) {
    return undefined;
  }

  return Math.max(0, timestamp - nowMilliseconds);
}

export type HttpRequestErrorCode =
  | 'ABORTED'
  | 'HTTP_STATUS'
  | 'INVALID_JSON'
  | 'INVALID_RESPONSE'
  | 'INVALID_URL'
  | 'NETWORK_ERROR'
  | 'RESPONSE_TOO_LARGE'
  | 'TIMEOUT';

export interface HttpRequestErrorOptions {
  readonly cause?: unknown;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
}

export class HttpRequestError extends Error {
  readonly code: HttpRequestErrorCode;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;

  constructor(code: HttpRequestErrorCode, message: string, options: HttpRequestErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = 'HttpRequestError';
    this.code = code;

    if (options.statusCode !== undefined) {
      this.statusCode = options.statusCode;
    }

    if (options.retryAfterMs !== undefined) {
      this.retryAfterMs = options.retryAfterMs;
    }
  }
}

export interface RuntimeSchema<T> {
  safeParse(
    input: unknown,
  ):
    | { readonly success: true; readonly data: T }
    | { readonly success: false; readonly error: unknown };
}

export interface HttpRequestOptions {
  readonly url: string | URL;
  readonly method?: string;
  readonly headers?: HeadersInit;
  readonly body?: BodyInit | null;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface HttpResponse<T> {
  readonly status: number;
  readonly headers: Headers;
  readonly data: T;
  readonly durationMs: number;
}

export interface HttpClientOptions {
  readonly fetch?: typeof fetch;
  readonly defaultTimeoutMs?: number;
  readonly maxResponseBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export class HttpClient {
  private readonly fetchImpl: typeof fetch;
  private readonly defaultTimeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(options: HttpClientOptions = {}) {
    this.fetchImpl = options.fetch ?? fetch;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

    this.assertPositiveInteger(this.defaultTimeoutMs, 'defaultTimeoutMs');
    this.assertPositiveInteger(this.maxResponseBytes, 'maxResponseBytes');
  }

  async requestJson<T>(
    request: HttpRequestOptions,
    schema: RuntimeSchema<T>,
  ): Promise<HttpResponse<T>> {
    const url = this.parseHttpUrl(request.url);
    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
    const maxResponseBytes = request.maxResponseBytes ?? this.maxResponseBytes;

    this.assertPositiveInteger(timeoutMs, 'timeoutMs');

    if (timeoutMs > MAX_TIMEOUT_MS) {
      throw new RangeError(`timeoutMs must not exceed ${MAX_TIMEOUT_MS}`);
    }

    this.assertPositiveInteger(maxResponseBytes, 'maxResponseBytes');

    if (request.signal?.aborted) {
      throw new HttpRequestError('ABORTED', 'HTTP request was aborted before dispatch');
    }

    const timeoutController = new AbortController();
    const timeoutTimer = setTimeout(
      () => timeoutController.abort(new DOMException('Request deadline exceeded', 'TimeoutError')),
      timeoutMs,
    );
    const timeoutSignal = timeoutController.signal;
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeoutSignal])
      : timeoutSignal;
    const headers = new Headers(request.headers);

    if (!headers.has('accept')) {
      headers.set('accept', 'application/json');
    }

    const startedAt = performance.now();

    try {
      const init: RequestInit = {
        method: request.method ?? 'GET',
        headers,
        signal,
      };

      if (request.body !== undefined) {
        init.body = request.body;
      }

      let response: Response;

      try {
        response = await this.fetchImpl(url, init);
      } catch (cause) {
        throw this.toRequestError(cause, request.signal, timeoutSignal);
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
        const errorOptions =
          retryAfterMs === undefined
            ? { statusCode: response.status }
            : { statusCode: response.status, retryAfterMs };

        throw new HttpRequestError(
          'HTTP_STATUS',
          `Upstream returned HTTP ${response.status}`,
          errorOptions,
        );
      }

      let text: string;

      try {
        text = await this.readText(response, maxResponseBytes);
      } catch (cause) {
        if (cause instanceof HttpRequestError) {
          throw cause;
        }

        throw this.toRequestError(cause, request.signal, timeoutSignal);
      }

      let payload: unknown;

      try {
        payload = JSON.parse(text) as unknown;
      } catch (cause) {
        throw new HttpRequestError('INVALID_JSON', 'Upstream returned malformed JSON', { cause });
      }

      const parsed = schema.safeParse(payload);

      if (!parsed.success) {
        throw new HttpRequestError('INVALID_RESPONSE', 'Upstream JSON did not match its schema', {
          cause: parsed.error,
        });
      }

      return {
        status: response.status,
        headers: response.headers,
        data: parsed.data,
        durationMs: performance.now() - startedAt,
      };
    } finally {
      clearTimeout(timeoutTimer);
    }
  }

  private parseHttpUrl(input: string | URL): URL {
    let url: URL;

    try {
      url = input instanceof URL ? new URL(input.href) : new URL(input);
    } catch (cause) {
      throw new HttpRequestError('INVALID_URL', 'HTTP request URL is invalid', { cause });
    }

    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username.length > 0 ||
      url.password.length > 0
    ) {
      throw new HttpRequestError(
        'INVALID_URL',
        'Only HTTP(S) URLs without embedded credentials are allowed',
      );
    }

    return url;
  }

  private async readText(response: Response, maxResponseBytes: number): Promise<string> {
    const contentLength = response.headers.get('content-length');

    if (contentLength !== null) {
      const declaredLength = Number(contentLength);

      if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new HttpRequestError(
          'RESPONSE_TOO_LARGE',
          `Upstream response exceeds the ${maxResponseBytes}-byte limit`,
        );
      }
    }

    if (response.body === null) {
      return '';
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let totalBytes = 0;
    let text = '';

    try {
      while (true) {
        const chunk = await reader.read();

        if (chunk.done) {
          break;
        }

        totalBytes += chunk.value.byteLength;

        if (totalBytes > maxResponseBytes) {
          await reader.cancel().catch(() => undefined);
          throw new HttpRequestError(
            'RESPONSE_TOO_LARGE',
            `Upstream response exceeds the ${maxResponseBytes}-byte limit`,
          );
        }

        text += decoder.decode(chunk.value, { stream: true });
      }

      return text + decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }

  private toRequestError(
    cause: unknown,
    requestSignal: AbortSignal | undefined,
    timeoutSignal: AbortSignal,
  ): HttpRequestError {
    if (requestSignal?.aborted) {
      return new HttpRequestError('ABORTED', 'HTTP request was aborted', { cause });
    }

    if (timeoutSignal.aborted) {
      return new HttpRequestError('TIMEOUT', 'HTTP request exceeded its deadline', { cause });
    }

    return new HttpRequestError(
      'NETWORK_ERROR',
      'HTTP request failed before a response was received',
      { cause },
    );
  }

  private assertPositiveInteger(value: number, name: string): void {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`${name} must be a positive safe integer`);
    }
  }
}
