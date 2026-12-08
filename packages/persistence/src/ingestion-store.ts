import { createHash, randomUUID } from 'node:crypto';
import stableStringify from 'fast-json-stable-stringify';

import {
  CountryCodeSchema,
  ISODateTimeSchema,
  JobDraftSchema,
  normalizeSearchLimit,
  normalizeSearchQuery,
} from '@relay/domain';
import type { JobDraft } from '@relay/domain';
import { IngestionError, SyncRunSchema } from '@relay/ingestion';
import {
  createJobCreatedEvent,
  createJobUpdatedEvent,
  createOutboxWrite,
  createSyncCancelledEvent,
  createSyncCompletedEvent,
  createSyncFailedEvent,
} from '@relay/events';
import type {
  CommitSyncPageInput,
  CreateSyncRunInput,
  FinishSyncRunInput,
  IngestionStore,
  ResumeStaleSyncRunInput,
  PruneSyncRunsInput,
  JobSearchFilter,
  JobSearchPage,
  StoredJobFilter,
  SyncFailure,
  SyncRun,
  SyncRunFilter,
} from '@relay/ingestion';

import { Prisma } from '../generated/prisma/client.ts';
import type { PrismaClient } from '../generated/prisma/client.ts';
import { jobAggregateId } from './aggregate-id.ts';
import { createSearchCursorCodec, fingerprintSearchInput } from './search-cursor.ts';
import type { SearchCursorCodec, SearchCursorPosition } from './search-cursor.ts';

type SyncRunRow = Prisma.SyncRunGetPayload<{
  select: {
    id: true;
    provider: true;
    boardId: true;
    status: true;
    startedAt: true;
    updatedAt: true;
    leaseGeneration: true;
    completedAt: true;
    pagesFetched: true;
    jobsFetched: true;
    uniqueJobsFetched: true;
    nextCursor: true;
    failureCode: true;
    failureMessage: true;
    failureRetryable: true;
  };
}>;
type JobRow = Prisma.JobGetPayload<{
  select: {
    provider: true;
    boardId: true;
    externalId: true;
    canonicalUrl: true;
    title: true;
    description: true;
    department: true;
    team: true;
    employmentType: true;
    locations: true;
    compensation: true;
    publishedAt: true;
    updatedAt: true;
    applicationUrl: true;
  };
}>;

const PAGE_JOB_BATCH_SIZE = 500;

export class PostgresIngestionStore implements IngestionStore {
  private readonly prisma: PrismaClient;
  private readonly searchCursorSecret: string | undefined;
  private searchCursorCodec: SearchCursorCodec | undefined;

  constructor(prisma: PrismaClient, options: { readonly searchCursorSecret?: string } = {}) {
    this.prisma = prisma;
    this.searchCursorSecret = options.searchCursorSecret ?? process.env.RELAY_SEARCH_CURSOR_SECRET;
  }

  async createRun(input: CreateSyncRunInput): Promise<SyncRun> {
    const run = await this.tryCreateRun(input);

    if (run === undefined) {
      throw new Error(`A sync is already running for ${input.provider}:${input.boardId}`);
    }

    return run;
  }

