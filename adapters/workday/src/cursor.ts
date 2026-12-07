import * as z from 'zod';

import { AdapterError } from '@relay/adapter-sdk';

import {
  WORKDAY_MAX_FACET_DEPTH,
  WORKDAY_MAX_FACET_QUERIES,
  WORKDAY_PAGE_SIZE,
  WORKDAY_QUERY_RESULT_LIMIT,
} from './config.ts';

export interface WorkdayQuery {
  readonly appliedFacets: Record<string, string[]>;
  readonly offset: number;
  readonly total?: number | undefined;
  readonly expectedTotal?: number | undefined;
  readonly depth: number;
}

export interface WorkdayCursor {
  readonly pendingQueries: readonly WorkdayQuery[];
}

const WorkdayDecimalIntegerSchema = z
  .string()
  .regex(/^\d+$/u)
  .transform(Number)
  .pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER));

const WorkdayBase64UrlSchema = z.base64url();

const WorkdayQuerySchema = z.strictObject({
  appliedFacets: z.record(z.string().min(1), z.array(z.string().min(1))),
  offset: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  expectedTotal: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  depth: z.number().int().nonnegative().max(WORKDAY_MAX_FACET_DEPTH),
});

const WorkdayCursorSchema = z.strictObject({
  version: z.literal(2),
  pendingQueries: z.array(WorkdayQuerySchema).min(1).max(WORKDAY_MAX_FACET_QUERIES),
});

export function parseCursor(cursor: string | undefined): WorkdayCursor {
  if (cursor !== undefined && cursor.length > 65_536) {
    throw invalidWorkdayCursor();
  }

  if (cursor === undefined) {
    return {
      pendingQueries: [{ appliedFacets: {}, offset: 0, depth: 0 }],
    };
  }

  const legacyOffset = WorkdayDecimalIntegerSchema.safeParse(cursor);

  if (legacyOffset.success) {
    return {
      pendingQueries: [{ appliedFacets: {}, offset: validateOffset(legacyOffset.data), depth: 0 }],
    };
  }

  const legacyParts = cursor.split(':');

  if (
    legacyParts.length === 3 &&
    legacyParts[0] === 'v1' &&
    legacyParts[1] !== undefined &&
    legacyParts[2] !== undefined
  ) {
    const offsetResult = WorkdayDecimalIntegerSchema.safeParse(legacyParts[1]);
    const totalResult =
      legacyParts[2] === '' ? undefined : WorkdayDecimalIntegerSchema.safeParse(legacyParts[2]);

    if (!offsetResult.success || (totalResult !== undefined && !totalResult.success)) {
      throw invalidWorkdayCursor();
    }

    const offset = validateOffset(offsetResult.data);
    const total = totalResult?.data;

    return {
      pendingQueries: [
        {
          appliedFacets: {},
          offset,
          depth: 0,
          ...(total === undefined ? {} : { total }),
        },
      ],
    };
  }

  if (!cursor.startsWith('v2:')) {
    throw invalidWorkdayCursor();
  }

  try {
    const encoded = cursor.slice(3);
    const encodedResult = WorkdayBase64UrlSchema.safeParse(encoded);

    if (!encodedResult.success) {
      throw invalidWorkdayCursor();
    }

    const decodedBytes = Buffer.from(encodedResult.data, 'base64url');
    const decoded = decodedBytes.toString('utf8');

    if (decodedBytes.toString('base64url') !== encodedResult.data) {
      throw invalidWorkdayCursor();
    }

    const parsed = WorkdayCursorSchema.safeParse(JSON.parse(decoded) as unknown);

    if (!parsed.success) {
      throw invalidWorkdayCursor();
    }

    for (const query of parsed.data.pendingQueries) {
      validateOffset(query.offset);

      if (query.total !== undefined && query.offset >= query.total) {
        throw invalidWorkdayCursor();
      }

      if (
        query.expectedTotal !== undefined &&
        (query.offset >= query.expectedTotal ||
          (query.total !== undefined && query.expectedTotal < query.total))
      ) {
        throw invalidWorkdayCursor();
      }

      if (
        Object.values(query.appliedFacets).some(
          (values) => values.length === 0 || new Set(values).size !== values.length,
        )
      ) {
        throw invalidWorkdayCursor();
      }
    }

    return { pendingQueries: parsed.data.pendingQueries };
  } catch (cause) {
    if (cause instanceof AdapterError) {
      throw cause;
    }

    throw invalidWorkdayCursor();
  }
}

export function validateOffset(offset: number): number {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset % WORKDAY_PAGE_SIZE !== 0 ||
    offset >= WORKDAY_QUERY_RESULT_LIMIT
  ) {
    throw invalidWorkdayCursor();
  }

  return offset;
}

export function createCursor(pendingQueries: readonly WorkdayQuery[]): string {
  const payload = WorkdayCursorSchema.parse({
    version: 2,
    pendingQueries: [...pendingQueries],
  });

  const cursor = `v2:${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;

  if (cursor.length > 65_536) {
    throw new AdapterError(
      'workday',
      'fetch-jobs',
      'UNSUPPORTED_OPERATION',
      'Workday facet cursor exceeds the supported size limit',
    );
  }

  return cursor;
}

export function invalidWorkdayCursor(): AdapterError {
  return new AdapterError('workday', 'fetch-jobs', 'INVALID_RESPONSE', 'Workday cursor is invalid');
}
