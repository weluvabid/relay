import { createHash, randomUUID } from 'node:crypto';

import {
  ATS_PROVIDERS,
  JobDraftSchema,
  normalizeSearchLimit,
  normalizeSearchQuery,
} from '@relay/domain';
import type { ATSProvider, EmploymentType, JobDraft, WorkplaceType } from '@relay/domain';

import { IngestionError } from './errors.ts';
import { SyncRunSchema } from './schemas.ts';
import type { SyncFailure, SyncRun, SyncRunStatus } from './schemas.ts';

export interface CreateSyncRunInput {
  readonly provider: ATSProvider;
  readonly boardId: string;
  readonly startedAt: string;
}

export interface ResumeStaleSyncRunInput {
  readonly provider: ATSProvider;
  readonly boardId: string;
  readonly staleBefore: string;
  readonly claimedAt: string;
}

export interface PruneSyncRunsInput {
  readonly olderThan: string;
  readonly limit?: number;
}

export interface CommitSyncPageInput {
  readonly cursor?: string;
  readonly jobs: readonly JobDraft[];
  readonly nextCursor?: string;
  readonly committedAt: string;
  readonly leaseGeneration: number;
}

export interface FinishSyncRunInput {
  readonly status: Exclude<SyncRunStatus, 'running'>;
  readonly completedAt: string;
  readonly leaseGeneration: number;
  readonly failure?: SyncFailure;
}

export interface SyncRunFilter {
  readonly provider?: ATSProvider;
  readonly boardId?: string;
  readonly status?: SyncRunStatus;
  readonly limit?: number;
  readonly offset?: number;
}

export interface JobSearchFilter {
  readonly query: string;
  readonly provider?: ATSProvider;
  readonly boardId?: string;
  readonly employmentTypes?: readonly EmploymentType[];
  readonly countryCodes?: readonly string[];
  readonly workplaceTypes?: readonly WorkplaceType[];
  readonly publishedAfter?: string;
  readonly publishedBefore?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface JobSearchPage {
  readonly jobs: readonly JobDraft[];
  readonly nextCursor?: string;
}

export interface StoredJobFilter {
  readonly provider?: ATSProvider;
  readonly boardId?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface IngestionStore {
  createRun(input: CreateSyncRunInput): Promise<SyncRun>;
  tryCreateRun(input: CreateSyncRunInput): Promise<SyncRun | undefined>;
  resumeStaleRun(input: ResumeStaleSyncRunInput): Promise<SyncRun | undefined>;
  pruneRuns(input: PruneSyncRunsInput): Promise<number>;
  /**
   * Atomically upserts a page and advances its opaque pagination checkpoint.
   * Identical replays for a run cursor are idempotent; conflicting replays are rejected.
   */
  commitPage(runId: string, input: CommitSyncPageInput): Promise<SyncRun>;
  finishRun(runId: string, input: FinishSyncRunInput): Promise<SyncRun>;
  getRun(runId: string): Promise<SyncRun | undefined>;
  listRuns(filter?: SyncRunFilter): Promise<readonly SyncRun[]>;
  listJobs(filter?: StoredJobFilter): Promise<readonly JobDraft[]>;
  searchJobs(filter: JobSearchFilter): Promise<readonly JobDraft[]>;
  searchJobsPage(filter: JobSearchFilter): Promise<JobSearchPage>;
}

/**
 * Process-local reference implementation used by tests and local development.
 * Phase 8 replaces this implementation with PostgreSQL while preserving the port.
 */
export class InMemoryIngestionStore implements IngestionStore {
  private readonly runs = new Map<string, SyncRun>();
  private readonly jobs = new Map<string, JobDraft>();
  private readonly activeJobKeys = new Set<string>();
  private readonly committedPages = new Map<string, Map<string, string>>();
  private readonly uniqueJobKeys = new Map<string, Set<string>>();

  async createRun(input: CreateSyncRunInput): Promise<SyncRun> {
    const run = await this.tryCreateRun(input);

    if (run === undefined) {
      throw new Error(`A sync is already running for ${input.provider}:${input.boardId}`);
    }

    return run;
  }