  async tryCreateRun(input: CreateSyncRunInput): Promise<SyncRun | undefined> {
    const id = randomUUID();

    try {
      const row = await this.prisma.$transaction(async (tx) => {
        const [clock] = await tx.$queryRaw<{ now: Date }[]>(Prisma.sql`
          SELECT clock_timestamp() AS now
        `);

        if (clock === undefined) {
          throw new Error('PostgreSQL did not return its current clock');
        }

        const run = SyncRunSchema.parse({
          id,
          provider: input.provider,
          boardId: input.boardId,
          status: 'running',
          startedAt: input.startedAt,
          updatedAt: clock.now.toISOString(),
          leaseGeneration: 1,
          pagesFetched: 0,
          jobsFetched: 0,
          uniqueJobsFetched: 0,
        });

        return tx.syncRun.create({
          data: {
            id: run.id,
            provider: run.provider,
            boardId: run.boardId,
            status: run.status,
            startedAt: new Date(run.startedAt),
            updatedAt: clock.now,
            leaseGeneration: run.leaseGeneration,
            pagesFetched: run.pagesFetched,
            jobsFetched: run.jobsFetched,
            uniqueJobsFetched: run.uniqueJobsFetched,
          },
        });
      });

      return toSyncRun(row);
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        throw error;
      }

      const activeRun = await this.prisma.syncRun.findFirst({
        where: {
          provider: input.provider,
          boardId: input.boardId,
          status: 'running',
        },
        select: { id: true },
      });

      if (activeRun !== null) {
        return undefined;
      }

      throw error;
    }
  }

  async resumeStaleRun(input: ResumeStaleSyncRunInput): Promise<SyncRun | undefined> {
    const staleBefore = new Date(input.staleBefore);
    const claimedAt = new Date(input.claimedAt);

    if (Number.isNaN(staleBefore.getTime()) || Number.isNaN(claimedAt.getTime())) {
      throw new RangeError('Stale sync resume timestamps must be valid ISO timestamps');
    }

    // Use the caller timestamps only to derive the configured lease duration.
    // PostgreSQL's clock is authoritative for both expiry and lease renewal so
    // skew between application nodes cannot prematurely reclaim a live run.
    const staleAfterMilliseconds = claimedAt.getTime() - staleBefore.getTime();

    if (!Number.isSafeInteger(staleAfterMilliseconds) || staleAfterMilliseconds < 1) {
      throw new RangeError('Stale sync lease duration must be a positive safe integer');
    }

    return this.prisma.$transaction(async (tx) => {
      const staleRuns = await tx.$queryRaw<{ id: string; claimedAt: Date }[]>(Prisma.sql`
        SELECT id, clock_timestamp() AS "claimedAt"
        FROM sync_runs
        WHERE provider = ${input.provider}::ats_provider
          AND board_id = ${input.boardId}
          AND status = 'running'::sync_run_status
          AND updated_at <= clock_timestamp() - (${staleAfterMilliseconds} * INTERVAL '1 millisecond')
        ORDER BY updated_at ASC, id ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `);
      const staleRun = staleRuns[0];

      if (staleRun === undefined) {
        return undefined;
      }

      const updated = await tx.syncRun.update({
        where: { id: staleRun.id, status: 'running' },
        data: { updatedAt: staleRun.claimedAt, leaseGeneration: { increment: 1 } },
      });

      return toSyncRun(updated);
    });
  }

  async pruneRuns(input: PruneSyncRunsInput): Promise<number> {
    const limit = input.limit ?? 500;
    const olderThan = new Date(input.olderThan);

    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 5_000 ||
      Number.isNaN(olderThan.getTime())
    ) {
      throw new RangeError('Sync run retention bounds are invalid');
    }

    const deleted = await this.prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      WITH candidates AS (
        SELECT id
        FROM sync_runs
        WHERE (
          (status <> 'running'::sync_run_status AND completed_at IS NOT NULL AND completed_at < ${olderThan})
          OR (status = 'running'::sync_run_status AND updated_at < ${olderThan})
        )
        ORDER BY COALESCE(completed_at, updated_at) ASC, id ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM sync_runs AS run
      USING candidates
      WHERE run.id = candidates.id
      RETURNING run.id
    `);

    return deleted.length;
  }

  async commitPage(runId: string, input: CommitSyncPageInput): Promise<SyncRun> {
    const parsedJobs = input.jobs.map((job) => JobDraftSchema.parse(job));
    const cursorKey = input.cursor === undefined ? 'initial' : `cursor:${input.cursor}`;
    const contentHash = createHash('sha256')
      .update(stableStringify({ jobs: parsedJobs, nextCursor: input.nextCursor ?? null }) ?? 'null')
      .digest('hex');

    try {
      return await this.prisma.$transaction(async (tx) => {
        // Serialize page commits and terminal transitions for this run. Without
        // the row lock, a page can pass the `running` check and commit after
        // finishRun has already made the run terminal.
        await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT id FROM sync_runs WHERE id = ${runId} FOR UPDATE
        `);
        const run = await tx.syncRun.findUnique({ where: { id: runId } });

        if (run === null) {
          throw new Error(`Unknown sync run ${runId}`);
        }

        if (input.leaseGeneration !== run.leaseGeneration) {
          throw new Error(`Sync run ${runId} lease was lost`);
        }

        if (run.status !== 'running') {
          throw new Error(`Cannot append a page to ${run.status} sync run ${runId}`);
        }

        // Hold a shared board-row lock through the page transaction. Verification
        // transitions update this row before deactivating jobs; without this lock,
        // a page could pass the verified check and insert/reactivate jobs after the
        // verification transaction has already deactivated the board's jobs.
        await tx.$queryRaw<{ provider: string }[]>(Prisma.sql`
          SELECT provider
          FROM boards
          WHERE provider = ${run.provider}::ats_provider
            AND board_id = ${run.boardId}
          FOR SHARE
        `);
        const board = await tx.board.findUnique({
          where: { provider_boardId: { provider: run.provider, boardId: run.boardId } },
          select: { status: true },
        });

        if (board?.status !== 'verified') {
          throw new Error(
            `Cannot commit a sync page for unverified board ${run.provider}:${run.boardId}`,
          );
        }

        const existingPage = await tx.syncPage.findUnique({
          where: { runId_cursorKey: { runId, cursorKey } },
        });

        if (existingPage !== null) {
          if (
            existingPage.nextCursor !== (input.nextCursor ?? null) ||
            (existingPage.contentHash !== '' && existingPage.contentHash !== contentHash)
          ) {
            throw new Error(`Conflicting replay for sync page ${runId}/${cursorKey}`);
          }

          return toSyncRun(run);
        }

        // A run is a single ordered cursor chain. Reject stale, skipped, or
        // out-of-order pages rather than silently moving the checkpoint.
        if ((input.cursor ?? null) !== run.nextCursor) {
          throw new Error(
            `Unexpected sync cursor for run ${runId}: expected ${run.nextCursor ?? 'initial'}`,
          );
        }

        for (const job of parsedJobs) {
          if (job.source.provider !== run.provider || job.source.boardId !== run.boardId) {
            throw new Error('Page contains a job belonging to a different provider or board');
          }
        }

        const externalIds = [...new Set(parsedJobs.map((job) => job.source.externalId))];
        const aggregateIds = externalIds
          .map((externalId) => jobAggregateId(run.provider, run.boardId, externalId))
          .sort();
        const existingByExternalId = new Map<
          string,
          { readonly job: JobDraft; readonly revision: number }
        >();

        // Keep each SQL statement comfortably below PostgreSQL's bind-parameter
        // limit while preserving one global lock order across the page.
        for (let offset = 0; offset < aggregateIds.length; offset += PAGE_JOB_BATCH_SIZE) {
          const lockBatch = aggregateIds.slice(offset, offset + PAGE_JOB_BATCH_SIZE);

          await tx.$queryRaw<{ acquired: number }[]>(Prisma.sql`
            WITH lock_keys(aggregate_id) AS MATERIALIZED (
              VALUES ${Prisma.join(lockBatch.map((id) => Prisma.sql`(${id})`))}
            ),
            acquired_locks AS MATERIALIZED (
              SELECT pg_advisory_xact_lock(hashtextextended(aggregate_id, 0))
              FROM lock_keys
              ORDER BY aggregate_id
            )
            SELECT count(*)::int4 AS acquired FROM acquired_locks
          `);
        }

        for (let offset = 0; offset < externalIds.length; offset += PAGE_JOB_BATCH_SIZE) {
          const idBatch = externalIds.slice(offset, offset + PAGE_JOB_BATCH_SIZE);
          const existingRows = await tx.job.findMany({
            where: {
              provider: run.provider,
              boardId: run.boardId,
              externalId: { in: idBatch },
            },
          });

          for (const row of existingRows) {
            existingByExternalId.set(row.externalId, {
              job: toJobDraft(row),
              revision: row.revision,
            });
          }
        }

        const changedJobs = new Map<
          string,
          { readonly job: JobDraft; readonly revision: number }
        >();
        const outboxWrites: Prisma.OutboxEventCreateManyInput[] = [];

        for (const job of parsedJobs) {
          const aggregateId = jobAggregateId(
            job.source.provider,
            job.source.boardId,
            job.source.externalId,
          );
          const existing = existingByExternalId.get(job.source.externalId);
          const persistedJob = mergeJobDraft(existing?.job, job);
          const changed =
            existing === undefined ||
            stableStringify(existing.job) !== stableStringify(persistedJob);
          const eventType =
            existing === undefined ? 'job.created' : changed ? 'job.updated' : undefined;
          const revision = existing === undefined ? 1 : existing.revision + (changed ? 1 : 0);

          if (changed) {
            // The final write per external ID wins in the bulk upsert. Event
            // revisions are still emitted in input order, matching the previous
            // sequential semantics for duplicate IDs within one provider page.
            changedJobs.set(job.source.externalId, { job: persistedJob, revision });
            existingByExternalId.set(job.source.externalId, { job: persistedJob, revision });
          }

          if (eventType !== undefined) {
            const eventId = randomUUID();
            const metadata = {
              id: eventId,
              occurredAt: input.committedAt,
              correlationId: runId,
              aggregateId,
              aggregateVersion: revision,
            };
            const event =
              eventType === 'job.created'
                ? createJobCreatedEvent(metadata, persistedJob)
                : createJobUpdatedEvent(metadata, persistedJob);
            const outbox = createOutboxWrite({
              event,
              dedupeKey: `job:${aggregateId}:revision:${revision}`,
              createdAt: input.committedAt,
            });

            outboxWrites.push({
              id: eventId,
              eventType: outbox.event.type,
              version: outbox.event.version,
              aggregateType: outbox.event.aggregate.type,
              aggregateId,
              dedupeKey: outbox.dedupeKey,
              payload: outbox.event as unknown as Prisma.InputJsonValue,
              occurredAt: new Date(outbox.createdAt),
            });
          }
        }

        if (changedJobs.size > 0) {
          await upsertJobs(tx, [...changedJobs.values()], new Date());
        }

        for (let offset = 0; offset < outboxWrites.length; offset += PAGE_JOB_BATCH_SIZE) {
          await tx.outboxEvent.createMany({
            data: outboxWrites.slice(offset, offset + PAGE_JOB_BATCH_SIZE),
          });
        }

        for (let offset = 0; offset < externalIds.length; offset += PAGE_JOB_BATCH_SIZE) {
          const idBatch = externalIds.slice(offset, offset + PAGE_JOB_BATCH_SIZE);

          await tx.job.updateMany({
            where: {
              provider: run.provider,
              boardId: run.boardId,
              externalId: { in: idBatch },
            },
            data: {
              isActive: true,
              lastSeenAt: new Date(input.committedAt),
            },
          });
        }

        const observed =
          parsedJobs.length === 0
            ? { count: 0 }
            : await tx.syncRunJob.createMany({
                data: parsedJobs.map((job) => ({
                  runId,
                  provider: job.source.provider,
                  boardId: job.source.boardId,
                  externalId: job.source.externalId,
                })),
                skipDuplicates: true,
              });

        await tx.syncPage.create({
          data: {
            runId,
            cursorKey,
            nextCursor: input.nextCursor ?? null,
            contentHash,
            committedAt: new Date(input.committedAt),
          },
        });

        const [clock] = await tx.$queryRaw<{ now: Date }[]>(Prisma.sql`
          SELECT clock_timestamp() AS now
        `);

        if (clock === undefined) {
          throw new Error('PostgreSQL did not return its current clock');
        }

        const updated = await tx.syncRun.update({
          where: { id: runId },
          data: {
            updatedAt: clock.now,
            pagesFetched: { increment: 1 },
            jobsFetched: { increment: parsedJobs.length },
            uniqueJobsFetched: { increment: observed.count },
            nextCursor: input.nextCursor ?? null,
          },
        });

        return toSyncRun(updated);
      });
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        throw error;
      }

      // A concurrent replay can win the unique page checkpoint. Its transaction
      // committed the page and counters atomically, so return that canonical run.
      const [page, run] = await Promise.all([
        this.prisma.syncPage.findUnique({
          where: { runId_cursorKey: { runId, cursorKey } },
        }),
        this.prisma.syncRun.findUnique({ where: { id: runId } }),
      ]);

      if (page !== null && run !== null) {
        if (
          page.nextCursor !== (input.nextCursor ?? null) ||
          (page.contentHash !== '' && page.contentHash !== contentHash)
        ) {
          throw new Error(`Conflicting replay for sync page ${runId}/${cursorKey}`, {
            cause: error,
          });
        }

        return toSyncRun(run);
      }

      throw error;
    }
  }

  async finishRun(runId: string, input: FinishSyncRunInput): Promise<SyncRun> {
    if (
      (input.status === 'succeeded' && input.failure !== undefined) ||
      (input.status !== 'succeeded' && input.failure === undefined)
    ) {
      throw new Error('Sync run completion requires a failure only for failed or cancelled runs');
    }

    return this.prisma.$transaction(async (tx) => {
      // Share the same lock as commitPage so completion is ordered against
      // in-flight page commits, not merely checked against a stale snapshot.
      await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT id FROM sync_runs WHERE id = ${runId} FOR UPDATE
      `);
      const current = await tx.syncRun.findUnique({ where: { id: runId } });

      if (current === null) {
        throw new Error(`Unknown sync run ${runId}`);
      }

      if (input.leaseGeneration !== current.leaseGeneration) {
        throw new Error(`Sync run ${runId} lease was lost`);
      }

      if (current.status !== 'running') {
        throw new Error(`Sync run ${runId} is already ${current.status}`);
      }

      if (input.status === 'succeeded') {
        // Serialize snapshot activation/deactivation with board verification.
        // The lock remains held until reconciliation and the terminal outbox event
        // commit, so verification cannot interleave between the status check and
        // the bulk is_active update.
        await tx.$queryRaw<{ provider: string }[]>(Prisma.sql`
          SELECT provider
          FROM boards
          WHERE provider = ${current.provider}::ats_provider
            AND board_id = ${current.boardId}
          FOR SHARE
        `);
      }

      const failure: SyncFailure | undefined = input.failure;
      const updated = await tx.syncRun.update({
        where: { id: runId, status: 'running' },
        data: {
          status: input.status,
          updatedAt: new Date(input.completedAt),
          completedAt: new Date(input.completedAt),
          ...(input.status === 'succeeded' ? { nextCursor: null } : {}),
          failureCode: failure?.code ?? null,
          failureMessage: failure?.message ?? null,
          failureRetryable: failure?.retryable ?? null,
        },
      });
      const syncRun = toSyncRun(updated);

      if (input.status === 'succeeded') {
        const hasPreviouslyActiveJobs = await tx.job.findFirst({
          where: {
            provider: current.provider,
            boardId: current.boardId,
            isActive: true,
          },
          select: { externalId: true },
        });

        if (current.uniqueJobsFetched === 0 && hasPreviouslyActiveJobs !== null) {
          throw new IngestionError(
            'EMPTY_SYNC_RESULT',
            `Refusing to deactivate existing jobs after an empty sync for ${current.provider}:${current.boardId}`,
            true,
          );
        }

        await tx.$executeRaw(Prisma.sql`
          UPDATE jobs AS job
          SET is_active =
            EXISTS (
              SELECT 1
              FROM boards AS board
              WHERE board.provider = job.provider
                AND board.board_id = job.board_id
                AND board.status = 'verified'::board_status
            )
            AND EXISTS (
              SELECT 1
              FROM sync_run_jobs AS observed
              WHERE observed.run_id = ${runId}
                AND observed.provider = job.provider
                AND observed.board_id = job.board_id
                AND observed.external_id = job.external_id
            )
          WHERE job.provider = ${current.provider}::ats_provider
            AND job.board_id = ${current.boardId}
        `);
      }

      const eventId = randomUUID();
      const metadata = {
        id: eventId,
        occurredAt: input.completedAt,
        correlationId: runId,
        aggregateId: runId,
      };
      const event =
        input.status === 'succeeded'
          ? createSyncCompletedEvent(metadata, syncRun)
          : input.status === 'cancelled'
            ? createSyncCancelledEvent(metadata, syncRun)
            : createSyncFailedEvent(metadata, syncRun);
      const outbox = createOutboxWrite({
        event,
        dedupeKey: `sync:${runId}:${event.type}`,
        createdAt: input.completedAt,
      });

      await tx.outboxEvent.create({
        data: {
          id: eventId,
          eventType: outbox.event.type,
          version: outbox.event.version,
          aggregateType: outbox.event.aggregate.type,
          aggregateId: runId,
          dedupeKey: outbox.dedupeKey,
          payload: outbox.event as unknown as Prisma.InputJsonValue,
          occurredAt: new Date(outbox.createdAt),
        },
      });

      return syncRun;
    });
  }

  async getRun(runId: string): Promise<SyncRun | undefined> {
    const run = await this.prisma.syncRun.findUnique({ where: { id: runId } });

    return run === null ? undefined : toSyncRun(run);
  }

  async listRuns(filter: SyncRunFilter = {}): Promise<readonly SyncRun[]> {
    const runs = await this.prisma.syncRun.findMany({
      where: {
        ...(filter.provider === undefined ? {} : { provider: filter.provider }),
        ...(filter.boardId === undefined ? {} : { boardId: filter.boardId }),
        ...(filter.status === undefined ? {} : { status: filter.status }),
      },
      orderBy: [{ startedAt: 'desc' }, { id: 'asc' }],
      ...(filter.offset === undefined ? {} : { skip: filter.offset }),
      ...(filter.limit === undefined ? {} : { take: filter.limit }),
    });

    return runs.map(toSyncRun);
  }

  async searchJobs(filter: JobSearchFilter): Promise<readonly JobDraft[]> {
    const page = await this.runSearchJobsPage(filter, false);

    return page.jobs;
  }

  searchJobsPage(filter: JobSearchFilter): Promise<JobSearchPage> {
    return this.runSearchJobsPage(filter, true);
  }

  private async runSearchJobsPage(
    filter: JobSearchFilter,
    includeNextCursor: boolean,
  ): Promise<JobSearchPage> {
    const query = normalizeSearchQuery(filter.query);
    const limit = normalizeSearchLimit(filter.limit);
    const fingerprint = fingerprintSearchInput({
      query,
      provider: filter.provider,
      boardId: filter.boardId,
      employmentTypes:
        filter.employmentTypes === undefined ? undefined : [...filter.employmentTypes].sort(),
      countryCodes: normalizeCountryCodes(filter.countryCodes)?.slice().sort(),
      workplaceTypes:
        filter.workplaceTypes === undefined ? undefined : [...filter.workplaceTypes].sort(),
      publishedAfter:
        filter.publishedAfter === undefined
          ? undefined
          : parseSearchDate(filter.publishedAfter, 'publishedAfter').toISOString(),
      publishedBefore:
        filter.publishedBefore === undefined
          ? undefined
          : parseSearchDate(filter.publishedBefore, 'publishedBefore').toISOString(),
      limit,
    });
    const cursorPosition =
      filter.cursor === undefined
        ? undefined
        : this.getSearchCursorCodec().decode(filter.cursor, fingerprint);
    const countryCodes = normalizeCountryCodes(filter.countryCodes);
    const predicates: Prisma.Sql[] = [];

    if (filter.provider !== undefined) {
      predicates.push(Prisma.sql`j.provider = ${filter.provider}::ats_provider`);
    }

    if (filter.boardId !== undefined) {
      predicates.push(Prisma.sql`j.board_id = ${filter.boardId}`);
    }

    if (filter.employmentTypes !== undefined) {
      if (filter.employmentTypes.length === 0) {
        return { jobs: [] };
      }

      predicates.push(
        Prisma.sql`j.employment_type IN (${Prisma.join(
          filter.employmentTypes.map((value) => Prisma.sql`${value}::employment_type`),
        )})`,
      );
    }

    if (countryCodes !== undefined) {
      if (countryCodes.length === 0) {
        return { jobs: [] };
      }

      predicates.push(
        Prisma.sql`(${Prisma.join(
          countryCodes.map(
            (countryCode) => Prisma.sql`j.locations @> ${JSON.stringify([{ countryCode }])}::jsonb`,
          ),
          ' OR ',
        )})`,
      );
    }

    if (filter.workplaceTypes !== undefined) {
      if (filter.workplaceTypes.length === 0) {
        return { jobs: [] };
      }

      predicates.push(
        Prisma.sql`(${Prisma.join(
          filter.workplaceTypes.map(
            (workplaceType) =>
              Prisma.sql`j.locations @> ${JSON.stringify([{ workplaceType }])}::jsonb`,
          ),
          ' OR ',
        )})`,
      );
    }

    if (filter.publishedAfter !== undefined) {
      const publishedAfter = parseSearchDate(filter.publishedAfter, 'publishedAfter');

      predicates.push(Prisma.sql`j.published_at >= ${publishedAfter}`);
    }

    if (filter.publishedBefore !== undefined) {
      const publishedBefore = parseSearchDate(filter.publishedBefore, 'publishedBefore');

      predicates.push(Prisma.sql`j.published_at <= ${publishedBefore}`);
    }

    const structuredFilters =
      predicates.length === 0 ? Prisma.empty : Prisma.sql`AND ${Prisma.join(predicates, ' AND ')}`;
    const cursorPredicate =
      cursorPosition === undefined ? Prisma.empty : buildSearchCursorPredicate(cursorPosition);

    const rows = await this.prisma.$transaction(async (tx) => {
      // The trigram threshold is transaction-local so concurrent searches on
      // pooled connections cannot leak ranking behaviour into other requests.
      await tx.$queryRaw`SELECT set_config('pg_trgm.similarity_threshold', '0.25', true)`;

      return tx.$queryRaw<(JobRow & { readonly score: number })[]>(Prisma.sql`
        WITH search_query AS MATERIALIZED (
          SELECT websearch_to_tsquery('simple'::regconfig, ${query}) AS tsquery
        ),
        -- Keep candidates inline so PostgreSQL can apply the outer keyset
        -- predicate without materializing every ranked match on each page.
        candidates AS (
          SELECT
            j.provider,
            j.board_id AS "boardId",
            j.external_id AS "externalId",
            j.canonical_url AS "canonicalUrl",
            j.title,
            j.description,
            j.department,
            j.team,
            j.employment_type AS "employmentType",
            j.locations,
            j.compensation,
            j.published_at AS "publishedAt",
            j.provider_updated_at AS "updatedAt",
            j.application_url AS "applicationUrl",
            (
              CASE
                WHEN lower(j.title) = lower(${query}) THEN 16.0
                WHEN strpos(lower(j.title), lower(${query})) > 0 THEN 12.0
                WHEN to_tsvector('simple'::regconfig, coalesce(j.title, ''))
                  @@ search_query.tsquery THEN 8.0
                ELSE 0.0
              END
              -- Rank title evidence independently so repeated description terms
              -- cannot outweigh a direct title match.
              + ts_rank_cd(
                  setweight(
                    to_tsvector('simple'::regconfig, coalesce(j.title, '')),
                    'A'
                  ),
                  search_query.tsquery,
                  32
                ) * 4.0
              -- Keep description/department/team discovery useful, but distinctly
              -- below a title match even when the description repeats query terms.
              + ts_rank_cd(j.search_document, search_query.tsquery, 32) * 0.25
              + CASE
                  -- Whole-string trigram matching is too permissive for multi-word
                  -- titles (e.g. "software engineer" matching "hardware engineer").
                  WHEN numnode(search_query.tsquery) = 1 AND j.title % ${query}
                    THEN similarity(j.title, ${query}) * 1.0
                  ELSE 0.0
                END
              + CASE
                  WHEN b.company_name IS NOT NULL AND b.company_name % ${query}
                    THEN similarity(b.company_name, ${query}) * 0.5
                  ELSE 0.0
                END
            )::double precision AS score
          FROM jobs j
          INNER JOIN boards b
            ON b.provider = j.provider AND b.board_id = j.board_id
          CROSS JOIN search_query
          WHERE j.is_active = TRUE
            AND b.status = 'verified'::board_status
            AND (
              j.search_document @@ search_query.tsquery
              OR (
                numnode(search_query.tsquery) = 1
                AND j.title % ${query}
              )
              OR (b.company_name IS NOT NULL AND b.company_name % ${query})
            )
          ${structuredFilters}
        )
        SELECT
          "provider",
          "boardId",
          "externalId",
          "canonicalUrl",
          "title",
          "description",
          "department",
          "team",
          "employmentType",
          "locations",
          "compensation",
          "publishedAt",
          "updatedAt",
          "applicationUrl",
          score
        FROM candidates
        ${cursorPosition === undefined ? Prisma.empty : Prisma.sql`WHERE ${cursorPredicate}`}
        ORDER BY
          score DESC,
          "publishedAt" DESC NULLS LAST,
          "provider" ASC,
          "boardId" ASC,
          "externalId" ASC
        LIMIT ${limit + 1}
      `);
    });

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const jobs = pageRows.map(toJobDraft);

    if (!hasMore || !includeNextCursor) {
      return { jobs };
    }

    const last = pageRows.at(-1);

    if (last === undefined) {
      return { jobs };
    }

    const position: SearchCursorPosition = {
      score: last.score,
      publishedAt: last.publishedAt?.toISOString() ?? null,
      provider: last.provider,
      boardId: last.boardId,
      externalId: last.externalId,
    };

    return {
      jobs,
      nextCursor: this.getSearchCursorCodec().encode(fingerprint, position),
    };
  }

  private getSearchCursorCodec(): SearchCursorCodec {
    if (this.searchCursorCodec !== undefined) {
      return this.searchCursorCodec;
    }

    if (this.searchCursorSecret === undefined || this.searchCursorSecret.trim().length === 0) {
      throw new Error('RELAY_SEARCH_CURSOR_SECRET must be configured for paginated job search');
    }

    this.searchCursorCodec = createSearchCursorCodec(this.searchCursorSecret);

    return this.searchCursorCodec;
  }

  async listJobs(filter: StoredJobFilter = {}): Promise<readonly JobDraft[]> {
    const jobs = await this.prisma.job.findMany({
      where: {
        isActive: true,
        board: { is: { status: 'verified' } },
        ...(filter.provider === undefined ? {} : { provider: filter.provider }),
        ...(filter.boardId === undefined ? {} : { boardId: filter.boardId }),
      },
      orderBy: [{ provider: 'asc' }, { boardId: 'asc' }, { externalId: 'asc' }],
      ...(filter.offset === undefined ? {} : { skip: filter.offset }),
      ...(filter.limit === undefined ? {} : { take: filter.limit }),
    });

    return jobs.map(toJobDraft);
  }
}

function buildSearchCursorPredicate(position: SearchCursorPosition): Prisma.Sql {
  const score = position.score;
  const provider = position.provider;
  const boardId = position.boardId;
  const externalId = position.externalId;
  const identityAfter = Prisma.sql`
    (
      "provider" > ${provider}::ats_provider
      OR (
        "provider" = ${provider}::ats_provider
        AND (
          "boardId" > ${boardId}
          OR ("boardId" = ${boardId} AND "externalId" > ${externalId})
        )
      )
    )
  `;

  if (position.publishedAt === null) {
    return Prisma.sql`
      score < ${score}
      OR (
        score = ${score}
        AND "publishedAt" IS NULL
        AND ${identityAfter}
      )
    `;
  }

  const publishedAt = new Date(position.publishedAt);

  return Prisma.sql`
    score < ${score}
    OR (
      score = ${score}
      AND (
        "publishedAt" < ${publishedAt}
        OR "publishedAt" IS NULL
        OR ("publishedAt" = ${publishedAt} AND ${identityAfter})
      )
    )
  `;
}

function mergeJobDraft(existing: JobDraft | undefined, incoming: JobDraft): JobDraft {
  if (existing === undefined) {
    return incoming;
  }

  return {
    ...incoming,
    ...(incoming.description === undefined && existing.description !== undefined
      ? { description: existing.description }
      : {}),
    ...(incoming.department === undefined && existing.department !== undefined
      ? { department: existing.department }
      : {}),
    ...(incoming.team === undefined && existing.team !== undefined ? { team: existing.team } : {}),
    ...(incoming.compensation === undefined && existing.compensation !== undefined
      ? { compensation: existing.compensation }
      : {}),
    ...(incoming.publishedAt === undefined && existing.publishedAt !== undefined
      ? { publishedAt: existing.publishedAt }
      : {}),
    ...(incoming.updatedAt === undefined && existing.updatedAt !== undefined
      ? { updatedAt: existing.updatedAt }
      : {}),
    employmentType:
      incoming.employmentType === 'UNKNOWN' ? existing.employmentType : incoming.employmentType,
  };
}

async function upsertJobs(
  tx: Prisma.TransactionClient,
  rows: readonly { readonly job: JobDraft; readonly revision: number }[],
  persistedAt: Date,
): Promise<void> {
  if (rows.length === 0) {
    return;
  }

  // Prisma's upsert API is row-oriented. Use one parameterized PostgreSQL
  // INSERT ... ON CONFLICT per bounded batch while remaining in the page transaction.
  for (let offset = 0; offset < rows.length; offset += PAGE_JOB_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + PAGE_JOB_BATCH_SIZE);
    const values = Prisma.join(
      batch.map(
        ({ job, revision }) =>
          Prisma.sql`(
          ${randomUUID()},
          ${job.source.provider}::ats_provider,
          ${job.source.boardId},
          ${job.source.externalId},
          ${job.source.canonicalUrl},
          ${job.title},
          ${job.description ?? null},
          ${job.department ?? null},
          ${job.team ?? null},
          ${job.employmentType}::employment_type,
          ${JSON.stringify(job.locations)}::jsonb,
          ${job.compensation === undefined ? null : JSON.stringify(job.compensation)}::jsonb,
          ${job.publishedAt === undefined ? null : new Date(job.publishedAt)}::timestamptz,
          ${job.updatedAt === undefined ? null : new Date(job.updatedAt)}::timestamptz,
          ${job.applicationUrl},
          ${revision},
          ${persistedAt}
        )`,
      ),
    );

    await tx.$executeRaw(Prisma.sql`
      INSERT INTO jobs (
        id,
        provider,
        board_id,
        external_id,
        canonical_url,
        title,
        description,
        department,
        team,
        employment_type,
        locations,
        compensation,
        published_at,
        provider_updated_at,
        application_url,
        revision,
        persisted_at
      )
      VALUES ${values}
      ON CONFLICT (provider, board_id, external_id)
      DO UPDATE SET
        canonical_url = EXCLUDED.canonical_url,
        title = EXCLUDED.title,
        description = EXCLUDED.description,
        department = EXCLUDED.department,
        team = EXCLUDED.team,
        employment_type = EXCLUDED.employment_type,
        locations = EXCLUDED.locations,
        compensation = EXCLUDED.compensation,
        published_at = EXCLUDED.published_at,
        provider_updated_at = EXCLUDED.provider_updated_at,
        application_url = EXCLUDED.application_url,
        revision = EXCLUDED.revision,
        persisted_at = EXCLUDED.persisted_at
    `);
  }
}

function toSyncRun(row: SyncRunRow): SyncRun {
  return SyncRunSchema.parse({
    id: row.id,
    provider: row.provider,
    boardId: row.boardId,
    status: row.status,
    startedAt: row.startedAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    leaseGeneration: row.leaseGeneration,
    ...(row.completedAt === null ? {} : { completedAt: row.completedAt.toISOString() }),
    pagesFetched: row.pagesFetched,
    jobsFetched: row.jobsFetched,
    uniqueJobsFetched: row.uniqueJobsFetched,
    ...(row.nextCursor === null ? {} : { nextCursor: row.nextCursor }),
    ...(row.failureCode === null
      ? {}
      : {
          failure: {
            code: row.failureCode,
            message: row.failureMessage ?? 'Sync failed without a recorded message',
            retryable: row.failureRetryable ?? false,
          },
        }),
  });
}

function toJobDraft(row: JobRow): JobDraft {
  return JobDraftSchema.parse({
    source: {
      provider: row.provider,
      boardId: row.boardId,
      externalId: row.externalId,
      canonicalUrl: row.canonicalUrl,
    },
    title: row.title,
    ...(row.description === null ? {} : { description: row.description }),
    ...(row.department === null ? {} : { department: row.department }),
    ...(row.team === null ? {} : { team: row.team }),
    employmentType: row.employmentType,
    locations: row.locations,
    ...(row.compensation === null ? {} : { compensation: row.compensation }),
    ...(row.publishedAt === null ? {} : { publishedAt: row.publishedAt.toISOString() }),
    ...(row.updatedAt === null ? {} : { updatedAt: row.updatedAt.toISOString() }),
    applicationUrl: row.applicationUrl,
  });
}

function isUniqueConstraintError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
}

function parseSearchDate(value: string, field: string): Date {
  const parsedValue = ISODateTimeSchema.safeParse(value);

  if (!parsedValue.success) {
    throw new RangeError(`${field} must be a valid ISO timestamp with an explicit offset`);
  }

  return new Date(parsedValue.data);
}

function normalizeCountryCodes(values: readonly string[] | undefined): string[] | undefined {
  if (values === undefined) {
    return undefined;
  }

  return values.map((value) => {
    const parsed = CountryCodeSchema.safeParse(value);

    if (!parsed.success) {
      throw new RangeError('Country codes must be valid ISO 3166-1 Alpha-2 values');
    }

    return parsed.data;
  });
}
