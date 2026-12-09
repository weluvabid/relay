import { AdapterError } from '@relay/adapter-sdk';
import type { ATSAdapter } from '@relay/adapter-sdk';
import { mapWithConcurrency } from '@relay/async';
import type { BoardRegistry } from '@relay/discovery';
import type { ATSProvider } from '@relay/domain';

import { Semaphore } from './concurrency.ts';
import { IngestionError, toSyncFailure } from './errors.ts';
import { abortableSleep, DEFAULT_SYNC_OPTIONS, validateSyncOptions } from './runtime.ts';
import { fetchPageWithRetry } from './page-retry.ts';
import type { SyncBoardInput, SyncBoardResult, SyncOptions } from './types.ts';
import type { IngestionStore } from './store.ts';
import type { SyncFailure, SyncRun } from './schemas.ts';

// Page commits advance sync_runs.updated_at. The five-minute recovery window
// is comfortably above the shared HTTP client's bounded request/retry budget.
const DEFAULT_STALE_SYNC_RUN_TIMEOUT_MS = 5 * 60 * 1_000;

export interface IngestionServiceDependencies {
  readonly adapters: readonly ATSAdapter[];
  readonly registry: BoardRegistry;
  readonly store: IngestionStore;
  readonly options?: SyncOptions;
  readonly now?: () => Date;
  readonly random?: () => number;
  readonly sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

export class IngestionService {
  private readonly adapters: ReadonlyMap<ATSProvider, ATSAdapter>;
  private readonly registry: BoardRegistry;
  private readonly store: IngestionStore;
  private readonly options: Required<SyncOptions>;
  private readonly now: () => Date;
  private readonly random: () => number;
  private readonly sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  private readonly providerGates = new Map<ATSProvider, Semaphore>();
  private readonly globalGate: Semaphore;
  private readonly activeBoards = new Map<
    string,
    { readonly signal: AbortSignal; readonly promise: Promise<SyncBoardResult> }
  >();

  constructor(dependencies: IngestionServiceDependencies) {
    this.adapters = createAdapterMap(dependencies.adapters);
    this.registry = dependencies.registry;
    this.store = dependencies.store;
    this.options = { ...DEFAULT_SYNC_OPTIONS, ...dependencies.options };
    this.now = dependencies.now ?? (() => new Date());
    this.random = dependencies.random ?? Math.random;
    this.sleep = dependencies.sleep ?? abortableSleep;

    validateSyncOptions(this.options);
    this.globalGate = new Semaphore(this.options.maxConcurrentBoards);

    for (const provider of this.adapters.keys()) {
      this.providerGates.set(provider, new Semaphore(this.options.maxConcurrentPerProvider));
    }
  }

  async syncBoard(input: SyncBoardInput, signal: AbortSignal): Promise<SyncBoardResult> {
    const key = boardKey(input.provider, input.boardId);
    const active = this.activeBoards.get(key);

    if (active !== undefined) {
      if (active.signal === signal) {
        return active.promise;
      }

      return failedWithoutRun(input, {
        code: 'SYNC_ALREADY_RUNNING',
        message: `A sync is already running for ${key} under another cancellation scope`,
        retryable: true,
      });
    }

    const promise = this.runBoardSync(input, signal);

    this.activeBoards.set(key, { signal, promise });

    try {
      return await promise;
    } finally {
      if (this.activeBoards.get(key)?.promise === promise) {
        this.activeBoards.delete(key);
      }
    }
  }

