import type { FastifyReply, FastifyRequest } from 'fastify';
import { createSchema, createYoga } from 'graphql-yoga';
import { GraphQLError, GraphQLScalarType, valueFromASTUntyped } from 'graphql';
import type { ValidationRule } from 'graphql';

import { typeDefs } from './graphql/schema.ts';
import type { BoardStatus } from '@relay/discovery';
import type { ATSProvider } from '@relay/domain';
import type { JobSearchFilter, SyncRunStatus } from '@relay/ingestion';
import type { RelayEventType } from '@relay/events';
import type { RelayApplication } from '@relay/application';
import { createRequestSignal, isNullish, pageResponse } from './shared/index.ts';
import { requireWebhooks } from './graphql/context.ts';
import { createGraphQLCostValidationRule } from './graphql/complexity.ts';
import type { GraphQLContext } from './graphql/context.ts';
import type { DiscoveryCandidateInput, DiscoveryMetadataInput } from './graphql/validation.ts';
import {
  assertBatchSize,
  normalizeCandidate,
  normalizeLimit,
  normalizeOffset,
  normalizeMetadata,
  validateHttpUrl,
  validateJobSearchInput,
  validateNonBlankString,
  validateWebhookInput,
  validateWebhookUpdate,
} from './graphql/validation.ts';

type GraphQLServerContext = {
  readonly req: FastifyRequest;
  readonly reply: FastifyReply;
};

interface PaginationArgs {
  readonly limit?: number | null;
  readonly offset?: number | null;
}

interface SourceFilterArgs extends PaginationArgs {
  readonly provider?: ATSProvider | null;
}

interface BoardFilterArgs extends PaginationArgs {
  readonly provider?: ATSProvider | null;
  readonly status?: BoardStatus | null;
}

interface JobFilterArgs extends PaginationArgs {
  readonly provider?: ATSProvider | null;
  readonly boardId?: string | null;
}

interface JobSearchArgs {
  readonly input: unknown;
}

interface SyncRunFilterArgs extends JobFilterArgs {
  readonly status?: SyncRunStatus | null;
}

interface DiscoverBoardArgs {
  readonly url: string;
  readonly metadata?: DiscoveryMetadataInput;
}

interface DiscoverBoardsArgs {
  readonly urls: readonly string[];
  readonly metadata?: DiscoveryMetadataInput;
}

interface ImportBoardsArgs {
  readonly candidates: readonly DiscoveryCandidateInput[];
}

interface BoardKeyArgs {
  readonly provider: ATSProvider;
  readonly boardId: string;
}

interface SyncRunArgs {
  readonly runId: string;
}

interface WebhookArgs {
  readonly id: string;
}

type WebhookListArgs = PaginationArgs;

interface CreateWebhookArgs {
  readonly input: {
    readonly url: string;
    readonly description?: string | null;
    readonly eventTypes: readonly RelayEventType[];
    readonly enabled?: boolean | null;
  };
}

interface UpdateWebhookArgs {
  readonly id: string;
  readonly input: {
    readonly url?: string | null;
    readonly description?: string | null;
    readonly eventTypes?: readonly RelayEventType[] | null;
    readonly enabled?: boolean | null;
  };
}

interface WebhookDeliveryListArgs extends PaginationArgs {
  readonly id: string;
}

interface WebhookDeliveryAttemptListArgs extends PaginationArgs {
  readonly subscriptionId: string;
  readonly deliveryId: string;
}

