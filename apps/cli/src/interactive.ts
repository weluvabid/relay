import { randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import {
  autocomplete,
  autocompleteMultiselect,
  CANCEL_SYMBOL,
  cancel,
  confirm,
  intro,
  log,
  multiline,
  multiselect,
  note,
  outro,
  path as pathPrompt,
  select,
  spinner,
  text,
} from '@clack/prompts';
import type { RelayApplication } from '@relay/application';
import { DiscoveryCandidateSchema, parseCareerBoardUrl } from '@relay/discovery';
import type { BoardRecord, DiscoveryCandidate } from '@relay/discovery';

import {
  CompanyDirectoryBuilder,
  normalizeCompanyAlias,
  rankMultiBoardCompanies,
  resolveCompanyAliases,
} from './company-directory.ts';
import type { CompanyDirectoryEntry } from './company-directory.ts';
import { mapSettledWithConcurrency } from './concurrency.ts';
import { readJsonLinesFile } from './helpers.ts';
import { SOURCING_PROVIDERS, sourceSourcingCatalog } from './sourcing.ts';
import { DEFAULT_RELAY_SETTINGS } from './settings.ts';
import type { RelaySettings, RelaySettingsStore } from './settings.ts';

const VERIFICATION_CONCURRENCY = 4;
const MAX_COMPANY_FILE_BYTES = 1_048_576;

interface InteractiveOptions {
  readonly signal: AbortSignal;
  readonly initialAliases?: readonly string[];
  readonly companyFile?: string;
  readonly yes?: boolean;
  readonly settings: RelaySettingsStore;
}

interface CatalogLoadResult {
  readonly directory: readonly CompanyDirectoryEntry[];
  readonly warnings: readonly string[];
  readonly staleProviders: readonly string[];
}

function take<T>(value: T | typeof CANCEL_SYMBOL, message = 'Operation cancelled.'): T | undefined {
  if (value === CANCEL_SYMBOL) {
    cancel(message);
    process.exitCode = 130;

    return undefined;
  }

  return value;
}

function parseLines(value: string): string[] {
  return value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

function uniqueValues(values: readonly string[]): string[] {
  const seen = new Set<string>();

  return values.filter((value) => {
    const key = normalizeCompanyAlias(value);

    if (key.length === 0 || seen.has(key)) return false;

    seen.add(key);

    return true;
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;

  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = -1;

  do {
    value /= 1_024;
    unit += 1;
  } while (value >= 1_024 && unit < units.length - 1);

  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit] ?? 'GiB'}`;
}

async function loadCompanyCatalog(options: {
  readonly signal: AbortSignal;
  readonly approveDownloads: boolean;
  readonly refreshPolicy: 'ask' | 'automatic' | 'manual';
}): Promise<CatalogLoadResult> {
  const preflights: Array<{
    provider: (typeof SOURCING_PROVIDERS)[number];
    summary: Record<string, unknown>;
  }> = [];
  const warnings: string[] = [];
  const staleProviders: string[] = [];
  const preflightTask = spinner();

  preflightTask.start('Checking catalog revisions');

  // Both metadata-only preflight and catalog parsing update the shared manifest.
  // Keep provider operations sequential to avoid lost read-modify-write updates.
  for (const provider of SOURCING_PROVIDERS) {
    try {
      const result = await sourceSourcingCatalog({
        provider,
        approveDownload: false,
        dryRun: false,
        allowStale: true,
        quiet: true,
        signal: options.signal,
      });

      preflights.push({ provider, summary: result.summary as Record<string, unknown> });
    } catch (error) {
      if (options.signal.aborted) {
        preflightTask.stop('Catalog check interrupted');
        throw error;
      }

      warnings.push(
        `${provider}: ${error instanceof Error ? error.message : 'catalog metadata unavailable'}`,
      );
    }
  }

  preflightTask.stop(`Checked ${preflights.length}/${SOURCING_PROVIDERS.length} provider catalogs`);

  const downloadRequired = preflights.filter(({ summary }) => summary.downloadRequired === true);
  const estimatedBytes = downloadRequired.reduce(
    (total, item) => total + Number(item.summary.estimatedDownloadBytes ?? 0),
    0,
  );
  let approveDownloads =
    options.approveDownloads === true ||
    downloadRequired.length === 0 ||
    options.refreshPolicy === 'automatic';

  if (!approveDownloads && options.refreshPolicy === 'ask') {
    const approval = take(
      await confirm({
        message: `Refresh ${downloadRequired.length} changed or missing catalogs (${formatBytes(estimatedBytes)} download)?`,
        signal: options.signal,
        initialValue: true,
      }),
    );

    if (approval === undefined) {
      return { directory: [], warnings: ['Catalog refresh cancelled'], staleProviders };
    }

    approveDownloads = approval;
  }

  if (!approveDownloads && downloadRequired.length > 0) {
    log.warn('Catalog downloads skipped. Using only retained catalog revisions.');
  }

  const directory = new CompanyDirectoryBuilder();

  // sourcing.ts updates one shared manifest. Keep providers sequential so concurrent
  // read-modify-write cycles cannot overwrite each other's manifest entries.
  for (const { provider, summary } of preflights) {
    const hasRetainedArtifact = summary.localArtifactAvailable === true;

    if (summary.downloadRequired === true && !approveDownloads && !hasRetainedArtifact) {
      warnings.push(`${provider}: skipped because its catalog is not retained locally`);
      continue;
    }

    const task = spinner();

    task.start(`Preparing ${provider} catalog`);

    let candidateFilePath: string | undefined;

    try {
      const result = await sourceSourcingCatalog({
        provider,
        approveDownload: true,
        dryRun: false,
        allowStale: true,
        reuseStaleMetadata: summary.staleSource === true,
        quiet: true,
        signal: options.signal,
      });

      candidateFilePath = result.candidateFilePath;

      if (result.summary.staleSource === true) staleProviders.push(provider);

      if (candidateFilePath === undefined) {
        warnings.push(`${provider}: catalog produced no candidate file`);
        task.stop(`${provider}: no candidates`);
        continue;
      }

      let providerCount = 0;

      for await (const item of readJsonLinesFile(candidateFilePath)) {
        if (options.signal.aborted) {
          throw options.signal.reason ?? new Error('Catalog preparation aborted');
        }

        const parsed = DiscoveryCandidateSchema.safeParse(item.value);

        if (!parsed.success) {
          throw new Error(`invalid candidate at line ${item.line}: ${parsed.error.message}`);
        }

        directory.add(parsed.data);
        providerCount += 1;
      }

      task.stop(`${provider}: ${providerCount.toLocaleString('en-US')} candidates`);
    } catch (error) {
      task.stop(`${provider}: unavailable`);

      if (options.signal.aborted) throw error;

      warnings.push(
        `${provider}: ${error instanceof Error ? error.message : 'catalog preparation failed'}`,
      );
    } finally {
      if (candidateFilePath !== undefined) {
        await rm(candidateFilePath, { force: true }).catch(() => undefined);
      }
    }
  }

  return { directory: directory.build(), warnings, staleProviders };
}

async function readCompanyFile(path: string): Promise<string[]> {
  const file = await open(path, 'r');

  try {
    const metadata = await file.stat();

    if (!metadata.isFile()) throw new Error('Company list path must be a regular file');

    if (metadata.size > MAX_COMPANY_FILE_BYTES) {
      throw new Error(`Company list file exceeds ${MAX_COMPANY_FILE_BYTES} bytes`);
    }

    const buffer = Buffer.allocUnsafe(MAX_COMPANY_FILE_BYTES + 1);
    let bytesRead = 0;

    while (bytesRead < buffer.byteLength) {
      const result = await file.read(buffer, bytesRead, buffer.byteLength - bytesRead, bytesRead);

      if (result.bytesRead === 0) break;

      bytesRead += result.bytesRead;
    }

    if (bytesRead > MAX_COMPANY_FILE_BYTES) {
      throw new Error(`Company list file exceeds ${MAX_COMPANY_FILE_BYTES} bytes`);
    }

    const values = parseLines(
      buffer
        .subarray(0, bytesRead)
        .toString('utf8')
        .replace(/^\uFEFF/u, ''),
    );

    if (values.length === 0) throw new Error('Company list file is empty');

    return values;
  } finally {
    await file.close();
  }
}

async function selectCompanies(
  directory: readonly CompanyDirectoryEntry[],
  signal: AbortSignal,
): Promise<CompanyDirectoryEntry[] | undefined> {
  const searchIndex = new Map(
    directory.map((entry) => [
      entry.key,
      entry.aliases.map((alias) => normalizeCompanyAlias(alias)),
    ]),
  );
  const selected = take(
    await autocompleteMultiselect({
      message: 'Search and select company names or board aliases',
      signal,
      placeholder: 'Type a company name or board ID...',
      maxItems: 12,
      required: true,
      options: directory.map((entry) => ({
        value: entry.key,
        label: entry.displayName,
        hint: `${entry.candidates.length} board(s) · ${new Set(entry.candidates.map((item) => item.provider)).size} provider(s)`,
      })),
      filter(search, option) {
        const normalizedSearch = normalizeCompanyAlias(search);
        const aliases = searchIndex.get(option.value);

        return (
          normalizedSearch.length === 0 ||
          aliases?.some((alias) => alias.includes(normalizedSearch)) === true
        );
      },
    }),
  );

  if (selected === undefined) return undefined;

  const keys = Array.isArray(selected) ? selected : [selected];
  const selectedKeys = new Set(keys);

  return directory.filter((entry) => selectedKeys.has(entry.key));
}

async function chooseCompanyInput(
  directory: readonly CompanyDirectoryEntry[],
  signal: AbortSignal,
): Promise<{ aliases: string[]; urls: string[] } | undefined> {
  const mode = take(
    await select({
      message: 'How would you like to find companies?',
      signal,
      options: [
        { value: 'search', label: 'Search company names and aliases' },
        { value: 'multi-board', label: 'Browse companies', hint: 'Multi-board matches first' },
        { value: 'aliases', label: 'Enter company names or aliases' },
        { value: 'urls', label: 'Paste career-board URLs' },
        { value: 'file', label: 'Import a companies.txt file' },
      ],
    }),
  );

  if (mode === undefined) return undefined;

  if (mode === 'search') {
    const selected = await selectCompanies(directory, signal);

    return selected === undefined
      ? undefined
      : { aliases: selected.map((entry) => entry.displayName), urls: [] };
  }

  if (mode === 'multi-board') {
    const multiBoardCompanies = rankMultiBoardCompanies(directory, 30);
    const values = take(
      await multiselect({
        message: 'Select companies to connect',
        signal,
        options: multiBoardCompanies.map((entry) => ({
          value: entry.key,
          label: entry.displayName,
          hint: `${entry.candidates.length} board(s) · ${new Set(entry.candidates.map((item) => item.provider)).size} provider(s)`,
        })),
        required: false,
      }),
    );

    if (values === undefined) return undefined;

    return {
      aliases: multiBoardCompanies
        .filter((entry) => values.includes(entry.key))
        .map((entry) => entry.displayName),
      urls: [],
    };
  }

  if (mode === 'aliases') {
    const value = take(
      await multiline({
        message: 'Enter company names or aliases (one per line)',
        signal,
        placeholder: 'Stripe\nLinear\nAnthropic',
        validate(input) {
          return typeof input !== 'string' || parseLines(input).length === 0
            ? 'Enter at least one company name.'
            : undefined;
        },
      }),
    );

    return value === undefined ? undefined : { aliases: parseLines(value), urls: [] };
  }

  if (mode === 'urls') {
    const value = take(
      await multiline({
        message: 'Paste supported ATS career-board URLs (one per line)',
        signal,
        placeholder: 'https://boards.greenhouse.io/example',
        validate(input) {
          return typeof input !== 'string' || parseLines(input).length === 0
            ? 'Enter at least one URL.'
            : undefined;
        },
      }),
    );

    return value === undefined ? undefined : { aliases: [], urls: parseLines(value) };
  }

  const path = take(
    await pathPrompt({
      message: 'Select companies.txt',
      signal,
      root: process.cwd(),
      directory: false,
      validate(value) {
        return value?.toLowerCase().endsWith('.txt') === true
          ? undefined
          : 'Choose a plain-text .txt file.';
      },
    }),
  );

  if (path === undefined) return undefined;

  const values = await readCompanyFile(path);
  const urls = values.filter((value) => /^https?:\/\//iu.test(value));
  const aliases = values.filter((value) => !/^https?:\/\//iu.test(value));

  return { aliases, urls };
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

async function syncSelectedBoards(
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
      `Synchronization complete: ${succeeded} succeeded · ${failed} failed · ${jobRecordsFetched.toLocaleString('en-US')} job records fetched`,
    );
  }

  if (failed > 0) {
    const failures = outcomes
      .filter((outcome) => outcome.status !== 'succeeded')
      .slice(0, 10)
      .map(
        (outcome) =>
          `${outcome.provider}/${outcome.boardId}: ${outcome.failure?.message ?? outcome.warning ?? outcome.status}`,
      );

    note(failures.join('\n'), `Sync failures · showing up to 10 of ${failed}`);
  }
}

async function reviewBoardSelection(
  candidates: readonly DiscoveryCandidate[],
  signal: AbortSignal,
): Promise<readonly DiscoveryCandidate[] | undefined> {
  const searchIndex = new Map(
    candidates.map((candidate) => {
      const key = `${candidate.provider}:${candidate.boardId}`;
      const searchable = normalizeCompanyAlias(
        `${candidate.companyName ?? ''} ${candidate.boardId} ${candidate.provider}:${candidate.boardId}`,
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

async function connectCompanies(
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
          `Ambiguous alias "${ambiguous.alias}" was skipped; use provider:board-id to disambiguate.`,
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

  note(
    previewLines.join('\n'),
    `Connection preview · ${preview.size} name groups · ${uniqueCandidates.size} board candidates`,
  );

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

  const records = await connectCandidates(application, selectedCandidates, options.signal);
  const verifiedBoards = records.filter((record) => record.status === 'verified');
  const failedBoards = records.length - verifiedBoards.length;

  note(
    `${records.length} imported · ${verifiedBoards.length} verified · ${failedBoards} not verified`,
    'Verification results',
  );

  if (failedBoards > 0) {
    const failures = records
      .filter((record) => record.status !== 'verified')
      .slice(0, 10)
      .map(
        (record) =>
          `${record.companyName ?? record.boardId} · ${record.provider} · ${record.lastFailureMessage ?? record.status}`,
      );

    note(failures.join('\n'), `Not verified · showing up to 10 of ${failedBoards}`);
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

async function connectCandidates(
  application: RelayApplication,
  candidates: readonly DiscoveryCandidate[],
  signal: AbortSignal,
): Promise<readonly BoardRecord[]> {
  return importAndVerify(application, candidates, signal);
}

async function syncAllVerifiedBoards(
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
          `Syncing verified boards · ${completed.toLocaleString('en-US')}/${expectedTotal.toLocaleString('en-US')}` +
            ` (${percentage}%) · ${succeeded.toLocaleString('en-US')} succeeded` +
            ` · ${failed.toLocaleString('en-US')} failed` +
            ` · ${jobsFetched.toLocaleString('en-US')} jobs fetched`,
        );
      }
    });

    const total = outcomes.length;

    succeeded = outcomes.filter((outcome) => outcome.status === 'succeeded').length;
    failed = outcomes.filter((outcome) => outcome.status === 'failed').length;
    cancelled = outcomes.filter((outcome) => outcome.status === 'cancelled').length;
    jobsFetched = outcomes.reduce(
      (totalJobs, outcome) =>
        totalJobs + (outcome.status === 'succeeded' ? (outcome.run?.jobsFetched ?? 0) : 0),
      0,
    );

    if (showProgress) {
      task.stop(
        `Sync finished · ${succeeded.toLocaleString('en-US')} succeeded · ${failed.toLocaleString('en-US')} failed${
          cancelled > 0 ? ` · ${cancelled.toLocaleString('en-US')} cancelled` : ''
        } · ${jobsFetched.toLocaleString('en-US')} jobs fetched`,
      );
    }

    if (failed > 0) {
      const failures = outcomes
        .filter((outcome) => outcome.status !== 'succeeded')
        .slice(0, 10)
        .map(
          (outcome) =>
            `${outcome.provider}/${outcome.boardId}: ${outcome.failure?.message ?? outcome.warning ?? outcome.status}`,
        );

      note(
        failures.join('\n'),
        `Needs attention · ${failed.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} boards`,
      );
    }
  } catch (error) {
    if (showProgress) {
      task.stop(`Sync interrupted · ${completed.toLocaleString('en-US')} boards completed`);
    }

    throw error;
  }
}

export async function showSettingsMenu(
  settings: RelaySettingsStore,
  signal: AbortSignal,
): Promise<void> {
  note(
    `${settings.path}\nBoard slug changes remain review-only; automatic migration requires verified board-identity evidence.`,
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
              label: `Automatically refresh${current.automation.catalogRefresh === 'automatic' ? ' · current' : ''}`,
            },
            {
              value: 'manual',
              label: `Never download automatically${current.automation.catalogRefresh === 'manual' ? ' · current' : ''}`,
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

async function loadAllBoards(application: RelayApplication): Promise<BoardRecord[]> {
  const boards: BoardRecord[] = [];
  let offset = 0;

  while (true) {
    const page = await application.boards.listBoards({ limit: 500, offset });

    boards.push(...page);

    if (page.length < 500) break;

    offset += page.length;
  }

  return boards;
}

async function showHome(
  application: RelayApplication,
  signal: AbortSignal,
  settings: RelaySettingsStore,
): Promise<void> {
  intro('Relay');

  while (!signal.aborted) {
    const boards = await loadAllBoards(application);
    const verified = boards.filter((board) => board.status === 'verified');
    const indexedJobs = boards.reduce((total, board) => total + (board.jobCount ?? 0), 0);

    note(
      `${boards.length} connected boards · ${verified.length} verified · ${indexedJobs.toLocaleString('en-US')} indexed listings\n` +
        `Sync concurrency · ${settings.current.sync.maxConcurrentBoards} global · ${settings.current.sync.maxConcurrentPerProvider} per provider`,
      'Local workspace',
    );

    const action = take(
      await select({
        message: 'What would you like to do?',
        signal,
        options: [
          { value: 'connect', label: 'Connect job boards' },
          { value: 'sync', label: 'Sync verified boards', hint: `${verified.length} verified` },
          { value: 'search', label: 'Search jobs' },
          { value: 'boards', label: 'Inspect connected boards' },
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
      if (verified.length === 0) {
        log.info('No verified boards are available. Connect and verify boards first.');
        continue;
      }

      const approved = take(
        await confirm({
          message: `Sync all ${verified.length} verified boards?`,
          signal,
          initialValue: true,
        }),
      );

      if (process.exitCode === 130) break;

      if (approved === true) {
        await syncAllVerifiedBoards(
          application,
          signal,
          verified.length,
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

            return `${String(pageIndex * 20 + index + 1).padStart(2, ' ')}. ${job.title}\n   ${job.source.provider} · ${location}`;
          })
          .join('\n');

        note(
          summary || 'No matching jobs found.',
          `Search · "${query}" · page ${pageIndex + 1} · ${page.jobs.length} results`,
        );

        if (page.nextCursor === undefined) {
          note('You have reached the end of these results.', 'End of results');
          break;
        }

        const options = [
          ...(pageIndex > 0 ? [{ value: 'previous' as const, label: 'Previous page' }] : []),
          { value: 'next' as const, label: 'Next 20 results' },
          { value: 'home' as const, label: 'Back to workspace' },
        ];
        const navigation = take(
          await select({
            message: 'Browse results',
            signal,
            options,
          }),
        );

        if (navigation === 'next') {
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
      let offset = 0;

      while (!signal.aborted) {
        const visible = boards.slice(offset, offset + 20);
        const summary = visible
          .map(
            (board, index) =>
              `${String(offset + index + 1).padStart(4, ' ')}. ${board.companyName ?? board.boardId}\n      ${board.provider} · ${board.status} · ${board.jobCount ?? 0} listings`,
          )
          .join('\n');

        note(
          summary || 'No boards connected yet.',
          `Connected boards · ${boards.length.toLocaleString('en-US')} total · ${boards.length === 0 ? 'empty' : `${offset + 1}–${offset + visible.length}`}`,
        );

        const navigation = take(
          await select({
            message: 'Browse connected boards',
            signal,
            options: [
              ...(offset > 0 ? [{ value: 'previous', label: 'Previous 20 boards' }] : []),
              ...(offset + 20 < boards.length ? [{ value: 'next', label: 'Next 20 boards' }] : []),
              { value: 'home', label: 'Back to workspace' },
            ],
          }),
        );

        if (navigation === 'next') offset += 20;
        else if (navigation === 'previous') offset = Math.max(0, offset - 20);
        else break;
      }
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
