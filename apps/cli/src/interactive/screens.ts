import { confirm, note, select } from '@clack/prompts';
import type { RelayApplication } from '@relay/application';
import type { SyncBoardResult } from '@relay/ingestion';

import { take } from './prompts.ts';
import { classifySyncFailure, summarizeSyncFailures } from '../sync-failures.ts';
import { DEFAULT_RELAY_SETTINGS } from '../settings.ts';
import type { RelaySettings, RelaySettingsStore } from '../settings.ts';
import { browseArrayPages } from './pagination-screen.ts';

export async function showSettingsMenu(
  settings: RelaySettingsStore,
  signal: AbortSignal,
): Promise<void> {
  note(
    `${settings.path}\n` +
      'Board slug changes remain review-only; automatic migration requires verified ' +
      'board-identity evidence.',
    'Settings file · Board identity safety',
  );

  while (!signal.aborted) {
    const current = settings.current;
    const selection = take(
      await select({
        message: 'Settings',
        signal,
        options: [
          {
            value: 'global',
            label: `Global sync concurrency · ${current.sync.maxConcurrentBoards}`,
            hint: '1–32 boards',
          },
          {
            value: 'provider',
            label: `Per-provider concurrency · ${current.sync.maxConcurrentPerProvider}`,
            hint: '1–8 boards per ATS',
          },
          {
            value: 'catalog',
            label: `Catalog refresh · ${current.automation.catalogRefresh}`,
          },
          {
            value: 'progress',
            label: `Sync progress display · ${current.terminal.showProgress ? 'On' : 'Off'}`,
          },
          {
            value: 'diagnostics',
            label: `Verbose diagnostics · ${current.terminal.verboseDiagnostics ? 'On' : 'Off'}`,
          },
          { value: 'reset', label: 'Reset all settings to defaults' },
          { value: 'back', label: 'Back' },
        ],
      }),
    );

    if (selection === undefined || selection === 'back') return;

    if (selection === 'reset') {
      const approved = take(
        await confirm({
          message: 'Reset all Relay settings to their defaults?',
          signal,
          initialValue: false,
        }),
      );

      if (approved === undefined) return;

      if (approved === true) {
        await settings.update(DEFAULT_RELAY_SETTINGS);
        note(`Defaults restored. Settings file: ${settings.path}`, 'Settings reset');
      }

      continue;
    }

    if (selection === 'global' || selection === 'provider') {
      const isGlobal = selection === 'global';
      const currentValue = isGlobal
        ? current.sync.maxConcurrentBoards
        : current.sync.maxConcurrentPerProvider;
      const values = isGlobal ? [1, 2, 4, 8, 12, 16, 24, 32] : [1, 2, 3, 4, 6, 8];
      const chosen = take(
        await select({
          message: isGlobal ? 'Maximum boards syncing concurrently' : 'Maximum boards per provider',
          signal,
          options: values.map((value) => ({
            value: String(value),
            label: `${value}${value === currentValue ? ' · current' : ''}`,
          })),
        }),
      );

      if (chosen === undefined) return;

      const value = Number(chosen);

      await settings.update({
        ...current,
        sync: isGlobal
          ? { ...current.sync, maxConcurrentBoards: value }
          : { ...current.sync, maxConcurrentPerProvider: value },
      });
      note(
        'Saved. Restart Relay to apply concurrency changes to the running sync engine.',
        'Settings updated',
      );
      continue;
    }

    if (selection === 'catalog') {
      const chosen = take(
        await select({
          message: 'When should Relay refresh source catalogs?',
          signal,
          options: [
            {
              value: 'ask',
              label: `Ask every time${current.automation.catalogRefresh === 'ask' ? ' · current' : ''}`,
              hint: 'Recommended',
            },
            {
              value: 'automatic',
              label: `Automatically refresh${
                current.automation.catalogRefresh === 'automatic' ? ' · current' : ''
              }`,
            },
            {
              value: 'manual',
              label: `Never download automatically${
                current.automation.catalogRefresh === 'manual' ? ' · current' : ''
              }`,
            },
          ],
        }),
      );

      if (chosen === undefined) return;

      await settings.update({
        ...current,
        automation: {
          ...current.automation,
          catalogRefresh: chosen as RelaySettings['automation']['catalogRefresh'],
        },
      });
      continue;
    }

    if (selection === 'progress') {
      await settings.update({
        ...current,
        terminal: { ...current.terminal, showProgress: !current.terminal.showProgress },
      });
      continue;
    }

    if (selection === 'diagnostics') {
      await settings.update({
        ...current,
        terminal: {
          ...current.terminal,
          verboseDiagnostics: !current.terminal.verboseDiagnostics,
        },
      });
      note(
        'Verbose diagnostics preference applies when Relay is started again.',
        'Settings updated',
      );
    }
  }
}
export async function browseSyncFailures(
  results: readonly SyncBoardResult[],
  signal: AbortSignal,
): Promise<void> {
  const failures = results.map(classifySyncFailure);
  const categories = summarizeSyncFailures(failures);
  const categorySummary = categories
    .map((category) => `${category.label} · ${category.count}`)
    .join('\n');

  note(
    categorySummary,
    `Failure classification · ${failures.length} boards · ${categories.length} categories`,
  );

  await browseArrayPages({
    items: failures,
    pageSize: 10,
    title: 'Needs attention',
    message: 'Review failed boards',
    emptyMessage: 'No failed boards.',
    signal,
    renderItem(failure, index) {
      const number = String(index + 1).padStart(2, ' ');
      const code = failure.result.failure?.code ?? 'UNKNOWN';
      const retryable = failure.retryable ? ' · retryable' : '';

      return [
        `${number}. ${failure.result.provider}/${failure.result.boardId} · ` +
          `${failure.label}${retryable}`,
        `    ${code}: ${failure.message}`,
        `    Next: ${failure.guidance}`,
      ].join('\n');
    },
  });
}

