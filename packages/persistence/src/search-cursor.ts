import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import * as z from 'zod';

import { ISODateTimeSchema } from '@relay/domain';

const CURSOR_VERSION = 1;
const MAX_CURSOR_BYTES = 2_048;
const DEFAULT_TTL_MS = 15 * 60 * 1_000;
const FingerprintSchema = z.string().refine((value) => {
  const bytes = Buffer.from(value, 'hex');

  return bytes.byteLength === 32 && bytes.toString('hex') === value;
}, 'Expected a SHA-256 hexadecimal digest');
const SearchCursorPayloadSchema = z.strictObject({
  version: z.literal(CURSOR_VERSION),
  issuedAt: z.number().int().safe(),
  expiresAt: z.number().int().safe(),
  fingerprint: FingerprintSchema,
  position: z.strictObject({
    score: z.number().finite(),
    publishedAt: ISODateTimeSchema.nullable(),
    provider: z.string().min(1),
    boardId: z.string().min(1),
    externalId: z.string().min(1),
  }),
});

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

      const tokenParts = token.split('.');

      if (
        token.length === 0 ||
        Buffer.byteLength(token, 'utf8') > MAX_CURSOR_BYTES ||
        tokenParts.length !== 2 ||
        tokenParts[0] === undefined ||
        tokenParts[1] === undefined
      ) {
        throw new TypeError('Search cursor is malformed or exceeds the maximum size');
      }

      const [encodedPayload, encodedSignature] = tokenParts;
      const payloadBytes = Buffer.from(encodedPayload, 'base64url');
      const suppliedSignature = Buffer.from(encodedSignature, 'base64url');

      if (
        payloadBytes.toString('base64url') !== encodedPayload ||
        suppliedSignature.toString('base64url') !== encodedSignature
      ) {
        throw new TypeError('Search cursor is malformed or exceeds the maximum size');
      }

      const expectedSignature = sign(encodedPayload);

      if (
        suppliedSignature.byteLength !== expectedSignature.byteLength ||
        !timingSafeEqual(suppliedSignature, expectedSignature)
      ) {
        throw new TypeError('Search cursor signature is invalid');
      }

      let value: unknown;

      try {
        value = JSON.parse(payloadBytes.toString('utf8'));
      } catch {
        throw new TypeError('Search cursor payload is invalid');
      }

      const parsedPayload = SearchCursorPayloadSchema.safeParse(value);

      if (!parsedPayload.success) {
        throw new TypeError('Search cursor payload has an unsupported shape');
      }

      const payload = parsedPayload.data;
      const timestamp = now();

      if (payload.expiresAt <= timestamp || payload.issuedAt > timestamp + 30_000) {
        throw new TypeError('Search cursor has expired or was issued in the future');
      }

      if (payload.fingerprint !== expectedFingerprint) {
        throw new TypeError('Search cursor does not match the current query and filters');
      }

      validatePosition(payload.position);

      return payload.position;
    },
  };
}

export function fingerprintSearchInput(value: unknown): string {
  return createHash('sha256').update(stableSerialize(value), 'utf8').digest('hex');
}

function validateFingerprint(value: string): void {
  if (!FingerprintSchema.safeParse(value).success) {
    throw new TypeError('Search cursor fingerprint must be a SHA-256 hex digest');
  }
}

function validatePosition(value: SearchCursorPosition): void {
  if (!SearchCursorPayloadSchema.shape.position.safeParse(value).success) {
    throw new TypeError('Search cursor position is invalid');
  }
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
