import * as z from 'zod';

import { AdapterError, AdapterPageSchema } from '@relay/adapter-sdk';
import type { ATSAdapter, AdapterExecutionContext } from '@relay/adapter-sdk';
import { mapWithConcurrency } from '@relay/adapter-utils';
import type { BoardRegistry } from '@relay/discovery';
import type { ATSProvider } from '@relay/domain';

import { IngestionError, toSyncFailure } from './errors.ts';
import type { SyncBoardInput, SyncBoardResult, SyncOptions } from './types.ts';
import type { IngestionStore } from './store.ts';
import type { SyncFailure, SyncRun } from './schemas.ts';

const DEFAULT_OPTIONS: Required<SyncOptions> = {
  maxConcurrentBoards: 4,
  maxConcurrentPerProvider: 2,
  maxPagesPerBoard: 1_000,
  maxAttemptsPerPage: 3,
  retryBaseDelayMs: 250,
  retryMaxDelayMs: 5_000,
};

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
    this.options = { ...DEFAULT_OPTIONS, ...dependencies.options };
    this.now = dependencies.now ?? (() => new Date());
    this.random = dependencies.random ?? Math.random;
    this.sleep = dependencies.sleep ?? abortableSleep;
    this.globalGate = new Semaphore(this.options.maxConcurrentBoards);

    validateOptions(this.options);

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
        retryable: false,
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
          const run = await this.store.createRun({
            provider: input.provider,
            boardId: input.boardId,
            startedAt,
          });

          return this.executeRun(
            adapter,
            {
              provider: board.provider,
              boardId: board.boardId,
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

  async syncVerifiedBoards(signal: AbortSignal): Promise<readonly SyncBoardResult[]> {
    const boards = await this.registry.list({ status: 'verified' });

    return this.syncBoards(
      boards.map(({ provider, boardId }) => ({ provider, boardId })),
      signal,
    );
  }

  async syncBoards(
    inputs: readonly SyncBoardInput[],
    signal: AbortSignal,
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
          async ({ input, index }) => ({
            index,
            result: await this.syncBoard(input, signal),
          }),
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
      readonly companyName?: string;
      readonly careerSiteUrl?: string;
    },
    initialRun: SyncRun,
    signal: AbortSignal,
  ): Promise<SyncBoardResult> {
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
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

        const page = await this.fetchPageWithRetry(
          adapter,
          {
            provider: board.provider,
            boardId: board.boardId,
            ...(board.companyName === undefined ? {} : { companyName: board.companyName }),
            ...(board.careerSiteUrl === undefined ? {} : { careerSiteUrl: board.careerSiteUrl }),
          },
          cursor,
          signal,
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
          jobs: page.jobs,
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
          committedAt: this.timestamp(),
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

  private async fetchPageWithRetry(
    adapter: ATSAdapter,
    board: {
      readonly provider: ATSProvider;
      readonly boardId: string;
      readonly companyName?: string;
      readonly careerSiteUrl?: string;
    },
    cursor: string | undefined,
    signal: AbortSignal,
  ) {
    let attempt = 0;

    while (true) {
      if (signal.aborted) {
        throw new AdapterError(
          adapter.provider,
          'fetch-jobs',
          'ABORTED',
          'Ingestion was cancelled by the caller',
        );
      }

      attempt += 1;

      try {
        const rawPage = await adapter.fetchJobs(board, cursor, {
          signal,
        } satisfies AdapterExecutionContext);

        const page = AdapterPageSchema.parse(rawPage);

        if (adapter.capabilities.pagination === 'none' && page.nextCursor !== undefined) {
          throw new IngestionError(
            'INVALID_PAGE',
            'Adapter declared no pagination but returned a next cursor',
            false,
          );
        }

        for (const job of page.jobs) {
          if (job.source.provider !== board.provider || job.source.boardId !== board.boardId) {
            throw new IngestionError(
              'INVALID_PAGE',
              'Adapter returned a job for a different provider or board',
              false,
            );
          }
        }

        return page;
      } catch (error) {
        if (
          error instanceof AdapterError &&
          error.retryable &&
          attempt < this.options.maxAttemptsPerPage &&
          !signal.aborted
        ) {
          const exponentialCap = Math.min(
            this.options.retryMaxDelayMs,
            this.options.retryBaseDelayMs * 2 ** (attempt - 1),
          );

          if (
            error.retryAfterMs !== undefined &&
            error.retryAfterMs > this.options.retryMaxDelayMs
          ) {
            throw error;
          }

          const randomValue = Math.min(1 - Number.EPSILON, Math.max(0, this.random()));
          const delay = error.retryAfterMs ?? Math.floor(randomValue * (exponentialCap + 1));

          await this.sleep(delay, signal);
          continue;
        }

        if (
          !(error instanceof AdapterError) &&
          error instanceof Error &&
          error.name === 'AbortError'
        ) {
          throw new AdapterError(
            adapter.provider,
            'fetch-jobs',
            'ABORTED',
            'Ingestion request was aborted',
            { cause: error },
          );
        }

        if (error instanceof z.ZodError) {
          throw new IngestionError('INVALID_PAGE', 'Adapter returned an invalid page', false, {
            cause: error,
          });
        }

        throw error;
      }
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

function validateOptions(options: Required<SyncOptions>): void {
  const positiveOptions: readonly [string, number][] = [
    ['maxConcurrentBoards', options.maxConcurrentBoards],
    ['maxConcurrentPerProvider', options.maxConcurrentPerProvider],
    ['maxPagesPerBoard', options.maxPagesPerBoard],
    ['maxAttemptsPerPage', options.maxAttemptsPerPage],
    ['retryBaseDelayMs', options.retryBaseDelayMs],
    ['retryMaxDelayMs', options.retryMaxDelayMs],
  ];

  for (const [name, value] of positiveOptions) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`${name} must be a positive safe integer`);
    }
  }

  if (options.retryMaxDelayMs < options.retryBaseDelayMs) {
    throw new RangeError('retryMaxDelayMs must be greater than or equal to retryBaseDelayMs');
  }

  if (options.retryMaxDelayMs > 2_147_483_647) {
    throw new RangeError('retryMaxDelayMs must not exceed the Node.js timer limit');
  }
}

async function abortableSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw new IngestionError('ABORTED', 'Retry delay was cancelled', false);
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);

    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new IngestionError('ABORTED', 'Retry delay was cancelled', false));
    };

    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface SemaphoreWaiter {
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
}

