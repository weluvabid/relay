export interface TransactionDiagnosticContext {
  readonly name: string;
  readonly processRole?: string;
  readonly provider?: string;
  readonly boardId?: string;
}

export interface TransactionDiagnosticEvent {
  readonly name?: string;
  readonly processRole?: string;
  readonly provider?: string;
  readonly boardId?: string;
  readonly phase: 'retry_scheduled' | 'recovered' | 'exhausted';
  /** One-based count of the failed attempt. */
  readonly attempt: number;
  readonly maxRetries: number;
  readonly durationMs: number;
  readonly backoffMs?: number;
  readonly errorCode?: string;
  readonly sqlState?: string;
  readonly errorName?: string;
}

export interface TransactionRetryOptions {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly random?: () => number;
  readonly sleep?: (delayMs: number) => Promise<void>;
  readonly context?: TransactionDiagnosticContext;
  readonly onDiagnostic?: (event: TransactionDiagnosticEvent) => void;
}

const DEFAULT_MAX_RETRIES = 8;
const DEFAULT_BASE_DELAY_MS = 25;
const DEFAULT_MAX_DELAY_MS = 250;
const RETRYABLE_SQL_STATES = new Set(['40001', '40P01']);

export async function retrySerializableTransaction<T>(
  operation: () => Promise<T>,
  options: TransactionRetryOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const random = options.random ?? Math.random;
  const sleep =
    options.sleep ??
    ((delayMs: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs);
      }));
  const startedAt = Date.now();
  let lastConflict: Pick<TransactionDiagnosticEvent, 'errorCode' | 'sqlState' | 'errorName'> = {};

  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await operation();

      if (attempt > 0) {
        emitDiagnostic(options, {
          ...lastConflict,
          phase: 'recovered',
          attempt,
          maxRetries,
          durationMs: Date.now() - startedAt,
        });
      }

      return result;
    } catch (error) {
      const conflict = getTransactionConflict(error);

      if (conflict === undefined) {
        throw error;
      }

      lastConflict = conflict;
      const failedAttempt = attempt + 1;
      const common = {
        ...conflict,
        attempt: failedAttempt,
        maxRetries,
        durationMs: Date.now() - startedAt,
      };

      if (attempt >= maxRetries) {
        emitDiagnostic(options, { ...common, phase: 'exhausted' });
        throw error;
      }

      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const jitter = Math.floor(random() * Math.max(1, baseDelayMs));

      emitDiagnostic(options, {
        ...common,
        phase: 'retry_scheduled',
        backoffMs: backoff + jitter,
      });

      await sleep(backoff + jitter);
    }
  }
}

function emitDiagnostic(
  options: TransactionRetryOptions,
  event: Omit<TransactionDiagnosticEvent, 'name' | 'processRole' | 'provider' | 'boardId'>,
): void {
  if (options.onDiagnostic === undefined) {
    return;
  }

  try {
    options.onDiagnostic({
      ...(options.context ?? {}),
      ...event,
    });
  } catch {
    // Diagnostic sinks must never change transaction correctness or error handling.
  }
}

function getTransactionConflict(
  error: unknown,
): Pick<TransactionDiagnosticEvent, 'errorCode' | 'sqlState' | 'errorName'> | undefined {
  const inspected = inspectError(error);
  const retryable =
    inspected.prismaConflict === true ||
    inspected.errorCode === 'TransactionWriteConflict' ||
    (inspected.sqlState !== undefined && RETRYABLE_SQL_STATES.has(inspected.sqlState)) ||
    inspected.transactionWriteConflict === true;

  if (!retryable) {
    return undefined;
  }

  const errorCode = inspected.prismaConflict
    ? 'P2034'
    : (inspected.errorCode ??
      (inspected.transactionWriteConflict ? 'TransactionWriteConflict' : undefined));

  return {
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(inspected.sqlState === undefined ? {} : { sqlState: inspected.sqlState }),
    ...(inspected.errorName === undefined ? {} : { errorName: inspected.errorName }),
  };
}

function inspectError(error: unknown): {
  errorCode?: string;
  sqlState?: string;
  errorName?: string;
  message?: string;
  transactionWriteConflict?: boolean;
  prismaConflict?: boolean;
} {
  const seen = new Set<object>();
  let current: unknown = error;
  let errorCode: string | undefined;
  let sqlState: string | undefined;
  let errorName: string | undefined;
  let message: string | undefined;
  let transactionWriteConflict = false;
  let prismaConflict = false;

  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    if (seen.has(current)) {
      break;
    }

    seen.add(current);
    const value = current as Record<string, unknown>;

    if (value.code === 'P2034') {
      prismaConflict = true;
    }

    if (errorCode === undefined && typeof value.code === 'string') {
      errorCode = value.code;
    }

    for (const key of ['sqlState', 'sqlstate', 'sql_state']) {
      const candidate = value[key];

      if (sqlState === undefined && typeof candidate === 'string') {
        sqlState = candidate;
      }
    }

    if (
      sqlState === undefined &&
      typeof value.code === 'string' &&
      /^[0-9A-Z]{5}$/u.test(value.code)
    ) {
      sqlState = value.code;
    }

    if (errorName === undefined && typeof value.name === 'string') {
      errorName = value.name;
    }

    if (typeof value.message === 'string') {
      if (message === undefined) {
        message = value.message;
      }

      transactionWriteConflict ||= value.message.includes('TransactionWriteConflict');
    }

    // Prisma's PostgreSQL driver adapter wraps the server error as:
    // cause: { originalCode: '40001', originalMessage: '...', kind: 'TransactionWriteConflict' }
    // These fields are not part of the standard Error interface, so inspect them explicitly.
    if (value.kind === 'TransactionWriteConflict') {
      transactionWriteConflict = true;
    }

    if (
      sqlState === undefined &&
      typeof value.originalCode === 'string' &&
      /^[0-9A-Z]{5}$/u.test(value.originalCode)
    ) {
      sqlState = value.originalCode;
    }

    if (message === undefined && typeof value.originalMessage === 'string') {
      message = value.originalMessage;
      transactionWriteConflict ||= value.originalMessage.includes('TransactionWriteConflict');
    }

    const meta = value.meta;

    if (typeof meta === 'object' && meta !== null) {
      const metadata = meta as Record<string, unknown>;

      for (const key of ['code', 'sqlState', 'sqlstate', 'sql_state']) {
        const candidate = metadata[key];

        if (candidate === 'P2034') {
          prismaConflict = true;
        }

        if (
          sqlState === undefined &&
          typeof candidate === 'string' &&
          /^[0-9A-Z]{5}$/u.test(candidate)
        ) {
          sqlState = candidate;
        }
      }
    }

    current = value.cause;
  }

  return {
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(sqlState === undefined ? {} : { sqlState }),
    ...(errorName === undefined ? {} : { errorName }),
    ...(message === undefined ? {} : { message }),
    ...(transactionWriteConflict ? { transactionWriteConflict: true } : {}),
    ...(prismaConflict ? { prismaConflict: true } : {}),
  };
}