  private async runBoardSync(input: SyncBoardInput, signal: AbortSignal): Promise<SyncBoardResult> {
    const key = boardKey(input.provider, input.boardId);

    try {
      const adapter = this.adapters.get(input.provider);

      if (adapter === undefined) {
        return failedWithoutRun(input, {
          code: 'UNEXPECTED',
          message: `No adapter is registered for ${input.provider}`,
          retryable: false,
        });
      }

      const gate = this.providerGates.get(input.provider);

      if (gate === undefined) {
        throw new Error(`Missing concurrency gate for ${input.provider}`);
      }

      return await gate.run(signal, () =>
        this.globalGate.run(signal, async () => {
          if (signal.aborted) {
            return cancelledWithoutRun(input);
          }

          const board = await this.registry.get(input.provider, input.boardId);

          if (board === undefined) {
            return failedWithoutRun(input, {
              code: 'BOARD_NOT_FOUND',
              message: `Unknown board ${key}`,
              retryable: false,
            });
          }

          if (board.status !== 'verified') {
            return failedWithoutRun(input, {
              code: 'SYNC_NOT_ALLOWED',
              message: `Board ${key} must be verified before ingestion`,
              retryable: false,
            });
          }

          const startedAt = this.timestamp();
          const staleBefore = new Date(
            Date.parse(startedAt) - DEFAULT_STALE_SYNC_RUN_TIMEOUT_MS,
          ).toISOString();

          const resumedRun = await this.store.resumeStaleRun({
            provider: input.provider,
            boardId: input.boardId,
            staleBefore,
            claimedAt: startedAt,
          });
          const run =
            resumedRun ??
            (await this.store.tryCreateRun({
              provider: input.provider,
              boardId: input.boardId,
              startedAt,
            }));

          if (run === undefined) {
            return failedWithoutRun(input, {
              code: 'SYNC_ALREADY_RUNNING',
              message: `A sync is already running for ${key}`,
              retryable: true,
            });
          }

          return this.executeRun(
            adapter,
            {
              provider: board.provider,
              boardId: board.boardId,
              providerBoardId: board.providerBoardId,
              ...(board.companyName === undefined ? {} : { companyName: board.companyName }),
              ...(board.careerSiteUrl === undefined ? {} : { careerSiteUrl: board.careerSiteUrl }),
            },
            run,
            signal,
          );
        }),
      );
    } catch (error) {
      if (isAbortError(error, signal)) {
        return cancelledWithoutRun(input);
      }

      return failedWithoutRun(input, toSyncFailure(error));
    }
  }

  async syncVerifiedBoards(
    signal: AbortSignal,
    onResult?: (result: SyncBoardResult, index: number) => void,
  ): Promise<readonly SyncBoardResult[]> {
    const boards = await this.registry.list({ status: 'verified' });

    return this.syncBoards(
      boards.map(({ provider, boardId }) => ({ provider, boardId })),
      signal,
      onResult,
    );
  }

  async syncBoards(
    inputs: readonly SyncBoardInput[],
    signal: AbortSignal,
    onResult?: (result: SyncBoardResult, index: number) => void,
  ): Promise<readonly SyncBoardResult[]> {
    const groups = new Map<
      ATSProvider,
      Array<{ readonly input: SyncBoardInput; readonly index: number }>
    >();

    for (const [index, input] of inputs.entries()) {
      const group = groups.get(input.provider) ?? [];

      group.push({ input, index });
      groups.set(input.provider, group);
    }

    const results = new Array<SyncBoardResult>(inputs.length);
    const batches = await Promise.all(
      [...groups.values()].map((group) =>
        mapWithConcurrency(
          group,
          this.options.maxConcurrentPerProvider,
          async ({ input, index }) => {
            const result = await this.syncBoard(input, signal);

            onResult?.(result, index);

            return { index, result };
          },
        ),
      ),
    );

    for (const batch of batches) {
      for (const item of batch) {
        results[item.index] = item.result;
      }
    }

    return results;
  }

