import { spinner } from '@clack/prompts';
import type { RelayApplication } from '@relay/application';
import type { BoardRecord } from '@relay/discovery';

import { browseSyncFailures } from './screens.ts';

export async function syncSelectedBoards(
  application: RelayApplication,
  boards: readonly BoardRecord[],
  signal: AbortSignal,
  showProgress = true,
): Promise<void> {
  const task = spinner();
  let completed = 0;
  const progressInterval = Math.max(1, Math.ceil(boards.length / 100));

  if (showProgress) task.start(`Synchronizing ${boards.length} verified board(s)`);

  let outcomes: Awaited<ReturnType<RelayApplication['jobs']['syncBoards']>>;

  try {
    outcomes = await application.jobs.syncBoards(
      boards.map(({ provider, boardId }) => ({ provider, boardId })),
      signal,
      () => {
        completed += 1;

        if (showProgress && (completed % progressInterval === 0 || completed === boards.length)) {
          task.message(`Syncing boards · ${completed}/${boards.length} completed`);
        }
      },
    );
  } catch (error) {
    if (showProgress) {
      task.stop('Synchronization interrupted');
    }

    throw error;
  }

  const succeededOutcomes = outcomes.filter((outcome) => outcome.status === 'succeeded');
  const succeeded = succeededOutcomes.length;
  const failed = outcomes.length - succeeded;
  const jobRecordsFetched = succeededOutcomes.reduce(
    (total, outcome) => total + (outcome.run?.jobsFetched ?? 0),
    0,
  );

  if (showProgress) {
    task.stop(
      `Synchronization complete: ${succeeded} succeeded · ${failed} failed · ` +
        `${jobRecordsFetched.toLocaleString('en-US')} job records fetched`,
    );
  }

  if (failed > 0) {
    await browseSyncFailures(
      outcomes.filter((outcome) => outcome.status !== 'succeeded'),
      signal,
    );
  }
}

export async function syncAllVerifiedBoards(
  application: RelayApplication,
  signal: AbortSignal,
  expectedTotal: number,
  showProgress = true,
): Promise<void> {
  const task = spinner();
  let completed = 0;
  let succeeded = 0;
  let failed = 0;
  let cancelled = 0;
  let jobsFetched = 0;
  let lastProgressPercentage = -1;

  if (showProgress) {
    task.start(`Starting sync · ${expectedTotal.toLocaleString('en-US')} verified boards`);
  }

  try {
    const outcomes = await application.jobs.syncVerifiedBoards(signal, (outcome) => {
      completed += 1;

      if (outcome.status === 'succeeded') {
        succeeded += 1;
        jobsFetched += outcome.run?.jobsFetched ?? 0;
      } else if (outcome.status === 'cancelled') {
        cancelled += 1;
      } else {
        failed += 1;
      }

      const percentage = Math.min(100, Math.floor((completed / Math.max(1, expectedTotal)) * 100));

      if (showProgress && (percentage !== lastProgressPercentage || completed === expectedTotal)) {
        lastProgressPercentage = percentage;
        task.message(
          `Syncing verified boards · ${completed.toLocaleString('en-US')}/` +
            `${expectedTotal.toLocaleString('en-US')}` +
            ` (${percentage}%) · ${succeeded.toLocaleString('en-US')} succeeded` +
            ` · ${failed.toLocaleString('en-US')} failed` +
            ` · ${jobsFetched.toLocaleString('en-US')} jobs fetched`,
        );
      }
    });

    succeeded = outcomes.filter((outcome) => outcome.status === 'succeeded').length;
    failed = outcomes.filter((outcome) => outcome.status === 'failed').length;
    cancelled = outcomes.filter((outcome) => outcome.status === 'cancelled').length;
    jobsFetched = outcomes.reduce(
      (totalJobs, outcome) =>
        totalJobs + (outcome.status === 'succeeded' ? (outcome.run?.jobsFetched ?? 0) : 0),
      0,
    );

    if (showProgress) {
      const cancelledSummary =
        cancelled > 0 ? ` · ${cancelled.toLocaleString('en-US')} cancelled` : '';

      task.stop(
        `Sync finished · ${succeeded.toLocaleString('en-US')} succeeded · ` +
          `${failed.toLocaleString('en-US')} failed${cancelledSummary} · ` +
          `${jobsFetched.toLocaleString('en-US')} jobs fetched`,
      );
    }

    if (failed > 0) {
      await browseSyncFailures(
        outcomes.filter((outcome) => outcome.status === 'failed'),
        signal,
      );
    }
  } catch (error) {
    if (showProgress) {
      task.stop(`Sync interrupted · ${completed.toLocaleString('en-US')} boards completed`);
    }

    throw error;
  }
}
