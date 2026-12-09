import { randomUUID } from 'node:crypto';
import {
  autocomplete,
  autocompleteMultiselect,
  confirm,
  intro,
  log,
  multiline,
  note,
  outro,
  spinner,
} from '@clack/prompts';
import type { RelayApplication } from '@relay/application';
import { parseCareerBoardUrl } from '@relay/discovery';
import type { BoardRecord, DiscoveryCandidate } from '@relay/discovery';

import { take } from './prompts.ts';
import { normalizeCompanyAlias, resolveCompanyAliases } from '../company-directory.ts';
import type { CompanyDirectoryEntry } from '../company-directory.ts';
import {
  chooseCompanyInput,
  loadCompanyCatalog,
  parseLines,
  readCompanyFile,
  uniqueValues,
} from './catalog.ts';
import { mapSettledWithConcurrency } from '../concurrency.ts';
import type { RelaySettingsStore } from '../settings.ts';
import { browseArrayPages } from './pagination-screen.ts';
import { syncSelectedBoards } from './sync.ts';

const VERIFICATION_CONCURRENCY = 4;

export interface InteractiveOptions {
  readonly signal: AbortSignal;
  readonly initialAliases?: readonly string[];
  readonly companyFile?: string;
  readonly yes?: boolean;
  readonly settings: RelaySettingsStore;
}

async function importAndVerify(
  application: RelayApplication,
  candidates: readonly DiscoveryCandidate[],
  signal: AbortSignal,
): Promise<readonly BoardRecord[]> {
  const unique = new Map<string, DiscoveryCandidate>();

  for (const candidate of candidates) {
    unique.set(`${candidate.provider}:${candidate.boardId}`, candidate);
  }

  const records: BoardRecord[] = [];
  const values = [...unique.values()];
  const importTask = spinner();

  importTask.start(`Importing ${values.length} unique board candidate(s)`);

  try {
    for (let start = 0; start < values.length; start += 500) {
      if (signal.aborted) throw signal.reason ?? new Error('Board import aborted');

      const imported = await application.boards.importCandidates(values.slice(start, start + 500));

      records.push(...imported);
    }

    importTask.stop(`Imported ${records.length} board candidate(s)`);
  } catch (error) {
    importTask.stop('Board import failed');
    throw error;
  }

  const pending = records.filter(
    (record) => record.status === 'candidate' && record.lastCheckedAt === undefined,
  );

  if (pending.length === 0) return records;

  const task = spinner();

  task.start(`Verifying ${pending.length} board(s)`);

  let verificationCompleted = 0;
  const verificationProgressInterval = Math.max(1, Math.ceil(pending.length / 100));
  let outcomes: PromiseSettledResult<BoardRecord>[];

  try {
    outcomes = await mapSettledWithConcurrency(
      pending,
      VERIFICATION_CONCURRENCY,
      async (board, _index, operationSignal) => {
        const result = await application.boards.verifyBoard(board.provider, board.boardId, {
          signal: operationSignal,
          requestId: randomUUID(),
        });

        verificationCompleted += 1;

        if (
          verificationCompleted % verificationProgressInterval === 0 ||
          verificationCompleted === pending.length
        ) {
          task.message(`Verifying boards · ${verificationCompleted}/${pending.length} completed`);
        }

        return result;
      },
      signal,
    );
  } catch (error) {
    task.stop('Verification interrupted');
    throw error;
  }

  const updated = new Map<string, BoardRecord>();

  for (let index = 0; index < outcomes.length; index += 1) {
    const outcome = outcomes[index];
    const board = pending[index];

    if (outcome === undefined || board === undefined) continue;

    if (outcome.status === 'fulfilled') {
      updated.set(`${board.provider}:${board.boardId}`, outcome.value);
    } else {
      updated.set(`${board.provider}:${board.boardId}`, {
        ...board,
        lastFailureMessage:
          outcome.reason instanceof Error ? outcome.reason.message : 'Verification failed',
      });
    }
  }

  const verifiedCount = [...updated.values()].filter(
    (record) => record.status === 'verified',
  ).length;
  const notVerified = pending.length - verifiedCount;

  task.stop(`Verification complete: ${verifiedCount} verified · ${notVerified} not verified`);

  return records.map((record) => updated.get(`${record.provider}:${record.boardId}`) ?? record);
}

