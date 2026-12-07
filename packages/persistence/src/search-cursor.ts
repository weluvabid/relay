import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const CURSOR_VERSION = 1;
const MAX_CURSOR_BYTES = 2_048;
const DEFAULT_TTL_MS = 15 * 60 * 1_000;

export interface SearchCursorPosition {
  readonly score: number;
  readonly publishedAt: string | null;
  readonly provider: string;
  readonly boardId: string;
  readonly externalId: string;
}

export interface SearchCursorPayload {
  readonly version: 1;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly fingerprint: string;
  readonly position: SearchCursorPosition;
}

export interface SearchCursorCodec {
  encode(fingerprint: string, position: SearchCursorPosition): string;
  decode(token: string, expectedFingerprint: string): SearchCursorPosition;
}

export function createSearchCursorCodec(
  secret: string,
  options: { readonly ttlMs?: number; readonly now?: () => number } = {},
): SearchCursorCodec {
  const key = Buffer.from(secret, 'utf8');
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? Date.now;

  if (key.byteLength < 32) {
    throw new RangeError('Search cursor secret must contain at least 32 UTF-8 bytes');
  }

  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 24 * 60 * 60 * 1_000) {
    throw new RangeError('Search cursor TTL must be between 1 second and 24 hours');
  }

  const sign = (encodedPayload: string): Buffer =>
    createHmac('sha256', key).update(encodedPayload, 'utf8').digest();

  return {
    encode(fingerprint, position) {
      validateFingerprint(fingerprint);
      validatePosition(position);

      const issuedAt = now();
      const payload: SearchCursorPayload = {
        version: CURSOR_VERSION,
        issuedAt,
        expiresAt: issuedAt + ttlMs,
        fingerprint,
        position,
      };
      const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
      const token = `${encodedPayload}.${sign(encodedPayload).toString('base64url')}`;

      if (Buffer.byteLength(token, 'utf8') > MAX_CURSOR_BYTES) {
        throw new RangeError('Search cursor exceeds the maximum encoded size');
      }

      return token;
    },
    decode(token, expectedFingerprint) {
      validateFingerprint(expectedFingerprint);

      if (
        token.length === 0 ||
        Buffer.byteLength(token, 'utf8') > MAX_CURSOR_BYTES ||
        !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token)
      ) {
        throw new TypeError('Search cursor is malformed or exceeds the maximum size');
      }

      const separator = token.indexOf('.');
      const encodedPayload = token.slice(0, separator);
      const suppliedSignature = Buffer.from(token.slice(separator + 1), 'base64url');
      const expectedSignature = sign(encodedPayload);

      if (
        suppliedSignature.byteLength !== expectedSignature.byteLength ||
        !timingSafeEqual(suppliedSignature, expectedSignature)
      ) {
        throw new TypeError('Search cursor signature is invalid');
      }

      let value: unknown;

      try {
        value = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
      } catch {
        throw new TypeError('Search cursor payload is invalid');
      }

      if (!isPayload(value)) {
        throw new TypeError('Search cursor payload has an unsupported shape');
      }

      const timestamp = now();

      if (value.expiresAt <= timestamp || value.issuedAt > timestamp + 30_000) {
        throw new TypeError('Search cursor has expired or was issued in the future');
      }

      if (value.fingerprint !== expectedFingerprint) {
        throw new TypeError('Search cursor does not match the current query and filters');
      }

      validatePosition(value.position);

      return value.position;
    },
  };
}

export function fingerprintSearchInput(value: unknown): string {
  return createHash('sha256').update(stableSerialize(value), 'utf8').digest('hex');
}

function validateFingerprint(value: string): void {
  if (!/^[a-f0-9]{64}$/u.test(value)) {
    throw new TypeError('Search cursor fingerprint must be a SHA-256 hex digest');
  }
}

function validatePosition(value: SearchCursorPosition): void {
  if (
    !Number.isFinite(value.score) ||
    (value.publishedAt !== null && !Number.isFinite(Date.parse(value.publishedAt))) ||
    value.provider.length === 0 ||
    value.boardId.length === 0 ||
    value.externalId.length === 0
  ) {
    throw new TypeError('Search cursor position is invalid');
  }
}

function isPayload(value: unknown): value is SearchCursorPayload {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const payload = value as Record<string, unknown>;

  return (
    payload.version === CURSOR_VERSION &&
    Number.isSafeInteger(payload.issuedAt) &&
    Number.isSafeInteger(payload.expiresAt) &&
    typeof payload.fingerprint === 'string' &&
    /^[a-f0-9]{64}$/u.test(payload.fingerprint) &&
    typeof payload.position === 'object' &&
    payload.position !== null &&
    isPosition(payload.position)
  );
}

function isPosition(value: object): value is SearchCursorPosition {
  const position = value as Record<string, unknown>;

  return (
    typeof position.score === 'number' &&
    Number.isFinite(position.score) &&
    (position.publishedAt === null ||
      (typeof position.publishedAt === 'string' &&
        Number.isFinite(Date.parse(position.publishedAt)))) &&
    typeof position.provider === 'string' &&
    position.provider.length > 0 &&
    typeof position.boardId === 'string' &&
    position.boardId.length > 0 &&
    typeof position.externalId === 'string' &&
    position.externalId.length > 0
  );
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }

  if (Array.isArray(value)) {
    return `[${value.map(stableSerialize).join(',')}]`;
  }

  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));

  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableSerialize(entry)}`)
    .join(',')}}`;
}
