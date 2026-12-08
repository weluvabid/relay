import type { FastifyInstance } from 'fastify';
import type { RelayApplication } from '@relay/application';
import { createRequestSignal, pageResponse } from './shared/index.ts';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';

import { ApiHttpError } from './errors.ts';
import type { ApiMetrics } from './metrics.ts';
import {
  BoardListQuerySchema,
  BoardListResponseSchema,
  BoardParamsSchema,
  BoardRecordResponseSchema,
  BoardVerificationAttemptListQuerySchema,
  BoardVerificationAttemptListResponseSchema,
  DiscoverBodySchema,
  DiscoverManyBodySchema,
  HealthResponseSchema,
  ImportCandidatesBodySchema,
  JobListQuerySchema,
  JobListResponseSchema,
  JobSearchQuerySchema,
  JobSearchResponseSchema,
  RunParamsSchema,
  SyncBoardResultSchema,
  SyncBoardResultsResponseSchema,
  SyncRunListQuerySchema,
  SyncRunListResponseSchema,
  SyncRunResponseSchema,
  SourceListQuerySchema,
  SourceListResponseSchema,
} from './schemas.ts';

type ApiServer = FastifyInstance;

export function registerApiRoutes(
  server: ApiServer,
  application: RelayApplication,
  metrics?: ApiMetrics,
): void {
  const api = server.withTypeProvider<ZodTypeProvider>();

  api.get(
    '/health',
    {
      schema: { response: { 200: HealthResponseSchema } },
      config: { pressureHandler: () => undefined },
    },
    async () => ({
      status: 'ok' as const,
    }),
  );

  api.post(
    '/v1/boards/discover',
    {
      schema: {
        body: DiscoverBodySchema,
        response: { 201: BoardRecordResponseSchema },
      },
    },
    async (request, reply) => {
      const board = await application.boards.discoverUrl(
        request.body.url,
        normalizeDiscoveryMetadata(request.body.metadata),
      );

      if (board === undefined) {
        throw new ApiHttpError(
          422,
          'UNSUPPORTED_BOARD_URL',
          'The URL does not match a supported ATS career board',
        );
      }

      return reply.code(201).send(board);
    },
  );

  api.post(
    '/v1/boards/discover/batch',
    {
      schema: {
        body: DiscoverManyBodySchema,
        response: { 200: BoardListResponseSchema },
      },
    },
    async (request) => {
      const boards = await application.boards.discoverMany(
        request.body.urls,
        normalizeDiscoveryMetadata(request.body.metadata),
      );

      return pageResponse(boards, request.body.urls.length, 0);
    },
  );

  api.post(
    '/v1/boards/import',
    {
      schema: {
        body: ImportCandidatesBodySchema,
        response: { 201: BoardListResponseSchema },
      },
    },
    async (request, reply) => {
      const boards = await application.boards.importCandidates(request.body.candidates);

      return reply.code(201).send(pageResponse(boards, boards.length, 0));
    },
  );

  api.get(
    '/v1/boards',
    {
      schema: {
        querystring: BoardListQuerySchema,
        response: { 200: BoardListResponseSchema },
      },
    },
    async (request) => {
      const { limit, offset, provider, status } = request.query;
      const boards = await application.boards.listBoards({
        ...(provider === undefined ? {} : { provider }),
        ...(status === undefined ? {} : { status }),
        limit: limit + 1,
        offset,
      });

      return pageResponse(boards, limit, offset);
    },
  );

  api.get(
    '/v1/sources',
    {
      schema: {
        querystring: SourceListQuerySchema,
        response: { 200: SourceListResponseSchema },
      },
    },
    async (request) => {
      const { limit, offset, provider } = request.query;
      const sources = await application.boards.listSources({
        ...(provider === undefined ? {} : { provider }),
        limit: limit + 1,
        offset,
      });

      return pageResponse(sources, limit, offset);
    },
  );

  api.get(
    '/v1/boards/:provider/:boardId/verifications',
    {
      schema: {
        params: BoardParamsSchema,
        querystring: BoardVerificationAttemptListQuerySchema,
        response: { 200: BoardVerificationAttemptListResponseSchema },
      },
    },
    async (request) => {
      const { provider, boardId } = request.params;
      const { limit, offset } = request.query;
      const attempts = await application.boards.listVerificationAttempts(provider, boardId, {
        limit: limit + 1,
        offset,
      });

      return pageResponse(attempts, limit, offset);
    },
  );

  api.get(
    '/v1/boards/:provider/:boardId',
    {
      schema: {
        params: BoardParamsSchema,
        response: { 200: BoardRecordResponseSchema },
      },
    },
    async (request) => {
      const board = await application.boards.getBoard(
        request.params.provider,
        request.params.boardId,
      );

      if (board === undefined) {
        throw new ApiHttpError(404, 'BOARD_NOT_FOUND', 'Board was not found');
      }

      return board;
    },
  );

  api.post(
    '/v1/boards/:provider/:boardId/verify',
    {
      schema: {
        params: BoardParamsSchema,
        response: { 200: BoardRecordResponseSchema },
      },
    },
    async (request, reply) => {
      const { provider, boardId } = request.params;
      const existing = await application.boards.getBoard(provider, boardId);

      if (existing === undefined) {
        throw new ApiHttpError(404, 'BOARD_NOT_FOUND', 'Board was not found');
      }

      return application.boards.verifyBoard(provider, boardId, {
        signal: createRequestSignal(request, reply),
        requestId: request.id,
      });
    },
  );

  api.post(
    '/v1/boards/:provider/:boardId/sync',
    {
      schema: {
        params: BoardParamsSchema,
        response: { 200: SyncBoardResultSchema },
      },
    },
    async (request, reply) => {
      const { provider, boardId } = request.params;
      const board = await application.boards.getBoard(provider, boardId);

      if (board === undefined) {
        throw new ApiHttpError(404, 'BOARD_NOT_FOUND', 'Board was not found');
      }

      const startedAt = performance.now();
      const result = await application.jobs.syncBoard(
        { provider, boardId },
        createRequestSignal(request, reply),
      );

      metrics?.recordSyncOutcome(result.status);
      metrics?.recordSyncDuration('single', result.status, performance.now() - startedAt);

      return result;
    },
  );

  api.post(
    '/v1/sync/verified',
    { schema: { response: { 200: SyncBoardResultsResponseSchema } } },
    async (request, reply) => {
      const startedAt = performance.now();
      const results = await application.jobs.syncVerifiedBoards(
        createRequestSignal(request, reply),
      );

      for (const result of results) {
        metrics?.recordSyncOutcome(result.status);
      }

      metrics?.recordSyncDuration('batch', 'completed', performance.now() - startedAt);

      return Array.from(results);
    },
  );

  api.get(
    '/v1/sync-runs',
    {
      schema: {
        querystring: SyncRunListQuerySchema,
        response: { 200: SyncRunListResponseSchema },
      },
    },
    async (request) => {
      const { limit, offset, provider, boardId, status } = request.query;
      const runs = await application.jobs.listSyncRuns({
        ...(provider === undefined ? {} : { provider }),
        ...(boardId === undefined ? {} : { boardId }),
        ...(status === undefined ? {} : { status }),
        limit: limit + 1,
        offset,
      });

      return pageResponse(runs, limit, offset);
    },
  );

  api.get(
    '/v1/sync-runs/:runId',
    {
      schema: {
        params: RunParamsSchema,
        response: { 200: SyncRunResponseSchema },
      },
    },
    async (request) => {
      const run = await application.jobs.getSyncRun(request.params.runId);

      if (run === undefined) {
        throw new ApiHttpError(404, 'SYNC_RUN_NOT_FOUND', 'Sync run was not found');
      }

      return run;
    },
  );

  api.get(
    '/v1/jobs',
    {
      schema: {
        querystring: JobListQuerySchema,
        response: { 200: JobListResponseSchema },
      },
    },
    async (request) => {
      const { limit, offset, provider, boardId } = request.query;
      const jobs = await application.jobs.listJobs({
        ...(provider === undefined ? {} : { provider }),
        ...(boardId === undefined ? {} : { boardId }),
        limit: limit + 1,
        offset,
      });

      return pageResponse(jobs, limit, offset);
    },
  );

  api.get(
    '/v1/jobs/search',
    {
      schema: {
        querystring: JobSearchQuerySchema,
        response: { 200: JobSearchResponseSchema },
      },
    },
    async (request) => {
      const {
        query,
        limit,
        cursor,
        provider,
        boardId,
        employmentTypes,
        countryCodes,
        workplaceTypes,
        publishedAfter,
        publishedBefore,
      } = request.query;

      try {
        const page = await application.jobs.searchJobsPage({
          query,
          limit,
          ...(cursor === undefined ? {} : { cursor }),
          ...(provider === undefined ? {} : { provider }),
          ...(boardId === undefined ? {} : { boardId }),
          ...(employmentTypes === undefined ? {} : { employmentTypes }),
          ...(countryCodes === undefined ? {} : { countryCodes }),
          ...(workplaceTypes === undefined ? {} : { workplaceTypes }),
          ...(publishedAfter === undefined ? {} : { publishedAfter }),
          ...(publishedBefore === undefined ? {} : { publishedBefore }),
        });

        return {
          data: page.jobs,
          page: {
            limit,
            hasMore: page.nextCursor !== undefined,
            ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
          },
        };
      } catch (error) {
        if (error instanceof RangeError || error instanceof TypeError) {
          throw new ApiHttpError(400, 'INVALID_SEARCH_REQUEST', error.message);
        }

        throw error;
      }
    },
  );
}

function normalizeDiscoveryMetadata(
  metadata:
    | {
        companyName?: string | undefined;
        companyWebsite?: string | undefined;
        provenance?: Readonly<Record<string, unknown>> | undefined;
      }
    | undefined,
) {
  if (metadata === undefined) {
    return undefined;
  }

  return {
    ...(metadata.companyName === undefined ? {} : { companyName: metadata.companyName }),
    ...(metadata.companyWebsite === undefined ? {} : { companyWebsite: metadata.companyWebsite }),
    ...(metadata.provenance === undefined ? {} : { provenance: metadata.provenance }),
  };
}
