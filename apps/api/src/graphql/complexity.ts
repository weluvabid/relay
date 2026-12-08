import { GraphQLError, Kind } from 'graphql';
import type { ArgumentNode, DocumentNode, SelectionSetNode, ValidationRule } from 'graphql';

const MAX_QUERY_DEPTH = 12;
const MAX_QUERY_COMPLEXITY = 2_000;
const DEFAULT_LIST_MULTIPLIER = 50;
const MAX_LIST_MULTIPLIER = 100;
const LIST_FIELDS = new Set([
  'boards',
  'sources',
  'jobs',
  'syncRuns',
  'webhooks',
  'searchJobs',
  'webhookDeliveries',
  'webhookDeliveryAttempts',
]);
const BATCH_FIELDS = new Set(['discoverBoards', 'importBoards']);
const EXPENSIVE_MUTATION_FIELDS = new Set(['syncBoard', 'verifyBoard']);
const UNBOUNDED_SYNC_FIELDS = new Set(['syncVerifiedBoards']);

export interface GraphQLQueryCost {
  readonly complexity: number;
  readonly depth: number;
}

function fieldCost(
  fieldName: string,
  arguments_: readonly ArgumentNode[],
): { readonly baseCost: number; readonly multiplier: number } {
  if (UNBOUNDED_SYNC_FIELDS.has(fieldName)) {
    return { baseCost: 1_000, multiplier: 1 };
  }

  if (BATCH_FIELDS.has(fieldName)) {
    return { baseCost: 250, multiplier: 1 };
  }

  if (EXPENSIVE_MUTATION_FIELDS.has(fieldName)) {
    return { baseCost: 100, multiplier: 1 };
  }

  if (fieldName === 'discoverBoard') {
    return { baseCost: 10, multiplier: 1 };
  }

  if (!LIST_FIELDS.has(fieldName)) {
    return { baseCost: 1, multiplier: 1 };
  }

  const directLimit = arguments_.find(
    ({ name }) => name.value === 'limit' || name.value === 'first',
  )?.value;
  const input = arguments_.find(({ name }) => name.value === 'input')?.value;
  const inputLimit =
    input?.kind === Kind.OBJECT
      ? input.fields.find(({ name }) => name.value === 'limit')?.value
      : undefined;
  const value = directLimit ?? inputLimit;

  if (value === undefined) {
    return { baseCost: 1, multiplier: DEFAULT_LIST_MULTIPLIER };
  }

  if (value.kind === Kind.INT) {
    const parsed = Number(value.value);

    if (Number.isSafeInteger(parsed)) {
      return {
        baseCost: 1,
        multiplier: Math.max(1, Math.min(MAX_LIST_MULTIPLIER, parsed)),
      };
    }
  }

  return { baseCost: 1, multiplier: MAX_LIST_MULTIPLIER };
}

function calculateSelectionCost(
  selectionSet: SelectionSetNode,
  fragments: ReadonlyMap<string, SelectionSetNode>,
  fragmentStack: ReadonlySet<string>,
): GraphQLQueryCost {
  let complexity = 0;
  let depth = 0;

  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      const child = selection.selectionSet
        ? calculateSelectionCost(selection.selectionSet, fragments, fragmentStack)
        : { complexity: 0, depth: 0 };
      const cost = fieldCost(selection.name.value, selection.arguments ?? []);

      complexity += cost.baseCost + child.complexity * cost.multiplier;
      depth = Math.max(depth, 1 + child.depth);
      continue;
    }

    if (selection.kind === Kind.INLINE_FRAGMENT) {
      const child = calculateSelectionCost(selection.selectionSet, fragments, fragmentStack);

      complexity += child.complexity;
      depth = Math.max(depth, child.depth);
      continue;
    }

    const fragmentName = selection.name.value;
    const fragment = fragments.get(fragmentName);

    if (fragment === undefined || fragmentStack.has(fragmentName)) {
      continue;
    }

    const nextStack = new Set(fragmentStack);

    nextStack.add(fragmentName);
    const child = calculateSelectionCost(fragment, fragments, nextStack);

    complexity += child.complexity;
    depth = Math.max(depth, child.depth);
  }

  return { complexity, depth };
}

export function estimateGraphQLQueryCost(document: DocumentNode): GraphQLQueryCost {
  const fragments = new Map<string, SelectionSetNode>();

  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(definition.name.value, definition.selectionSet);
    }
  }

  let complexity = 0;
  let depth = 0;

  for (const definition of document.definitions) {
    if (definition.kind !== Kind.OPERATION_DEFINITION) {
      continue;
    }

    const cost = calculateSelectionCost(definition.selectionSet, fragments, new Set());

    complexity = Math.max(complexity, cost.complexity);
    depth = Math.max(depth, cost.depth);
  }

  return { complexity, depth };
}

export function createGraphQLCostValidationRule(): ValidationRule {
  return (context) => ({
    Document(node) {
      const { complexity, depth } = estimateGraphQLQueryCost(node);

      if (depth > MAX_QUERY_DEPTH) {
        context.reportError(
          new GraphQLError(`Query depth ${depth} exceeds the maximum of ${MAX_QUERY_DEPTH}`, {
            nodes: node,
            extensions: { code: 'QUERY_TOO_DEEP', maxDepth: MAX_QUERY_DEPTH },
          }),
        );
      }

      if (complexity > MAX_QUERY_COMPLEXITY) {
        context.reportError(
          new GraphQLError(
            `Query complexity ${complexity} exceeds the maximum of ${MAX_QUERY_COMPLEXITY}`,
            {
              nodes: node,
              extensions: { code: 'QUERY_TOO_COMPLEX', maxComplexity: MAX_QUERY_COMPLEXITY },
            },
          ),
        );
      }
    },
  });
}