  async tryCreateRun(input: CreateSyncRunInput): Promise<SyncRun | undefined> {
    const activeRun = [...this.runs.values()].some(
      (run) =>
        run.provider === input.provider &&
        run.boardId === input.boardId &&
        run.status === 'running',
    );

    if (activeRun) {
      return undefined;
    }

    const run = SyncRunSchema.parse({
      id: randomUUID(),
      provider: input.provider,
      boardId: input.boardId,
      status: 'running',
      startedAt: input.startedAt,
      updatedAt: input.startedAt,
      pagesFetched: 0,
      jobsFetched: 0,
      uniqueJobsFetched: 0,
      leaseGeneration: 1,
    });

    this.runs.set(run.id, run);
    this.committedPages.set(run.id, new Map());
    this.uniqueJobKeys.set(run.id, new Set());

    return run;
  }

  async resumeStaleRun(input: ResumeStaleSyncRunInput): Promise<SyncRun | undefined> {
    const staleBefore = Date.parse(input.staleBefore);
    const claimedAt = Date.parse(input.claimedAt);

    if (!Number.isFinite(staleBefore) || !Number.isFinite(claimedAt)) {
      throw new RangeError('Stale sync resume timestamps are invalid');
    }

    const staleRun = [...this.runs.values()]
      .filter(
        (run) =>
          run.provider === input.provider &&
          run.boardId === input.boardId &&
          run.status === 'running' &&
          Date.parse(run.updatedAt) <= staleBefore,
      )
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))[0];

    if (staleRun === undefined) {
      return undefined;
    }

    const resumed = SyncRunSchema.parse({
      ...staleRun,
      updatedAt: input.claimedAt,
      leaseGeneration: staleRun.leaseGeneration + 1,
    });

    this.runs.set(resumed.id, resumed);

    return resumed;
  }

  async pruneRuns(input: PruneSyncRunsInput): Promise<number> {
    const olderThan = Date.parse(input.olderThan);
    const limit = input.limit ?? 500;

    if (!Number.isFinite(olderThan) || !Number.isSafeInteger(limit) || limit < 1 || limit > 5_000) {
      throw new RangeError('Sync run retention bounds are invalid');
    }

    const expired = [...this.runs.values()]
      .filter((run) =>
        run.status === 'running'
          ? Date.parse(run.updatedAt) < olderThan
          : run.completedAt !== undefined && Date.parse(run.completedAt) < olderThan,
      )
      .sort((left, right) =>
        (left.completedAt ?? left.updatedAt).localeCompare(right.completedAt ?? right.updatedAt),
      )
      .slice(0, limit);

    for (const run of expired) {
      this.runs.delete(run.id);
      this.committedPages.delete(run.id);
      this.uniqueJobKeys.delete(run.id);
    }

    return expired.length;
  }

