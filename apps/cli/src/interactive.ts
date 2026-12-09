import { confirm, intro, log, note, outro, select, text } from '@clack/prompts';
import type { RelayApplication } from '@relay/application';

import { connectCompanies } from './interactive/connect.ts';
import { take } from './interactive/prompts.ts';
import { syncAllVerifiedBoards } from './interactive/sync.ts';
import type { InteractiveOptions } from './interactive/connect.ts';
import {
  browseConnectedBoards,
  browseSyncHistory,
  showSettingsMenu,
} from './interactive/screens.ts';
import type { RelaySettingsStore } from './settings.ts';

export { showSettingsMenu };

async function showHome(
  application: RelayApplication,
  signal: AbortSignal,
  settings: RelaySettingsStore,
): Promise<void> {
  intro('Relay');

  while (!signal.aborted) {
    const workspace = await application.boards.getWorkspaceStats();

    note(
      [
        `${workspace.totalBoards.toLocaleString('en-US')} connected boards · ` +
          `${workspace.verifiedBoards.toLocaleString('en-US')} verified · ` +
          `${workspace.indexedJobs.toLocaleString('en-US')} indexed listings`,
        `Sync concurrency · ${settings.current.sync.maxConcurrentBoards} global · ` +
          `${settings.current.sync.maxConcurrentPerProvider} per provider`,
      ].join('\n'),
      'Local workspace',
    );

    const action = take(
      await select({
        message: 'What would you like to do?',
        signal,
        options: [
          { value: 'connect', label: 'Connect job boards' },
          {
            value: 'sync',
            label: 'Sync verified boards',
            hint: `${workspace.verifiedBoards.toLocaleString('en-US')} verified`,
          },
          { value: 'search', label: 'Search jobs' },
          {
            value: 'boards',
            label: 'Browse connected boards',
            hint: `${workspace.totalBoards.toLocaleString('en-US')} total`,
          },
          { value: 'history', label: 'Sync history' },
          { value: 'settings', label: 'Settings', hint: 'Performance, automation and terminal' },
          { value: 'exit', label: 'Exit' },
        ],
      }),
    );

    if (action === undefined || action === 'exit') break;

    if (action === 'connect') {
      await connectCompanies(application, { signal, settings });

      if (process.exitCode === 130) break;

      continue;
    }

    if (action === 'sync') {
      if (workspace.verifiedBoards === 0) {
        log.info('No verified boards are available. Connect and verify boards first.');
        continue;
      }

      const approved = take(
        await confirm({
          message: `Sync all ${workspace.verifiedBoards.toLocaleString('en-US')} verified boards?`,
          signal,
          initialValue: true,
        }),
      );

      // `false` is an explicit No and must return to the workspace.
      // `undefined` is the cancellation sentinel handled by `take()`.
      if (approved === undefined) break;

      if (approved) {
        await syncAllVerifiedBoards(
          application,
          signal,
          workspace.verifiedBoards,
          settings.current.terminal.showProgress,
        );
      }

      continue;
    }

    if (action === 'search') {
      const query = take(
        await text({
          message: 'What job are you looking for?',
          signal,
          placeholder: 'e.g. Senior frontend engineer',
          validate(value) {
            return typeof value !== 'string' || value.trim().length === 0
              ? 'Enter a job title or keyword.'
              : undefined;
          },
        }),
      );

      if (query === undefined) break;

      const cursors: (string | undefined)[] = [undefined];
      let pageIndex = 0;

      while (!signal.aborted) {
        const cursor = cursors[pageIndex];
        const page = await application.jobs.searchJobsPage({
          query,
          limit: 20,
          ...(cursor === undefined ? {} : { cursor }),
        });
        const summary = page.jobs
          .map((job, index) => {
            const location =
              job.locations[0]?.name ??
              job.locations[0]?.city ??
              job.locations[0]?.countryCode ??
              'Location not specified';

            return [
              `${String(pageIndex * 20 + index + 1).padStart(2, ' ')}. ${job.title}`,
              `   ${job.source.provider} · ${location}`,
            ].join('\n');
          })
          .join('\n');

        note(
          summary || 'No matching jobs found.',
          `Search · "${query}" · page ${pageIndex + 1} · ${page.jobs.length} results`,
        );

        if (page.nextCursor === undefined) {
          note('You have reached the end of these results.', 'End of results');
        }

        const options = [
          ...(pageIndex > 0 ? [{ value: 'previous' as const, label: 'Previous 20 results' }] : []),
          ...(page.nextCursor === undefined
            ? []
            : [{ value: 'next' as const, label: 'Next 20 results' }]),
          { value: 'home' as const, label: 'Back to workspace' },
        ];
        const navigation = take(
          await select({
            message: 'Browse results',
            signal,
            options,
          }),
        );

        if (navigation === 'next' && page.nextCursor !== undefined) {
          cursors[pageIndex + 1] = page.nextCursor;
          pageIndex += 1;
          continue;
        }

        if (navigation === 'previous') {
          pageIndex = Math.max(0, pageIndex - 1);
          continue;
        }

        break;
      }

      continue;
    }

    if (action === 'settings') {
      await showSettingsMenu(settings, signal);

      if (process.exitCode === 130) break;

      continue;
    }

    if (action === 'boards') {
      await browseConnectedBoards(application, signal, workspace.totalBoards);
      continue;
    }

    if (action === 'history') {
      await browseSyncHistory(application, signal);
      continue;
    }
  }

  outro('Relay is ready when you are.');
}

export async function runInteractiveCli(
  application: RelayApplication,
  options: InteractiveOptions,
): Promise<void> {
  if (options.initialAliases !== undefined || options.companyFile !== undefined) {
    await connectCompanies(application, options);

    return;
  }

  await showHome(application, options.signal, options.settings);
}
