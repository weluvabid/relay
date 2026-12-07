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
