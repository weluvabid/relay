import { setTimeout as delay } from 'node:timers/promises';

export interface DatabaseConnectRetryOptions {
  readonly signal: AbortSignal;
  readonly maxAttempts?: number;
  readonly baseDelayMilliseconds?: number;
  readonly maxDelayMilliseconds?: number;
  readonly random?: () => number;
  readonly sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

const TRANSIENT_PRISMA_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024']);
const TRANSIENT_SYSTEM_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

export async function connectWithRetry(
  connect: () => Promise<void>,
  options: DatabaseConnectRetryOptions,
): Promise<void> {
  const maxAttempts = options.maxAttempts ?? 8;
  const baseDelay = options.baseDelayMilliseconds ?? 250;
  const maxDelay = options.maxDelayMilliseconds ?? 10_000;
  const random = options.random ?? Math.random;
  const sleep =
    options.sleep ??
    (async (milliseconds: number, signal: AbortSignal) => {
      await delay(milliseconds, undefined, { signal });
    });

  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError('maxAttempts must be a positive safe integer');
  }

  if (!Number.isSafeInteger(baseDelay) || baseDelay < 1) {
    throw new RangeError('baseDelayMilliseconds must be a positive safe integer');
  }

  if (!Number.isSafeInteger(maxDelay) || maxDelay < baseDelay) {
    throw new RangeError('maxDelayMilliseconds must be >= baseDelayMilliseconds');
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.signal.aborted) {
      throw options.signal.reason ?? new DOMException('Database connection aborted', 'AbortError');
    }

    try {
      await connect();

      if (options.signal.aborted) {
        throw (
          options.signal.reason ?? new DOMException('Database connection aborted', 'AbortError')
        );
      }

      return;
    } catch (error) {
      if (options.signal.aborted) {
        throw (
          options.signal.reason ?? new DOMException('Database connection aborted', 'AbortError')
        );
      }

      if (!isTransientDatabaseError(error) || attempt === maxAttempts) {
        throw error;
      }

      const ceiling = Math.min(maxDelay, baseDelay * 2 ** Math.min(attempt - 1, 20));
      const waitMilliseconds = Math.floor(ceiling * (0.5 + random() * 0.5));

      await sleep(waitMilliseconds, options.signal);
    }
  }
}

export function isTransientDatabaseError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;

  while (current !== null && typeof current === 'object' && !visited.has(current)) {
    visited.add(current);
    const record = current as { code?: unknown; errorCode?: unknown; cause?: unknown };
    const code =
      typeof record.code === 'string'
        ? record.code
        : typeof record.errorCode === 'string'
          ? record.errorCode
          : undefined;

    if (
      code !== undefined &&
      (TRANSIENT_PRISMA_CODES.has(code) || TRANSIENT_SYSTEM_CODES.has(code))
    ) {
      return true;
    }

    current = record.cause;
  }

  return false;
}

export interface BoundedShutdownController {
  readonly signal: AbortSignal;
  request(signal: NodeJS.Signals): boolean;
  armDeadline(): void;
  dispose(): void;
}

export function createBoundedShutdownController(
  timeoutMilliseconds: number,
  onDeadline: () => void,
  onRequest?: (signal: NodeJS.Signals) => void,
): BoundedShutdownController {
  if (!Number.isSafeInteger(timeoutMilliseconds) || timeoutMilliseconds < 1) {
    throw new RangeError('timeoutMilliseconds must be a positive safe integer');
  }

  const controller = new AbortController();
  let deadline: NodeJS.Timeout | undefined;

  const armDeadline = (): void => {
    if (deadline === undefined) {
      deadline = setTimeout(onDeadline, timeoutMilliseconds);
    }
  };

  return {
    signal: controller.signal,
    request(signal) {
      if (controller.signal.aborted) {
        return false;
      }

      onRequest?.(signal);
      armDeadline();
      controller.abort(new DOMException(`Worker received ${signal}`, 'AbortError'));

      return true;
    },
    armDeadline,
    dispose() {
      if (deadline !== undefined) {
        clearTimeout(deadline);
        deadline = undefined;
      }
    },
  };
}