  async commitPage(runId: string, input: CommitSyncPageInput): Promise<SyncRun> {
    const run = this.requireRun(runId);

    if (input.leaseGeneration !== run.leaseGeneration) {
      throw new Error(`Sync run ${runId} lease was lost`);
    }

    if (run.status !== 'running') {
      throw new Error(`Cannot append a page to ${run.status} sync run ${runId}`);
    }

    const pageKey = input.cursor === undefined ? 'initial' : `cursor:${input.cursor}`;
    const committed = this.committedPages.get(runId);
    const uniqueJobKeys = this.uniqueJobKeys.get(runId);

    if (committed === undefined || uniqueJobKeys === undefined) {
      throw new Error(`Missing page checkpoint state for sync run ${runId}`);
    }

    const parsedJobs = input.jobs.map((job) => JobDraftSchema.parse(job));
    const contentHash = createHash('sha256')
      .update(JSON.stringify({ jobs: parsedJobs, nextCursor: input.nextCursor ?? null }) ?? 'null')
      .digest('hex');
    const existingHash = committed.get(pageKey);

    if (existingHash !== undefined) {
      if (existingHash !== contentHash) {
        throw new Error(`Conflicting replay for sync page ${runId}/${pageKey}`);
      }

      return run;
    }

    // A sync run is one ordered cursor chain. Match the PostgreSQL store's
    // checkpoint validation so skipped or stale pages cannot advance state.
    if ((input.cursor ?? null) !== (run.nextCursor ?? null)) {
      throw new Error(
        `Unexpected sync cursor for run ${runId}: expected ${run.nextCursor ?? 'initial'}`,
      );
    }

    for (const job of parsedJobs) {
      if (job.source.provider !== run.provider || job.source.boardId !== run.boardId) {
        throw new Error('Page contains a job belonging to a different provider or board');
      }
    }

    const runFields = { ...run };

    delete runFields.nextCursor;

    const pageJobKeys = parsedJobs.map((job) =>
      JSON.stringify([job.source.provider, job.source.boardId, job.source.externalId]),
    );
    const newUniqueJobs = new Set(pageJobKeys.filter((key) => !uniqueJobKeys.has(key))).size;
    const next: SyncRun = SyncRunSchema.parse({
      ...runFields,
      updatedAt: input.committedAt,
      pagesFetched: run.pagesFetched + 1,
      jobsFetched: run.jobsFetched + parsedJobs.length,
      uniqueJobsFetched: run.uniqueJobsFetched + newUniqueJobs,
      ...(input.nextCursor === undefined ? {} : { nextCursor: input.nextCursor }),
    });

    // Validate the complete page and next run state before mutating any state.
    for (const [index, job] of parsedJobs.entries()) {
      const key = pageJobKeys[index];

      if (key === undefined) {
        throw new Error('Job identity calculation produced an empty key');
      }

      this.jobs.set(key, job);
      this.activeJobKeys.add(key);
      uniqueJobKeys.add(key);
    }

    committed.set(pageKey, contentHash);
    this.runs.set(runId, next);

    return next;
  }

  async finishRun(runId: string, input: FinishSyncRunInput): Promise<SyncRun> {
    const run = this.requireRun(runId);

    if (input.leaseGeneration !== run.leaseGeneration) {
      throw new Error(`Sync run ${runId} lease was lost`);
    }

    if (run.status !== 'running') {
      throw new Error(`Sync run ${runId} is already ${run.status}`);
    }

    if (
      (input.status === 'succeeded' && input.failure !== undefined) ||
      (input.status !== 'succeeded' && input.failure === undefined)
    ) {
      throw new Error('Sync run completion requires a failure only for failed or cancelled runs');
    }

    const next: SyncRun = SyncRunSchema.parse({
      ...run,
      status: input.status,
      updatedAt: input.completedAt,
      completedAt: input.completedAt,
      ...(input.failure === undefined ? {} : { failure: input.failure }),
    });

    if (input.status === 'succeeded') {
      const observed = this.uniqueJobKeys.get(runId) ?? new Set<string>();
      const hasPreviouslyActiveJobs = [...this.activeJobKeys].some((key) => {
        const job = this.jobs.get(key);

        return job?.source.provider === run.provider && job.source.boardId === run.boardId;
      });

      if (observed.size === 0 && hasPreviouslyActiveJobs) {
        throw new IngestionError(
          'EMPTY_SYNC_RESULT',
          `Refusing to deactivate existing jobs after an empty sync for ${run.provider}:${run.boardId}`,
          true,
        );
      }

      for (const [key, job] of this.jobs) {
        if (
          job.source.provider === run.provider &&
          job.source.boardId === run.boardId &&
          !observed.has(key)
        ) {
          this.activeJobKeys.delete(key);
        }
      }
    }

    this.runs.set(runId, next);

    return next;
  }

  async getRun(runId: string): Promise<SyncRun | undefined> {
    return this.runs.get(runId);
  }