async function reviewBoardSelection(
  candidates: readonly DiscoveryCandidate[],
  signal: AbortSignal,
): Promise<readonly DiscoveryCandidate[] | undefined> {
  const searchIndex = new Map(
    candidates.map((candidate) => {
      const key = `${candidate.provider}:${candidate.boardId}`;
      const searchable = normalizeCompanyAlias(
        `${candidate.companyName ?? ''} ${candidate.boardId} ` +
          `${candidate.provider}:${candidate.boardId}`,
      );

      return [key, searchable];
    }),
  );
  const excluded = take(
    await autocompleteMultiselect({
      message: 'Exclude any board candidates? Select none to keep all boards.',
      signal,
      placeholder: 'Search company, provider or board ID...',
      maxItems: 12,
      required: false,
      options: candidates.map((candidate) => ({
        value: `${candidate.provider}:${candidate.boardId}`,
        label: `${candidate.companyName ?? candidate.boardId} · ${candidate.provider}`,
        hint: candidate.boardId,
      })),
      filter(search, option) {
        const normalizedSearch = normalizeCompanyAlias(search);
        const searchable = searchIndex.get(option.value);

        return normalizedSearch.length === 0 || searchable?.includes(normalizedSearch) === true;
      },
    }),
  );

  if (excluded === undefined) return undefined;

  const excludedKeys = new Set(Array.isArray(excluded) ? excluded : [excluded]);

  return candidates.filter(
    (candidate) => !excludedKeys.has(`${candidate.provider}:${candidate.boardId}`),
  );
}

