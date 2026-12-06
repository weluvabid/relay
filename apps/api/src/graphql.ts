import type { FastifyReply, FastifyRequest } from 'fastify';
import { createSchema, createYoga } from 'graphql-yoga';
import { GraphQLError } from 'graphql';
import type { BoardStatus, DiscoveryCandidate, DiscoveryMetadata } from '@relay/discovery';
import { HttpUrlSchema, NonBlankStringSchema } from '@relay/domain';
import type { ATSProvider } from '@relay/domain';
import type { SyncRunStatus } from '@relay/ingestion';
import type { RelayApplication } from '@relay/application';

type GraphQLServerContext = {
  readonly req: FastifyRequest;
  readonly reply: FastifyReply;
};

type GraphQLContext = {
  readonly application: RelayApplication;
  readonly signal: AbortSignal;
  readonly requestId: string;
};

interface PaginationArgs {
  readonly limit?: number | null;
  readonly offset?: number | null;
}

interface BoardFilterArgs extends PaginationArgs {
  readonly provider?: ATSProvider | null;
  readonly status?: BoardStatus | null;
}

interface JobFilterArgs extends PaginationArgs {
  readonly provider?: ATSProvider | null;
  readonly boardId?: string | null;
}

interface SyncRunFilterArgs extends JobFilterArgs {
  readonly status?: SyncRunStatus | null;
}

interface DiscoveryMetadataInput {
  readonly companyName?: string | null;
  readonly companyWebsite?: string | null;
}

interface DiscoverBoardArgs {
  readonly url: string;
  readonly metadata?: DiscoveryMetadataInput | null;
}

interface DiscoverBoardsArgs {
  readonly urls: readonly string[];
  readonly metadata?: DiscoveryMetadataInput | null;
}

interface ImportBoardsArgs {
  readonly candidates: readonly DiscoveryCandidateInput[];
}

interface DiscoveryCandidateInput {
  readonly provider: ATSProvider;
  readonly boardId: string;
  readonly sourceUrl: string;
  readonly careerSiteUrl?: string | null;
  readonly companyName?: string | null;
  readonly companyWebsite?: string | null;
  readonly source: 'manual' | 'seed' | 'crawl' | 'import';
  readonly discoveredAt: string;
}

interface BoardKeyArgs {
  readonly provider: ATSProvider;
  readonly boardId: string;
}

interface SyncRunArgs {
  readonly runId: string;
}