export function createGraphQLHandler(
  application: RelayApplication,
  recordSyncOutcome?: (status: 'succeeded' | 'failed' | 'cancelled') => void,
  recordSyncDuration?: (
    operation: 'single' | 'batch',
    status: 'succeeded' | 'failed' | 'cancelled' | 'completed',
    durationMilliseconds: number,
  ) => void,
) {
  const schema = createSchema<GraphQLServerContext & GraphQLContext>({
    typeDefs,
    resolvers: {
      JSON: new GraphQLScalarType({
        name: 'JSON',
        serialize: (value: unknown) => value,
        parseValue: (value: unknown) => value,
        parseLiteral: (ast) => valueFromASTUntyped(ast),
      }),
      RelayEventType: {
        JOB_CREATED: 'job.created',
        JOB_UPDATED: 'job.updated',
        BOARD_VERIFIED: 'board.verified',
        BOARD_DEACTIVATED: 'board.deactivated',
        SYNC_COMPLETED: 'sync.completed',
        SYNC_FAILED: 'sync.failed',
        SYNC_CANCELLED: 'sync.cancelled',
      },
      Query: {
        health: () => ({ status: 'ok' }),
        board: (_parent: unknown, args: BoardKeyArgs, context: GraphQLContext) =>
          context.application.boards.getBoard(
            args.provider,
            validateNonBlankString(args.boardId, 'boardId'),
          ),
        boards: async (_parent: unknown, args: BoardFilterArgs, context: GraphQLContext) => {
          const limit = normalizeLimit(args.limit);
          const offset = normalizeOffset(args.offset);
          const rows = await context.application.boards.listBoards({
            ...(isNullish(args.provider) ? {} : { provider: args.provider }),
            ...(isNullish(args.status) ? {} : { status: args.status }),
            limit: limit + 1,
            offset,
          });

          return pageResponse(rows, limit, offset);
        },
        sources: async (_parent: unknown, args: SourceFilterArgs, context: GraphQLContext) => {
          const limit = normalizeLimit(args.limit);
          const offset = normalizeOffset(args.offset);
          const rows = await context.application.boards.listSources({
            ...(isNullish(args.provider) ? {} : { provider: args.provider }),
            limit: limit + 1,
            offset,
          });

          return pageResponse(rows, limit, offset);
        },
        jobs: async (_parent: unknown, args: JobFilterArgs, context: GraphQLContext) => {
          const limit = normalizeLimit(args.limit);
          const offset = normalizeOffset(args.offset);
          const rows = await context.application.jobs.listJobs({
            ...(isNullish(args.provider) ? {} : { provider: args.provider }),
            ...(isNullish(args.boardId) ? {} : { boardId: args.boardId }),
            limit: limit + 1,
            offset,
          });

          return pageResponse(rows, limit, offset);
        },
        searchJobs: async (_parent: unknown, args: JobSearchArgs, context: GraphQLContext) => {
          const filter = validateJobSearchInput(args.input);
          const searchFilter: JobSearchFilter = {
            query: filter.query,
            ...(isNullish(filter.provider) ? {} : { provider: filter.provider }),
            ...(isNullish(filter.boardId) ? {} : { boardId: filter.boardId }),
            ...(isNullish(filter.employmentTypes)
              ? {}
              : { employmentTypes: filter.employmentTypes }),
            ...(isNullish(filter.countryCodes) ? {} : { countryCodes: filter.countryCodes }),
            ...(isNullish(filter.workplaceTypes) ? {} : { workplaceTypes: filter.workplaceTypes }),
            ...(isNullish(filter.publishedAfter) ? {} : { publishedAfter: filter.publishedAfter }),
            ...(isNullish(filter.publishedBefore)
              ? {}
              : { publishedBefore: filter.publishedBefore }),
            limit: filter.limit,
            ...(isNullish(filter.cursor) ? {} : { cursor: filter.cursor }),
          };

          try {
            const result = await context.application.jobs.searchJobsPage(searchFilter);

            return {
              data: result.jobs,
              page: {
                limit: filter.limit,
                hasMore: result.nextCursor !== undefined,
                ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
              },
            };
          } catch (error) {
            if (error instanceof RangeError || error instanceof TypeError) {
              throw new GraphQLError('Search cursor or input is invalid', {
                extensions: { code: 'BAD_USER_INPUT' },
              });
            }

            throw error;
          }
        },
        syncRun: (_parent: unknown, args: SyncRunArgs, context: GraphQLContext) =>
          context.application.jobs.getSyncRun(validateNonBlankString(args.runId, 'runId')),
        syncRuns: async (_parent: unknown, args: SyncRunFilterArgs, context: GraphQLContext) => {
          const limit = normalizeLimit(args.limit);
          const offset = normalizeOffset(args.offset);
          const rows = await context.application.jobs.listSyncRuns({
            ...(isNullish(args.provider) ? {} : { provider: args.provider }),
            ...(isNullish(args.boardId) ? {} : { boardId: args.boardId }),
            ...(isNullish(args.status) ? {} : { status: args.status }),
            limit: limit + 1,
            offset,
          });

          return pageResponse(rows, limit, offset);
        },
        webhook: (_parent: unknown, args: WebhookArgs, context: GraphQLContext) =>
          requireWebhooks(context).get(validateNonBlankString(args.id, 'id')),
        webhooks: async (_parent: unknown, args: WebhookListArgs, context: GraphQLContext) => {
          const limit = normalizeLimit(args.limit);
          const offset = normalizeOffset(args.offset);
          const rows = await requireWebhooks(context).list(limit + 1, offset);

          return pageResponse(rows, limit, offset);
        },
        webhookDeliveries: async (
          _parent: unknown,
          args: WebhookDeliveryListArgs,
          context: GraphQLContext,
        ) => {
          const limit = normalizeLimit(args.limit);
          const offset = normalizeOffset(args.offset);
          const id = validateNonBlankString(args.id, 'id');
          const webhooks = requireWebhooks(context);
          const subscription = await webhooks.get(id);

          if (subscription === undefined) {
            throw new GraphQLError('Webhook subscription was not found', {
              extensions: { code: 'WEBHOOK_NOT_FOUND' },
            });
          }

          const rows = await webhooks.listDeliveries(id, limit + 1, offset);

          return pageResponse(rows, limit, offset);
        },
        webhookDeliveryAttempts: async (
          _parent: unknown,
          args: WebhookDeliveryAttemptListArgs,
          context: GraphQLContext,
        ) => {
          const limit = normalizeLimit(args.limit);
          const offset = normalizeOffset(args.offset);
          const subscriptionId = validateNonBlankString(args.subscriptionId, 'subscriptionId');
          const deliveryId = validateNonBlankString(args.deliveryId, 'deliveryId');
          const webhooks = requireWebhooks(context);
          const subscription = await webhooks.get(subscriptionId);

          if (subscription === undefined) {
            throw new GraphQLError('Webhook subscription was not found', {
              extensions: { code: 'WEBHOOK_NOT_FOUND' },
            });
          }

          const rows = await webhooks.listAttempts(subscriptionId, deliveryId, limit + 1, offset);

          return pageResponse(rows, limit, offset);
        },
      },
      Mutation: {
        discoverBoard: async (_parent: unknown, args: DiscoverBoardArgs, context: GraphQLContext) =>
          context.application.boards.discoverUrl(
            validateHttpUrl(args.url),
            normalizeMetadata(args.metadata),
          ),
        discoverBoards: async (
          _parent: unknown,
          args: DiscoverBoardsArgs,
          context: GraphQLContext,
        ) => {
          assertBatchSize(args.urls.length, 'urls');

          return context.application.boards.discoverMany(
            args.urls.map(validateHttpUrl),
            normalizeMetadata(args.metadata),
          );
        },
        importBoards: async (_parent: unknown, args: ImportBoardsArgs, context: GraphQLContext) => {
          assertBatchSize(args.candidates.length, 'candidates');

          return context.application.boards.importCandidates(
            args.candidates.map(normalizeCandidate),
          );
        },
        verifyBoard: async (_parent: unknown, args: BoardKeyArgs, context: GraphQLContext) => {
          const boardId = validateNonBlankString(args.boardId, 'boardId');
          const board = await context.application.boards.getBoard(args.provider, boardId);

          if (board === undefined) {
            throw new GraphQLError('Board was not found', {
              extensions: { code: 'BOARD_NOT_FOUND' },
            });
          }

          return context.application.boards.verifyBoard(args.provider, boardId, {
            signal: context.signal,
            requestId: context.requestId,
          });
        },
        syncBoard: async (_parent: unknown, args: BoardKeyArgs, context: GraphQLContext) => {
          const boardId = validateNonBlankString(args.boardId, 'boardId');
          const board = await context.application.boards.getBoard(args.provider, boardId);

          if (board === undefined) {
            throw new GraphQLError('Board was not found', {
              extensions: { code: 'BOARD_NOT_FOUND' },
            });
          }

          const startedAt = performance.now();
          const result = await context.application.jobs.syncBoard(
            { provider: args.provider, boardId },
            context.signal,
          );

          recordSyncOutcome?.(result.status);
          recordSyncDuration?.('single', result.status, performance.now() - startedAt);

          return result;
        },
        syncVerifiedBoards: async (
          _parent: unknown,
          _args: Record<string, never>,
          context: GraphQLContext,
        ) => {
          const startedAt = performance.now();
          const results = await context.application.jobs.syncVerifiedBoards(context.signal);

          for (const result of results) {
            recordSyncOutcome?.(result.status);
          }

          recordSyncDuration?.('batch', 'completed', performance.now() - startedAt);

          return results;
        },
        createWebhook: async (
          _parent: unknown,
          args: CreateWebhookArgs,
          context: GraphQLContext,
        ) => {
          const input = validateWebhookInput({
            url: validateHttpUrl(args.input.url),
            ...(isNullish(args.input.description) ? {} : { description: args.input.description }),
            eventTypes: args.input.eventTypes,
            ...(isNullish(args.input.enabled) ? {} : { enabled: args.input.enabled }),
          });
          const created = await requireWebhooks(context).create(input);
          const { secret, ...subscription } = created;

          return { secret, subscription };
        },
        updateWebhook: async (
          _parent: unknown,
          args: UpdateWebhookArgs,
          context: GraphQLContext,
        ) => {
          const input = validateWebhookUpdate({
            ...(isNullish(args.input.url) ? {} : { url: validateHttpUrl(args.input.url) }),
            ...(args.input.description === undefined
              ? {}
              : { description: args.input.description }),
            ...(isNullish(args.input.eventTypes) ? {} : { eventTypes: args.input.eventTypes }),
            ...(isNullish(args.input.enabled) ? {} : { enabled: args.input.enabled }),
          });
          const updated = await requireWebhooks(context).update(
            validateNonBlankString(args.id, 'id'),
            input,
          );

          if (updated === undefined) {
            throw new GraphQLError('Webhook subscription was not found', {
              extensions: { code: 'WEBHOOK_NOT_FOUND' },
            });
          }

          return updated;
        },
        revokeWebhook: async (_parent: unknown, args: WebhookArgs, context: GraphQLContext) => {
          const revoked = await requireWebhooks(context).revoke(
            validateNonBlankString(args.id, 'id'),
          );

          if (!revoked) {
            throw new GraphQLError('Webhook subscription was not found', {
              extensions: { code: 'WEBHOOK_NOT_FOUND' },
            });
          }

          return true;
        },
      },
    },
  });

  return createYoga<GraphQLServerContext, GraphQLContext>({
    schema,
    graphqlEndpoint: '/graphql',
    plugins: [
      {
        onValidate({ addValidationRule }: { addValidationRule: (rule: ValidationRule) => void }) {
          addValidationRule(createGraphQLCostValidationRule());
        },
      },
    ],
    graphiql: process.env.NODE_ENV !== 'production',
    context: ({ req, reply }) => ({
      application,
      signal: createRequestSignal(req, reply),
      requestId: req.id,
    }),
  });
}
