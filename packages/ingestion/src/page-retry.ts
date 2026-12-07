import * as z from 'zod';

import { AdapterError, AdapterPageSchema } from '@relay/adapter-sdk';
import type { ATSAdapter, AdapterExecutionContext, AdapterPage } from '@relay/adapter-sdk';
import type { ATSProvider } from '@relay/domain';

import { IngestionError } from './errors.ts';
import type { SyncOptions } from './types.ts';

export interface IngestionBoard {
  readonly provider: ATSProvider;
  readonly boardId: string;
  readonly companyName?: string;
  readonly careerSiteUrl?: string;
}

export async function fetchPageWithRetry(
  adapter: ATSAdapter,
  board: IngestionBoard,
  cursor: string | undefined,
  signal: AbortSignal,
  options: Required<SyncOptions>,
  random: () => number,
  sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>,
): Promise<AdapterPage> {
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
        attempt < options.maxAttemptsPerPage &&
        !signal.aborted
      ) {
        const exponentialCap = Math.min(
          options.retryMaxDelayMs,
          options.retryBaseDelayMs * 2 ** (attempt - 1),
        );

        if (error.retryAfterMs !== undefined && error.retryAfterMs > options.retryMaxDelayMs) {
          throw error;
        }

        const randomValue = Math.min(1 - Number.EPSILON, Math.max(0, random()));
        const delay = error.retryAfterMs ?? Math.floor(randomValue * (exponentialCap + 1));

        await sleep(delay, signal);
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
