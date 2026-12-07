import pino from 'pino';
import type { DestinationStream, Logger, LoggerOptions } from 'pino';

export const RELAY_REDACTION_CENSOR = '[REDACTED]';

const LOG_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

export function normalizeLogLevel(value: unknown): string {
  return typeof value === 'string' && LOG_LEVELS.has(value) ? value : 'info';
}

export const RELAY_LOG_REDACTION_PATHS = [
  'secret',
  'password',
  'token',
  'authorization',
  'DATABASE_URL',
  'DIRECT_URL',
  '*.secret',
  '*.password',
  '*.token',
  '*.authorization',
  '*.DATABASE_URL',
  '*.DIRECT_URL',
] as const;

export const RELAY_FASTIFY_REDACTION_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers.x-api-key',
  'res.headers.set-cookie',
  ...RELAY_LOG_REDACTION_PATHS,
] as const;

export function createRelayLogger(
  service: string,
  options: Omit<LoggerOptions, 'base' | 'redact'> = {},
  destination?: DestinationStream,
): Logger {
  const loggerOptions: LoggerOptions = {
    ...options,
    level: normalizeLogLevel(options.level),
    base: { service: `relay-${service}` },
    redact: { paths: [...RELAY_LOG_REDACTION_PATHS], censor: RELAY_REDACTION_CENSOR },
  };

  return destination === undefined ? pino(loggerOptions) : pino(loggerOptions, destination);
}