const typeDefs = /* GraphQL */ `
  enum ATSProvider {
    ashby
    greenhouse
    lever
    workday
    smartrecruiters
    workable
    recruitee
    teamtailor
    pinpoint
  }

  enum BoardStatus {
    candidate
    verified
    inactive
    quarantined
  }

  enum DiscoverySource {
    manual
    seed
    crawl
    import
  }

  enum SyncBoardStatus {
    succeeded
    failed
    cancelled
  }

  enum SyncRunStatus {
    running
    succeeded
    failed
    cancelled
  }

  enum SyncFailureCode {
    ABORTED
    AUTH_REQUIRED
    BOARD_NOT_FOUND
    INVALID_PAGE
    INVALID_RESPONSE
    PAGE_LIMIT_EXCEEDED
    RATE_LIMITED
    SYNC_ALREADY_RUNNING
    SYNC_NOT_ALLOWED
    UNEXPECTED
    UNSUPPORTED_OPERATION
    UPSTREAM_TIMEOUT
    UPSTREAM_UNAVAILABLE
  }

  enum EmploymentType {
    FULL_TIME
    PART_TIME
    CONTRACT
    TEMPORARY
    INTERNSHIP
    OTHER
    UNKNOWN
  }

  enum WorkplaceType {
    REMOTE
    HYBRID
    ONSITE
    UNSPECIFIED
  }

  enum CompensationInterval {
    HOUR
    DAY
    WEEK
    MONTH
    YEAR
    UNKNOWN
  }

  type Health {
    status: String!
  }

  type Board {
    provider: ATSProvider!
    boardId: String!
    careerSiteUrl: String
    companyName: String
    companyWebsite: String
    source: DiscoverySource!
    sourceUrls: [String!]!
    status: BoardStatus!
    createdAt: String!
    updatedAt: String!
    lastCheckedAt: String
    lastVerifiedAt: String
    lastSuccessfulSyncAt: String
    lastVerificationStatus: String
    lastFailureMessage: String
    verificationFailures: Int!
    consecutiveNotFound: Int!
    jobCount: Int
  }

  type PageInfo {
    limit: Int!
    offset: Int!
    hasMore: Boolean!
  }

  type BoardPage {
    data: [Board!]!
    page: PageInfo!
  }

  type JobLocation {
    name: String
    city: String
    region: String
    countryCode: String
    workplaceType: WorkplaceType!
  }

  type Compensation {
    currency: String!
    minAmount: Float
    maxAmount: Float
    interval: CompensationInterval!
  }

  type ExternalReference {
    provider: ATSProvider!
    boardId: String!
    externalId: String!
    canonicalUrl: String!
  }

  type Job {
    source: ExternalReference!
    title: String!
    description: String
    department: String
    team: String
    employmentType: EmploymentType!
    locations: [JobLocation!]!
    compensation: Compensation
    publishedAt: String
    updatedAt: String
    applicationUrl: String!
  }

  type JobPage {
    data: [Job!]!
    page: PageInfo!
  }

  type SyncFailure {
    code: SyncFailureCode!
    message: String!
    retryable: Boolean!
  }

  type SyncRun {
    id: String!
    provider: ATSProvider!
    boardId: String!
    status: SyncRunStatus!
    startedAt: String!
    updatedAt: String!
    completedAt: String
    pagesFetched: Int!
    jobsFetched: Int!
    uniqueJobsFetched: Int!
    nextCursor: String
    failure: SyncFailure
  }

  type SyncRunPage {
    data: [SyncRun!]!
    page: PageInfo!
  }

  type SyncBoardResult {
    provider: ATSProvider!
    boardId: String!
    status: SyncBoardStatus!
    run: SyncRun
    failure: SyncFailure
    warning: String
  }

  input DiscoveryMetadataInput {
    companyName: String
    companyWebsite: String
  }

  input DiscoveryCandidateInput {
    provider: ATSProvider!
    boardId: String!
    sourceUrl: String!
    careerSiteUrl: String
    companyName: String
    companyWebsite: String
    source: DiscoverySource!
    discoveredAt: String!
  }

  type Query {
    health: Health!
    board(provider: ATSProvider!, boardId: String!): Board
    boards(provider: ATSProvider, status: BoardStatus, limit: Int = 50, offset: Int = 0): BoardPage!
    jobs(provider: ATSProvider, boardId: String, limit: Int = 50, offset: Int = 0): JobPage!
    syncRun(runId: String!): SyncRun
    syncRuns(
      provider: ATSProvider
      boardId: String
      status: SyncRunStatus
      limit: Int = 50
      offset: Int = 0
    ): SyncRunPage!
  }

  type Mutation {
    discoverBoard(url: String!, metadata: DiscoveryMetadataInput): Board
    discoverBoards(urls: [String!]!, metadata: DiscoveryMetadataInput): [Board!]!
    importBoards(candidates: [DiscoveryCandidateInput!]!): [Board!]!
    verifyBoard(provider: ATSProvider!, boardId: String!): Board!
    syncBoard(provider: ATSProvider!, boardId: String!): SyncBoardResult!
    syncVerifiedBoards: [SyncBoardResult!]!
  }
`;