  async listRuns(filter: SyncRunFilter = {}): Promise<readonly SyncRun[]> {
    return [...this.runs.values()]
      .filter((run) => filter.provider === undefined || run.provider === filter.provider)
      .filter((run) => filter.boardId === undefined || run.boardId === filter.boardId)
      .filter((run) => filter.status === undefined || run.status === filter.status)
      .sort((left, right) => {
        const byStartedAt = right.startedAt.localeCompare(left.startedAt);

        return byStartedAt || left.id.localeCompare(right.id);
      })
      .slice(filter.offset ?? 0, (filter.offset ?? 0) + (filter.limit ?? Number.POSITIVE_INFINITY));
  }

  async listJobs(filter: StoredJobFilter = {}): Promise<readonly JobDraft[]> {
    return [...this.jobs.entries()]
      .filter(([key]) => this.activeJobKeys.has(key))
      .map(([, job]) => job)
      .filter(
        (job) =>
          (filter.provider === undefined || job.source.provider === filter.provider) &&
          (filter.boardId === undefined || job.source.boardId === filter.boardId),
      )
      .sort((left, right) => {
        const byProvider =
          ATS_PROVIDERS.indexOf(left.source.provider) -
          ATS_PROVIDERS.indexOf(right.source.provider);
        const byBoard = left.source.boardId.localeCompare(right.source.boardId);

        return (
          byProvider || byBoard || left.source.externalId.localeCompare(right.source.externalId)
        );
      })
      .slice(filter.offset ?? 0, (filter.offset ?? 0) + (filter.limit ?? Number.POSITIVE_INFINITY));
  }

  async searchJobs(filter: JobSearchFilter): Promise<readonly JobDraft[]> {
    const query = normalizeSearchQuery(filter.query).toLocaleLowerCase('en');
    const terms = query.split(/\s+/u).filter(Boolean);
    const limit = normalizeSearchLimit(filter.limit);

    return [...this.jobs.entries()]
      .filter(([key]) => this.activeJobKeys.has(key))
      .map(([, job]) => job)
      .filter((job) => filter.provider === undefined || job.source.provider === filter.provider)
      .filter((job) => filter.boardId === undefined || job.source.boardId === filter.boardId)
      .filter(
        (job) =>
          filter.employmentTypes === undefined ||
          filter.employmentTypes.includes(job.employmentType),
      )
      .filter(
        (job) =>
          filter.publishedAfter === undefined ||
          (job.publishedAt !== undefined && job.publishedAt >= filter.publishedAfter),
      )
      .filter(
        (job) =>
          filter.publishedBefore === undefined ||
          (job.publishedAt !== undefined && job.publishedAt <= filter.publishedBefore),
      )
      .filter(
        (job) =>
          filter.countryCodes === undefined ||
          job.locations.some(
            (location) =>
              location.countryCode !== undefined &&
              filter.countryCodes?.includes(location.countryCode),
          ),
      )
      .filter(
        (job) =>
          filter.workplaceTypes === undefined ||
          job.locations.some((location) => filter.workplaceTypes?.includes(location.workplaceType)),
      )
      .map((job) => ({
        job,
        text: [job.title, job.description, job.department, job.team]
          .filter(Boolean)
          .join(' ')
          .toLocaleLowerCase('en'),
      }))
      .filter(({ text }) => terms.every((term) => text.includes(term)))
      .sort(
        (left, right) =>
          left.job.title.localeCompare(right.job.title) ||
          left.job.source.provider.localeCompare(right.job.source.provider) ||
          left.job.source.boardId.localeCompare(right.job.source.boardId) ||
          left.job.source.externalId.localeCompare(right.job.source.externalId),
      )
      .slice(0, limit)
      .map(({ job }) => job);
  }

  async searchJobsPage(filter: JobSearchFilter): Promise<JobSearchPage> {
    if (filter.cursor !== undefined) {
      throw new Error('In-memory search does not support signed pagination cursors');
    }

    const jobs = await this.searchJobs(filter);

    return { jobs };
  }

  private requireRun(runId: string): SyncRun {
    const run = this.runs.get(runId);

    if (run === undefined) {
      throw new Error(`Unknown sync run ${runId}`);
    }

    return run;
  }
}
