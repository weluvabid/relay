export interface ArrayPage<T> {
  readonly items: readonly T[];
  readonly page: number;
  readonly pageSize: number;
  readonly totalItems: number;
  readonly totalPages: number;
  readonly startIndex: number;
  readonly hasPrevious: boolean;
  readonly hasNext: boolean;
}

export function getArrayPage<T>(
  items: readonly T[],
  requestedPage: number,
  pageSize: number,
): ArrayPage<T> {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
    throw new RangeError('Page size must be a positive safe integer.');
  }

  const totalItems = items.length;
  const totalPages = Math.ceil(totalItems / pageSize);
  const normalizedPage = Number.isFinite(requestedPage)
    ? Math.max(0, Math.floor(requestedPage))
    : 0;
  const page = totalPages === 0 ? 0 : Math.min(normalizedPage, totalPages - 1);
  const startIndex = page * pageSize;

  return {
    items: items.slice(startIndex, startIndex + pageSize),
    page,
    pageSize,
    totalItems,
    totalPages,
    startIndex,
    hasPrevious: page > 0,
    hasNext: page + 1 < totalPages,
  };
}