export async function connectCompanies(
  application: RelayApplication,
  options: InteractiveOptions,
): Promise<void> {
  intro('Relay · Connect job boards');

  const initialValues = (options.initialAliases ?? []).map((value) => value.trim());
  let aliases = initialValues.filter((value) => !/^https?:\/\//iu.test(value));
  let urls = initialValues.filter((value) => /^https?:\/\//iu.test(value));

  if (options.companyFile !== undefined) {
    const fileValues = await readCompanyFile(options.companyFile);

    urls = fileValues.filter((value) => /^https?:\/\//iu.test(value));
    aliases.push(...fileValues.filter((value) => !/^https?:\/\//iu.test(value)));
  }

  let directory: readonly CompanyDirectoryEntry[] | undefined;

  if (aliases.length === 0 && urls.length === 0) {
    const catalog = await loadCompanyCatalog({
      signal: options.signal,
      approveDownloads: options.yes ?? false,
      refreshPolicy: options.settings.current.automation.catalogRefresh,
    });

    if (process.exitCode === 130) return;

    directory = catalog.directory;

    for (const warning of catalog.warnings) log.warn(warning);

    if (catalog.staleProviders.length > 0) {
      log.warn(`Using retained catalog revisions for: ${catalog.staleProviders.join(', ')}`);
    }

    if (directory.length === 0) {
      log.warn(
        'No company catalog is available. You can still paste supported ATS career-board URLs.',
      );
      const urlInput = take(
        await multiline({
          message: 'Paste supported ATS career-board URLs (one per line)',
          signal: options.signal,
          placeholder: 'https://boards.greenhouse.io/example',
        }),
      );

      if (urlInput === undefined) return;

      urls = parseLines(urlInput);
    } else {
      const input = await chooseCompanyInput(directory, options.signal);

      if (input === undefined) return;

      aliases = input.aliases;
      urls = input.urls;
    }
  }

  const candidates: DiscoveryCandidate[] = [];

  if (aliases.length > 0) {
    if (directory === undefined) {
      const catalog = await loadCompanyCatalog({
        signal: options.signal,
        approveDownloads: options.yes ?? false,
        refreshPolicy: options.settings.current.automation.catalogRefresh,
      });

      if (process.exitCode === 130) return;

      directory = catalog.directory;

      for (const warning of catalog.warnings) log.warn(warning);

      if (catalog.staleProviders.length > 0) {
        log.warn(`Using retained catalog revisions for: ${catalog.staleProviders.join(', ')}`);
      }
    }

    const resolved = resolveCompanyAliases(uniqueValues(aliases), directory);

    candidates.push(...resolved.matches.flatMap((entry) => entry.candidates));

    for (const ambiguous of resolved.ambiguous) {
      if (!(process.stdin.isTTY && process.stdout.isTTY)) {
        log.warn(
          `Ambiguous alias "${ambiguous.alias}" was skipped; ` +
            'use provider:board-id to disambiguate.',
        );
        continue;
      }

      const selected = take(
        await autocomplete({
          message: `"${ambiguous.alias}" matches multiple company entries. Choose one.`,
          signal: options.signal,
          maxItems: 12,
          options: ambiguous.matches.map((entry) => ({
            value: entry.key,
            label: entry.displayName,
            hint: entry.candidates
              .map((candidate) => `${candidate.provider}:${candidate.boardId}`)
              .join(', '),
          })),
        }),
      );

      if (selected === undefined) return;

      const entry = ambiguous.matches.find((candidate) => candidate.key === selected);

      if (entry !== undefined) candidates.push(...entry.candidates);
    }

    for (const alias of resolved.unmatched) {
      log.warn(`No exact company alias match for "${alias}".`);
    }

    if (
      resolved.unmatched.length > 0 &&
      urls.length === 0 &&
      process.stdin.isTTY &&
      process.stdout.isTTY
    ) {
      const urlInput = take(
        await multiline({
          message: 'Paste ATS career-board URLs for unmatched companies (optional)',
          signal: options.signal,
          placeholder: 'https://boards.greenhouse.io/example',
        }),
      );

      if (urlInput === undefined) return;

      urls.push(...parseLines(urlInput));
    }
  }

  for (const url of urls) {
    const candidate = parseCareerBoardUrl(url, { source: 'manual' });

    if (candidate === undefined) {
      log.warn(`Unsupported career-board URL: ${url}`);
      continue;
    }

    candidates.push(candidate);
  }

  const uniqueCandidates = new Map<string, DiscoveryCandidate>();

  for (const candidate of candidates) {
    uniqueCandidates.set(`${candidate.provider}:${candidate.boardId}`, candidate);
  }

  if (uniqueCandidates.size === 0) {
    log.warn('No matching job boards were found. Nothing was imported.');
    outro('No changes made.');

    return;
  }

  const preview = new Map<
    string,
    { readonly companyName: string; readonly candidates: DiscoveryCandidate[] }
  >();

  for (const candidate of uniqueCandidates.values()) {
    const companyName = candidate.companyName?.trim() || candidate.boardId;
    const keySource = candidate.companyName?.trim() || `${candidate.provider}:${candidate.boardId}`;
    const key = normalizeCompanyAlias(keySource);
    const group: { readonly companyName: string; readonly candidates: DiscoveryCandidate[] } =
      preview.get(key) ?? { companyName, candidates: [] };

    group.candidates.push(candidate);
    preview.set(key, group);
  }

  const previewLines = [...preview.values()]
    .sort((left, right) =>
      left.companyName < right.companyName ? -1 : left.companyName > right.companyName ? 1 : 0,
    )
    .map(({ companyName, candidates: companyCandidates }) => {
      const providers = [...new Set(companyCandidates.map((value) => value.provider))].sort();

      return `${companyName} · ${companyCandidates.length} board(s) · ${providers.join(', ')}`;
    });

  await browseArrayPages({
    items: previewLines,
    pageSize: 20,
    title:
      `Connection preview · ${preview.size} name groups · ` +
      `${uniqueCandidates.size} board candidates`,
    message: 'Review connection preview',
    emptyMessage: 'No board candidates.',
    signal: options.signal,
    interactive: options.yes !== true,
    renderItem: (line) => line,
  });

  if (process.exitCode === 130 || options.signal.aborted) return;

  let selectedCandidates: readonly DiscoveryCandidate[] = [...uniqueCandidates.values()];

  if (options.yes !== true) {
    const reviewed = await reviewBoardSelection(selectedCandidates, options.signal);

    if (reviewed === undefined) {
      outro('No changes made.');

      return;
    }

    selectedCandidates = reviewed;
  }

  if (selectedCandidates.length === 0) {
    outro('All board candidates were excluded. No changes made.');

    return;
  }

  if (options.yes !== true) {
    const approved = take(
      await confirm({
        message: `Import ${selectedCandidates.length} board candidate(s) and verify them?`,
        signal: options.signal,
        initialValue: true,
      }),
    );

    if (approved !== true) {
      outro('No changes made.');

      return;
    }
  }

  const records = await importAndVerify(application, selectedCandidates, options.signal);
  const verifiedBoards = records.filter((record) => record.status === 'verified');
  const failedBoards = records.length - verifiedBoards.length;

  note(
    `${records.length} imported · ${verifiedBoards.length} verified · ${failedBoards} not verified`,
    'Verification results',
  );

  if (failedBoards > 0) {
    await browseArrayPages({
      items: records.filter((record) => record.status !== 'verified'),
      pageSize: 10,
      title: 'Not verified',
      message: 'Review boards that need attention',
      emptyMessage: 'All boards verified.',
      signal: options.signal,
      interactive: options.yes !== true,
      renderItem: (record, index) =>
        [
          `${String(index + 1).padStart(2, ' ')}. ${record.companyName ?? record.boardId}`,
          `${record.provider} · ${record.lastFailureMessage ?? record.status}`,
        ].join(' · '),
    });

    if (process.exitCode === 130 || options.signal.aborted) return;
  }

  if (verifiedBoards.length > 0 && process.stdin.isTTY && process.stdout.isTTY) {
    const syncNow = take(
      await confirm({
        message: `Synchronize ${verifiedBoards.length} verified board(s) now?`,
        signal: options.signal,
        initialValue: true,
      }),
    );

    if (syncNow === true) {
      await syncSelectedBoards(
        application,
        verifiedBoards,
        options.signal,
        options.settings.current.terminal.showProgress,
      );
    }
  }

  outro(`Connected ${verifiedBoards.length} verified board(s) · ${failedBoards} not verified.`);
}
