import { Buffer } from 'node:buffer';
import * as z from 'zod';

/**
 * Canonical search-query normalization shared by API, CLI, and store adapters.
 * The byte limit is measured after Unicode NFC and whitespace normalization.
 */
export function normalizeSearchQuery(value: string): string {
  const normalized = value.normalize('NFC').trim().replace(/\s+/gu, ' ');

  if (normalized.length === 0 || Buffer.byteLength(normalized, 'utf8') > 256) {
    throw new RangeError('Search query must contain 1–256 UTF-8 bytes');
  }

  return normalized;
}

export const SearchLimitSchema = z.coerce.number().int().min(1).max(50).default(20);

export function normalizeSearchLimit(value?: number): number {
  const parsed = SearchLimitSchema.safeParse(value);

  if (!parsed.success) {
    throw new RangeError('Search limit must be an integer between 1 and 50');
  }

  return parsed.data;
}