export async function browseConnectedBoards(
  application: RelayApplication,
  signal: AbortSignal,
  totalBoards: number,
): Promise<void> {
  const pageSize = 20;
  let offset = 0;

  while (!signal.aborted) {
    // Fetch one sentinel row to determine whether another page exists.
    const rows = await application.boards.listBoards({
      limit: pageSize + 1,
      offset,
      order: 'provider',
    });
    const visible = rows.slice(0, pageSize);
    const summary = visible
      .map((board, index) =>
        [
          `${String(offset + index + 1).padStart(4, ' ')}. ${board.companyName ?? board.boardId}`,
          `      ${board.provider} · ${board.status} · ` +
            `${(board.jobCount ?? 0).toLocaleString('en-US')} listings`,
        ].join('\n'),
      )
      .join('\n');

    note(
      summary || 'No boards connected yet.',
      `Connected boards · ${
        visible.length === 0 ? '0 boards' : `${offset + 1}–${offset + visible.length}`
      } · ${totalBoards.toLocaleString('en-US')} total`,
    );

    const navigation = take(
      await select({
        message: 'Browse connected boards',
        signal,
        options: [
          ...visible.map((board, index) => ({
            value: `board:${index}`,
            label: `${board.companyName ?? board.boardId} · ${board.provider}`,
            hint: `${board.status} · ${board.jobCount ?? 0} jobs`,
          })),
          ...(offset > 0 ? [{ value: 'previous', label: 'Previous 20 boards' }] : []),
          ...(rows.length > pageSize ? [{ value: 'next', label: 'Next 20 boards' }] : []),
          { value: 'back', label: 'Back to workspace' },
        ],
      }),
    );

    if (navigation === 'next') {
      offset += visible.length;
      continue;
    }

    if (navigation === 'previous') {
      offset = Math.max(0, offset - pageSize);
      continue;
    }

    if (navigation?.startsWith('board:')) {
      const selectedIndex = Number(navigation.slice('board:'.length));
      const board = visible[selectedIndex];

      if (board !== undefined) {
        const details = [
          `${board.provider}/${board.boardId}`,
          `Status · ${board.status}`,
          `Jobs · ${(board.jobCount ?? 0).toLocaleString('en-US')}`,
          `Company · ${board.companyName ?? 'Not supplied'}`,
          `Career URL · ${board.careerSiteUrl ?? 'Not supplied'}`,
          `Last verified · ${board.lastVerifiedAt ?? 'Never'}`,
          `Last successful sync · ${board.lastSuccessfulSyncAt ?? 'Never'}`,
          `Last failure · ${board.lastFailureMessage ?? 'None'}`,
          `Source URLs\n${board.sourceUrls.map((url) => `  ${url}`).join('\n') || '  None'}`,
        ].join('\n');

        note(details, 'Board details');
        const next = take(
          await select({
            message: 'Board details',
            signal,
            options: [
              { value: 'boards', label: 'Back to connected boards' },
              { value: 'home', label: 'Back to workspace' },
            ],
          }),
        );

        if (next === 'home') return;
      }

      continue;
    }

    return;
  }
}
export async function browseSyncHistory(
  application: RelayApplication,
  signal: AbortSignal,
): Promise<void> {
  const pageSize = 20;
  let offset = 0;

  while (!signal.aborted) {
    const rows = await application.jobs.listSyncRuns({ limit: pageSize + 1, offset });
    const visible = rows.slice(0, pageSize);
    const summary = visible
      .map((run, index) => {
        const completed = run.completedAt ?? 'Still running';

        return [
          `${String(offset + index + 1).padStart(4, ' ')}. ` +
            `${run.provider}/${run.boardId} · ${run.status}`,
          `      ${run.jobsFetched.toLocaleString('en-US')} jobs · ${completed}`,
        ].join('\n');
      })
      .join('\n');

    note(
      summary || 'No sync runs recorded yet.',
      `Sync history · ${
        visible.length === 0 ? 'empty' : `${offset + 1}–${offset + visible.length}`
      } · page ${Math.floor(offset / pageSize) + 1}` +
        `${rows.length > pageSize ? ' · more available' : ''}`,
    );

    const navigation = take(
      await select({
        message: 'Inspect sync history',
        signal,
        options: [
          ...visible.map((run) => ({
            value: `run:${run.id}`,
            label: `${run.provider}/${run.boardId} · ${run.status}`,
            hint: `${run.jobsFetched.toLocaleString('en-US')} jobs`,
          })),
          ...(offset > 0 ? [{ value: 'previous', label: 'Previous 20 runs' }] : []),
          ...(rows.length > pageSize ? [{ value: 'next', label: 'Next 20 runs' }] : []),
          { value: 'back', label: 'Back to workspace' },
        ],
      }),
    );

    if (navigation === 'next') {
      offset += visible.length;
      continue;
    }

    if (navigation === 'previous') {
      offset = Math.max(0, offset - pageSize);
      continue;
    }

    if (navigation?.startsWith('run:')) {
      const run = await application.jobs.getSyncRun(navigation.slice('run:'.length));

      if (run !== undefined) {
        note(
          [
            `Run · ${run.id}`,
            `Board · ${run.provider}/${run.boardId}`,
            `Status · ${run.status}`,
            `Started · ${run.startedAt}`,
            `Completed · ${run.completedAt ?? 'Not completed'}`,
            `Pages fetched · ${run.pagesFetched.toLocaleString('en-US')}`,
            `Jobs fetched · ${run.jobsFetched.toLocaleString('en-US')}`,
            `Unique jobs · ${run.uniqueJobsFetched.toLocaleString('en-US')}`,
            ...(run.failure === undefined
              ? []
              : [
                  `Failure · ${run.failure.code}`,
                  run.failure.message,
                  `Retryable · ${run.failure.retryable}`,
                  `Category · ${
                    classifySyncFailure({
                      provider: run.provider,
                      boardId: run.boardId,
                      status: 'failed',
                      failure: run.failure,
                    }).label
                  }`,
                ]),
          ].join('\n'),
          'Sync run details',
        );
        const next = take(
          await select({
            message: 'Sync run details',
            signal,
            options: [
              { value: 'history', label: 'Back to sync history' },
              { value: 'home', label: 'Back to workspace' },
            ],
          }),
        );

        if (next === 'home') return;
      }

      continue;
    }

    return;
  }
}