  private async executeRun(
    adapter: ATSAdapter,
    board: {
      readonly provider: ATSProvider;
      readonly boardId: string;
      readonly providerBoardId: string;
      readonly companyName?: string;
      readonly careerSiteUrl?: string;
    },
    initialRun: SyncRun,
    signal: AbortSignal,
  ): Promise<SyncBoardResult> {
    let cursor: string | undefined = initialRun.nextCursor;
    const seenCursors = new Set<string>(cursor === undefined ? [] : [cursor]);
    let run = initialRun;

    try {
      while (true) {
        if (signal.aborted) {
          throw new AdapterError(
            adapter.provider,
            'fetch-jobs',
            'ABORTED',
            'Ingestion was cancelled by the caller',
          );
        }

        const page = await fetchPageWithRetry(
          adapter,
          {
            provider: board.provider,
            boardId: board.providerBoardId,
            ...(board.companyName === undefined ? {} : { companyName: board.companyName }),
            ...(board.careerSiteUrl === undefined ? {} : { careerSiteUrl: board.careerSiteUrl }),
          },
          cursor,
          signal,
          this.options,
          this.random,
          this.sleep,
        );

        if (page.nextCursor !== undefined) {
          if (page.nextCursor === cursor || seenCursors.has(page.nextCursor)) {
            throw new IngestionError(
              'INVALID_PAGE',
              `Provider ${adapter.provider} repeated a pagination cursor`,
              false,
            );
          }
        }

        if (signal.aborted) {
          throw new AdapterError(
            adapter.provider,
            'fetch-jobs',
            'ABORTED',
            'Ingestion was cancelled before the page could be committed',
          );
        }

        run = await this.store.commitPage(run.id, {
          ...(cursor === undefined ? {} : { cursor }),
          jobs: page.jobs.map((job) => ({
            ...job,
            source: { ...job.source, boardId: board.boardId },
          })),
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
          committedAt: this.timestamp(),
          leaseGeneration: run.leaseGeneration,
        });

        if (page.nextCursor === undefined) {
          break;
        }

        if (run.pagesFetched >= this.options.maxPagesPerBoard) {
          throw new IngestionError(
            'PAGE_LIMIT_EXCEEDED',
            `Board exceeded the ${this.options.maxPagesPerBoard}-page sync limit`,
            false,
          );
        }

        seenCursors.add(page.nextCursor);
        cursor = page.nextCursor;
      }

      if (signal.aborted) {
        throw new AdapterError(
          adapter.provider,
          'fetch-jobs',
          'ABORTED',
          'Ingestion was cancelled before completion',
        );
      }

      const completedAt = this.timestamp();

      run = await this.store.finishRun(run.id, {
        status: 'succeeded',
        completedAt,
        leaseGeneration: run.leaseGeneration,
      });

      try {
        await this.registry.recordSuccessfulSync(
          board.provider,
          board.boardId,
          completedAt,
          run.uniqueJobsFetched,
        );
      } catch {
        return {
          provider: board.provider,
          boardId: board.boardId,
          status: 'succeeded',
          run,
          warning: 'Sync completed, but board metadata could not be updated',
        };
      }

      return {
        provider: board.provider,
        boardId: board.boardId,
        status: 'succeeded',
        run,
      };
    } catch (error) {
      const failure = isAbortError(error, signal)
        ? {
            code: 'ABORTED' as const,
            message: 'Ingestion was cancelled',
            retryable: false,
          }
        : toSyncFailure(error);
      const status = failure.code === 'ABORTED' ? 'cancelled' : 'failed';
      const completedAt = this.timestamp();

      run = await this.store.finishRun(run.id, {
        status,
        completedAt,
        leaseGeneration: run.leaseGeneration,
        failure,
      });

      return {
        provider: board.provider,
        boardId: board.boardId,
        status,
        run,
        failure,
      };
    }
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

function createAdapterMap(adapters: readonly ATSAdapter[]): ReadonlyMap<ATSProvider, ATSAdapter> {
  const result = new Map<ATSProvider, ATSAdapter>();

  for (const adapter of adapters) {
    if (result.has(adapter.provider)) {
      throw new Error(`Duplicate adapter registration for ${adapter.provider}`);
    }

    result.set(adapter.provider, adapter);
  }

  return result;
}

function boardKey(provider: ATSProvider, boardId: string): string {
  return JSON.stringify([provider, boardId]);
}

function failedWithoutRun(input: SyncBoardInput, failure: SyncFailure): SyncBoardResult {
  return {
    provider: input.provider,
    boardId: input.boardId,
    status: 'failed',
    failure,
  };
}

function cancelledWithoutRun(input: SyncBoardInput): SyncBoardResult {
  return {
    provider: input.provider,
    boardId: input.boardId,
    status: 'cancelled',
    failure: {
      code: 'ABORTED',
      message: 'Sync was cancelled before it started',
      retryable: false,
    },
  };
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    (error instanceof AdapterError && error.code === 'ABORTED') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}