export function createGraphQLHandler(application: RelayApplication) {
  const schema = createSchema<GraphQLServerContext & GraphQLContext>({
    typeDefs,
    resolvers: {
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

          return context.application.jobs.syncBoard(
            { provider: args.provider, boardId },
            context.signal,
          );
        },
        syncVerifiedBoards: (
          _parent: unknown,
          _args: Record<string, never>,
          context: GraphQLContext,
        ) => context.application.jobs.syncVerifiedBoards(context.signal),
      },
    },
  });

  return createYoga<GraphQLServerContext, GraphQLContext>({
    schema,
    graphqlEndpoint: '/graphql',
    graphiql: process.env.NODE_ENV !== 'production',
    context: ({ req, reply }) => ({
      application,
      signal: createRequestSignal(req, reply),
      requestId: req.id,
    }),
  });
}

function isNullish(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

function assertBatchSize(size: number, field: string): void {
  if (size < 1 || size > 250) {
    throw new GraphQLError(`${field} must contain between 1 and 250 items`, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
}

function normalizeMetadata(metadata?: DiscoveryMetadataInput | null): DiscoveryMetadata {
  if (isNullish(metadata)) {
    return {};
  }

  return {
    ...(isNullish(metadata.companyName)
      ? {}
      : { companyName: validateNonBlankString(metadata.companyName, 'companyName') }),
    ...(isNullish(metadata.companyWebsite)
      ? {}
      : { companyWebsite: validateHttpUrl(metadata.companyWebsite) }),
  };
}

function validateHttpUrl(value: string): string {
  const result = HttpUrlSchema.safeParse(value);

  if (!result.success) {
    throw new GraphQLError('A valid HTTP URL is required', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }

  return result.data;
}

function validateNonBlankString(value: string, field: string): string {
  const result = NonBlankStringSchema.safeParse(value);

  if (!result.success) {
    throw new GraphQLError(`${field} must not be blank`, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }

  return result.data;
}

function normalizeCandidate(candidate: DiscoveryCandidateInput): DiscoveryCandidate {
  return {
    provider: candidate.provider,
    boardId: candidate.boardId,
    sourceUrl: candidate.sourceUrl,
    ...(isNullish(candidate.careerSiteUrl) ? {} : { careerSiteUrl: candidate.careerSiteUrl }),
    ...(isNullish(candidate.companyName) ? {} : { companyName: candidate.companyName }),
    ...(isNullish(candidate.companyWebsite) ? {} : { companyWebsite: candidate.companyWebsite }),
    source: candidate.source,
    discoveredAt: candidate.discoveredAt,
  };
}

function normalizeLimit(value?: number | null): number {
  if (isNullish(value)) {
    return 50;
  }

  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new GraphQLError('limit must be an integer between 1 and 100', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }

  return value;
}

function normalizeOffset(value?: number | null): number {
  if (isNullish(value)) {
    return 0;
  }

  if (!Number.isInteger(value) || value < 0 || value > 1_000_000) {
    throw new GraphQLError('offset must be a non-negative integer no greater than 1000000', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }

  return value;
}

function pageResponse<T>(
  rows: readonly T[],
  limit: number,
  offset: number,
): {
  readonly data: readonly T[];
  readonly page: {
    readonly limit: number;
    readonly offset: number;
    readonly hasMore: boolean;
  };
} {
  return {
    data: rows.slice(0, limit),
    page: {
      limit,
      offset,
      hasMore: rows.length > limit,
    },
  };
}

function createRequestSignal(request: FastifyRequest, reply: FastifyReply): AbortSignal {
  const controller = new AbortController();

  const abort = () => controller.abort();
  const onClose = () => {
    if (!reply.raw.writableEnded) {
      abort();
    }
  };
  const cleanup = () => {
    request.raw.off('aborted', abort);
    reply.raw.off('close', onClose);
    reply.raw.off('finish', cleanup);
  };

  request.raw.once('aborted', abort);
  reply.raw.once('close', onClose);
  reply.raw.once('finish', cleanup);

  return controller.signal;
}
