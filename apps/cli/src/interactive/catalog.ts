import { open, rm } from 'node:fs/promises';
import {
  autocompleteMultiselect,
  confirm,
  log,
  multiline,
  multiselect,
  path as pathPrompt,
  select,
  spinner,
} from '@clack/prompts';
import { DiscoveryCandidateSchema } from '@relay/discovery';

import { take } from './prompts.ts';
import {
  CompanyDirectoryBuilder,
  normalizeCompanyAlias,
  rankMultiBoardCompanies,
} from '../company-directory.ts';
import type { CompanyDirectoryEntry } from '../company-directory.ts';
import { readJsonLinesFile } from '../helpers.ts';
import { SOURCING_PROVIDERS, sourceSourcingCatalog } from '../sourcing.ts';

const MAX_COMPANY_FILE_BYTES = 1_048_576;

export interface CatalogLoadResult {
  readonly directory: readonly CompanyDirectoryEntry[];
  readonly warnings: readonly string[];
  readonly staleProviders: readonly string[];
}

export function parseLines(value: string): string[] {
  return value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

export function uniqueValues(values: readonly string[]): string[] {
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

export async function loadCompanyCatalog(options: {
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
        message:
          `Refresh ${downloadRequired.length} changed or missing catalogs ` +
          `(${formatBytes(estimatedBytes)} download)?`,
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

export async function readCompanyFile(path: string): Promise<string[]> {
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
        hint:
          `${entry.candidates.length} board(s) · ` +
          `${new Set(entry.candidates.map((item) => item.provider)).size} provider(s)`,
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

export async function chooseCompanyInput(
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
          hint:
            `${entry.candidates.length} board(s) · ` +
            `${new Set(entry.candidates.map((item) => item.provider)).size} provider(s)`,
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