class Semaphore {
  private active = 0;
  private readonly waiters: SemaphoreWaiter[] = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  async run<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    const release = await this.acquire(signal);

    try {
      return await operation();
    } finally {
      release();
    }
  }

  private acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) {
      return Promise.reject(new IngestionError('ABORTED', 'Concurrency wait was cancelled', false));
    }

    if (this.active < this.limit) {
      this.active += 1;

      return Promise.resolve(this.createRelease());
    }

    return new Promise((resolve, reject) => {
      const waiter: SemaphoreWaiter = {
        resolve: () => resolve(this.createRelease()),
        reject,
        signal,
        onAbort: () => {
          const index = this.waiters.indexOf(waiter);

          if (index !== -1) {
            this.waiters.splice(index, 1);
          }

          reject(new IngestionError('ABORTED', 'Concurrency wait was cancelled', false));
        },
      };

      this.waiters.push(waiter);
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    });
  }

  private createRelease(): () => void {
    let released = false;

    return () => {
      if (released) {
        return;
      }

      released = true;

      while (this.waiters.length > 0) {
        const waiter = this.waiters.shift();

        if (waiter === undefined) {
          continue;
        }

        waiter.signal.removeEventListener('abort', waiter.onAbort);

        if (waiter.signal.aborted) {
          waiter.reject(new IngestionError('ABORTED', 'Concurrency wait was cancelled', false));
          continue;
        }

        waiter.resolve();

        return;
      }

      this.active -= 1;
    };
  }
}
