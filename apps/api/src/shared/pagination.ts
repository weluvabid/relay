export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;
export const MAX_PAGE_OFFSET = 1_000_000;

export function normalizePageLimit(value?: number | null): number {
  if (value === null || value === undefined) {
    return DEFAULT_PAGE_SIZE;
  }

  if (!Number.isInteger(value) || value < 1 || value > MAX_PAGE_SIZE) {
    throw new RangeError(`Page limit must be an integer between 1 and ${MAX_PAGE_SIZE}`);
  }

  return value;
}

export function normalizePageOffset(value?: number | null): number {
  if (value === null || value === undefined) {
    return 0;
  }

  if (!Number.isInteger(value) || value < 0 || value > MAX_PAGE_OFFSET) {
    throw new RangeError(`Page offset must be an integer between 0 and ${MAX_PAGE_OFFSET}`);
  }

  return value;
}

export interface PageMetadata {
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
}

export interface PageResponse<T> {
  readonly data: T[];
  readonly page: PageMetadata;
}

/** Accepts limit+1 rows so callers can determine hasMore without a count query. */
export function pageResponse<T>(
  rows: readonly T[],
  limit: number,
  offset: number,
): PageResponse<T> {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError('Page limit must be a positive safe integer');
  }

  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError('Page offset must be a non-negative safe integer');
  }

  return {
    data: rows.slice(0, limit),
    page: { limit, offset, hasMore: rows.length > limit },
  };
}
