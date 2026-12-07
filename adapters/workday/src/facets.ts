import * as z from 'zod';

import { AdapterError } from '@relay/adapter-sdk';

import {
  WORKDAY_MAX_FACET_DEPTH,
  WORKDAY_MAX_FACET_TREE_DEPTH,
  WORKDAY_QUERY_RESULT_LIMIT,
} from './config.ts';
import type { WorkdayQuery } from './cursor.ts';

export interface WorkdayFacetNode {
  readonly facetParameter?: string | null | undefined;
  readonly id?: string | null | undefined;
  readonly count?: number | null | undefined;
  readonly descriptor?: string | null | undefined;
  readonly values?: readonly WorkdayFacetNode[] | null | undefined;
}

export interface WorkdayFacetPartition {
  readonly facetParameter: string;
  readonly values: readonly {
    readonly id: string;
    readonly count: number;
  }[];
  readonly isNested: boolean;
}

export const WorkdayFacetNodeSchema: z.ZodType<WorkdayFacetNode> = z.lazy(() =>
  z.object({
    facetParameter: z.string().min(1).nullish(),
    id: z.string().min(1).nullish(),
    count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish(),
    descriptor: z.string().nullish(),
    values: z.array(WorkdayFacetNodeSchema).nullish(),
  }),
);

export function collectFacetPartitions(
  nodes: readonly WorkdayFacetNode[],
  result: WorkdayFacetPartition[] = [],
  depth = 0,
  isNested = false,
  seenFlatParameters = new Set(
    result.filter((facet) => !facet.isNested).map(({ facetParameter }) => facetParameter),
  ),
): WorkdayFacetPartition[] {
  if (depth > WORKDAY_MAX_FACET_TREE_DEPTH) {
    if (isNested) {
      return result;
    }

    throw new AdapterError(
      'workday',
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Workday facet tree exceeded the supported nesting depth',
    );
  }

  for (const node of nodes) {
    const childNodes = node.values ?? [];
    const leafValues = childNodes.filter(
      (value): value is WorkdayFacetNode & { readonly id: string; readonly count: number } =>
        typeof value.id === 'string' &&
        typeof value.count === 'number' &&
        (value.values?.length ?? 0) === 0,
    );

    if (
      node.facetParameter !== undefined &&
      node.facetParameter !== null &&
      leafValues.length > 0
    ) {
      if (new Set(leafValues.map(({ id }) => id)).size !== leafValues.length) {
        if (!isNested) {
          throw new AdapterError(
            'workday',
            'fetch-jobs',
            'INVALID_RESPONSE',
            `Workday returned duplicate values for facet ${node.facetParameter}`,
          );
        }
      } else {
        if (!isNested && seenFlatParameters.has(node.facetParameter)) {
          throw new AdapterError(
            'workday',
            'fetch-jobs',
            'INVALID_RESPONSE',
            `Workday returned duplicate flat facet parameter ${node.facetParameter}`,
          );
        }

        if (!isNested) {
          seenFlatParameters.add(node.facetParameter);
        }

        result.push({
          facetParameter: node.facetParameter,
          values: leafValues,
          isNested,
        });
      }
    }

    const childIsNested =
      isNested ||
      node.facetParameter === undefined ||
      node.facetParameter === null ||
      leafValues.length !== childNodes.length;

    collectFacetPartitions(childNodes, result, depth + 1, childIsNested, seenFlatParameters);
  }

  return result;
}

export function sumFacetValues(facet: WorkdayFacetPartition): number {
  return facet.values.reduce(
    (sum, value) => Math.min(Number.MAX_SAFE_INTEGER, sum + value.count),
    0,
  );
}

export function deriveExpectedTotal(
  total: number | undefined,
  facets: readonly WorkdayFacetNode[],
): number | undefined {
  if (total === undefined) {
    return undefined;
  }

  if (total !== WORKDAY_QUERY_RESULT_LIMIT) {
    return total;
  }

  // A capped count is trusted only when three flat facets agree; nested facets do not vote.
  const flatFacetSums = collectFacetPartitions(facets)
    .filter((facet) => !facet.isNested)
    .map(sumFacetValues);
  const frequencies = new Map<number, number>();

  for (const count of flatFacetSums) {
    frequencies.set(count, (frequencies.get(count) ?? 0) + 1);
  }

  const candidates = [...frequencies]
    .filter(([count, frequency]) => count >= total && frequency >= 3)
    .sort((left, right) => right[1] - left[1] || left[0] - right[0]);
  const expectedTotal = candidates[0]?.[0];

  // A larger flat sum below 2x is evidence that the candidate is still too small.
  if (
    expectedTotal === undefined ||
    flatFacetSums.some((count) => count > expectedTotal && count < expectedTotal * 2)
  ) {
    return undefined;
  }

  return expectedTotal;
}

export function createFacetPartitions(
  facets: readonly WorkdayFacetNode[],
  appliedFacets: Record<string, string[]>,
  depth: number,
  total: number,
): WorkdayQuery[] {
  if (depth >= WORKDAY_MAX_FACET_DEPTH) {
    return [];
  }

  const preferredFacets = new Map<string, WorkdayFacetPartition>();

  for (const facet of collectFacetPartitions(facets)) {
    const existing = preferredFacets.get(facet.facetParameter);

    if (existing === undefined || (existing.isNested && !facet.isNested)) {
      preferredFacets.set(facet.facetParameter, facet);
    }
  }

  const candidates = [...preferredFacets.values()]
    .filter(
      (facet) =>
        !Object.hasOwn(appliedFacets, facet.facetParameter) &&
        facet.values.filter((value) => value.count > 0).length > 1,
    )
    .map((facet) => ({
      facet,
      countSum: sumFacetValues(facet),
      maxCount: Math.max(...facet.values.map((value) => value.count)),
    }))
    // Counts may overlap; require at least the parent total to reject non-job facets.
    .filter(({ countSum }) => countSum >= total);

  // Prefer a single-valued facet whose counts exactly cover the expected total.
  const exactCandidates = candidates.filter(({ countSum }) => countSum === total);
  const partitionCandidates = exactCandidates.length > 0 ? exactCandidates : candidates;
  const boundedCandidates = partitionCandidates.filter(
    ({ maxCount }) => maxCount < WORKDAY_QUERY_RESULT_LIMIT,
  );
  const selected = (boundedCandidates.length > 0 ? boundedCandidates : partitionCandidates).sort(
    (left, right) =>
      left.facet.values.length - right.facet.values.length || left.maxCount - right.maxCount,
  )[0]?.facet;

  if (selected === undefined) {
    return [];
  }

  const uniqueValues = new Set(
    selected.values.filter((value) => value.count > 0).map(({ id }) => id),
  );

  const partitions = [...uniqueValues].map((id): WorkdayQuery => ({
    appliedFacets: {
      ...appliedFacets,
      [selected.facetParameter]: [id],
    },
    offset: 0,
    depth: depth + 1,
  }));

  return partitions.length > 1 ? partitions : [];
}
