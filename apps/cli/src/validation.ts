import { BoardStatusSchema } from '@relay/discovery';
import {
  CountryCodeSchema,
  EmploymentTypeSchema,
  ISODateTimeSchema,
  normalizeSearchQuery,
  WorkplaceTypeSchema,
} from '@relay/domain';
import { SyncRunStatusSchema } from '@relay/ingestion';

import type { CliInvocation } from './arguments.ts';
import { isSourcingProvider } from './sourcing.ts';
import {
  CliError,
  parseJsonStatus,
  parseLimit,
  parseIntegerOptionForCli,
  parseOffset,
  parseOptionalProvider,
  parseProvider,
  positional,
  requiredPositionals,
} from './helpers.ts';

type CliOptionKey =
  | 'verbose'
  | 'all'
  | 'dryRun'
  | 'forceRefresh'
  | 'yes'
  | 'slug'
  | 'concurrency'
  | 'file'
  | 'provider'
  | 'status'
  | 'boardId'
  | 'limit'
  | 'offset'
  | 'cursor'
  | 'employmentTypes'
  | 'countryCodes'
  | 'workplaceTypes'
  | 'publishedAfter'
  | 'publishedBefore';

const OPTION_FLAGS: Readonly<Record<CliOptionKey, string>> = {
  verbose: '--verbose',
  all: '--all',
  dryRun: '--dry-run',
  forceRefresh: '--force-refresh',
  yes: '--yes',
  slug: '--slug',
  concurrency: '--concurrency',
  file: '--file',
  provider: '--provider',
  status: '--status',
  boardId: '--board-id',
  limit: '--limit',
  offset: '--offset',
  cursor: '--cursor',
  employmentTypes: '--employment-type',
  countryCodes: '--country-code',
  workplaceTypes: '--workplace-type',
  publishedAfter: '--published-after',
  publishedBefore: '--published-before',
};

const COMMAND_OPTIONS: Readonly<Record<string, readonly CliOptionKey[]>> = {
  init: ['yes'],
  settings: [],
  add: ['file', 'yes'],
  sourcing: ['all', 'dryRun', 'forceRefresh', 'yes', 'slug'],
  'boards:discover': [],
  'boards:discover-many': [],
  'boards:import': ['file'],
  'boards:list': ['provider', 'status', 'limit', 'offset'],
  'boards:get': [],
  'boards:verify': [],
  'boards:verify-candidates': ['all', 'dryRun', 'provider', 'limit', 'concurrency'],
  'boards:verifications': ['limit', 'offset'],
  'companies:candidates': ['limit', 'offset'],
  'companies:import-enrichment': ['file'],
  'sources:export': ['file', 'provider'],
  'sources:list': ['provider', 'limit', 'offset'],
  'jobs:list': ['provider', 'boardId', 'limit', 'offset'],
  'jobs:search': [
    'provider',
    'boardId',
    'limit',
    'cursor',
    'employmentTypes',
    'countryCodes',
    'workplaceTypes',
    'publishedAfter',
    'publishedBefore',
  ],
  'sync:board': [],
  'sync:verified': [],
  'sync-runs:list': ['provider', 'boardId', 'status', 'limit', 'offset'],
  'sync-runs:get': [],
};

function optionIsPresent(invocation: CliInvocation, key: CliOptionKey): boolean {
  const value = invocation[key];

  return typeof value === 'boolean' ? value : value !== undefined;
}

function validateCommandOptions(invocation: CliInvocation): void {
  const command = invocation.command;

  if (command === undefined) return;

  const key =
    command === 'sourcing' || command === 'add'
      ? command
      : `${command}:${invocation.subcommand ?? ''}`.replace(/:$/u, '');
  const allowed = COMMAND_OPTIONS[key];

  if (allowed === undefined) return;

  const allowedOptions = new Set<CliOptionKey>(allowed);

  for (const option of Object.keys(OPTION_FLAGS) as CliOptionKey[]) {
    if (option === 'verbose') continue;

    if (optionIsPresent(invocation, option) && !allowedOptions.has(option)) {
      const commandName = [command, invocation.subcommand].filter(Boolean).join(' ');

      throw new CliError(
        `${OPTION_FLAGS[option]} is not supported by \`relay ${commandName}\``,
        'INVALID_ARGUMENTS',
        2,
      );
    }
  }

  // JSON is cross-command; init and add explicitly reject it below.
}

export function validateInvocation(invocation: CliInvocation): void {
  const { command, subcommand } = invocation;

  validateCommandOptions(invocation);

  if (invocation.forceRefresh && command !== 'sourcing') {
    throw new CliError('--force-refresh is only valid for sourcing', 'INVALID_ARGUMENTS', 2);
  }

  if (command === 'settings') {
    requiredPositionals(invocation, 0);

    return;
  }

  if (command === 'init') {
    if (subcommand !== undefined) {
      throw new CliError('relay init does not accept a subcommand', 'INVALID_ARGUMENTS', 2);
    }

    requiredPositionals(invocation, 0);

    if (
      invocation.json ||
      invocation.all ||
      invocation.dryRun ||
      invocation.forceRefresh ||
      invocation.slug !== undefined ||
      invocation.concurrency !== undefined ||
      invocation.file !== undefined ||
      invocation.provider !== undefined ||
      invocation.status !== undefined ||
      invocation.boardId !== undefined ||
      invocation.limit !== undefined ||
      invocation.offset !== undefined ||
      invocation.cursor !== undefined ||
      invocation.employmentTypes !== undefined ||
      invocation.countryCodes !== undefined ||
      invocation.workplaceTypes !== undefined ||
      invocation.publishedAfter !== undefined ||
      invocation.publishedBefore !== undefined
    ) {
      throw new CliError('relay init accepts only the optional --yes flag', 'INVALID_ARGUMENTS', 2);
    }

    return;
  }

  if (command === 'add') {
    if (invocation.file !== undefined && !invocation.file.toLowerCase().endsWith('.txt')) {
      throw new CliError(
        'relay add --file requires a plain-text .txt file',
        'INVALID_ARGUMENTS',
        2,
      );
    }

    if (invocation.json || invocation.all || invocation.dryRun || invocation.forceRefresh) {
      throw new CliError(
        'relay add does not support --json, --all, --dry-run or --force-refresh',
        'INVALID_ARGUMENTS',
        2,
      );
    }

    if (
      invocation.provider !== undefined ||
      invocation.status !== undefined ||
      invocation.boardId !== undefined ||
      invocation.limit !== undefined ||
      invocation.offset !== undefined ||
      invocation.cursor !== undefined ||
      invocation.concurrency !== undefined ||
      invocation.slug !== undefined ||
      invocation.employmentTypes !== undefined ||
      invocation.countryCodes !== undefined ||
      invocation.workplaceTypes !== undefined ||
      invocation.publishedAfter !== undefined ||
      invocation.publishedBefore !== undefined
    ) {
      throw new CliError(
        'relay add accepts company aliases, --file <companies.txt> and --yes only',
        'INVALID_ARGUMENTS',
        2,
      );
    }

    return;
  }

  if (command === 'sourcing') {
    requiredPositionals(invocation, 0);

    if (!isSourcingProvider(subcommand)) {
      throw new CliError(
        `Unsupported sourcing provider: ${subcommand ?? '(missing)'}. ` +
          'Workday sourcing is currently paused.',
        'INVALID_ARGUMENTS',
        2,
      );
    }

    if (invocation.all === (invocation.slug !== undefined)) {
      throw new CliError(
        `sourcing ${subcommand} requires exactly one of --slug <board-slug> or --all`,
        'INVALID_ARGUMENTS',
        2,
      );
    }

    if (
      invocation.slug !== undefined &&
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(invocation.slug)
    ) {
      throw new CliError(
        `sourcing ${subcommand} requires a valid --slug <board-slug>`,
        'INVALID_ARGUMENTS',
        2,
      );
    }

    if (invocation.yes && invocation.dryRun) {
      throw new CliError('--yes cannot be combined with --dry-run', 'INVALID_ARGUMENTS', 2);
    }

    return;
  }

  if (command === 'boards' && subcommand === 'discover') {
    requiredPositionals(invocation, 1);

    return;
  }

  if (command === 'boards' && subcommand === 'discover-many') {
    if (invocation.positionals.length === 0) {
      throw new CliError('Provide at least one career board URL', 'INVALID_ARGUMENTS', 2);
    }

    return;
  }

  if (command === 'boards' && subcommand === 'import') {
    requiredPositionals(invocation, 0);

    if (invocation.file === undefined) {
      throw new CliError('boards import requires --file <path>', 'INVALID_ARGUMENTS', 2);
    }

    return;
  }

  if (command === 'boards' && subcommand === 'verify-candidates') {
    requiredPositionals(invocation, 0);

    if (invocation.provider === undefined && !invocation.all) {
      throw new CliError(
        'boards verify-candidates requires --provider <provider> or explicit --all',
        'INVALID_ARGUMENTS',
        2,
      );
    }

    parseOptionalProvider(invocation.provider);

    if (invocation.all && invocation.limit !== undefined) {
      throw new CliError('--all cannot be combined with --limit', 'INVALID_ARGUMENTS', 2);
    }

    if (invocation.limit !== undefined) {
      const limit = parseIntegerOptionForCli(invocation.limit, 'limit', 1000, 1000);

      if (limit < 1) {
        throw new CliError('--limit must be between 1 and 1000', 'INVALID_ARGUMENTS', 2);
      }
    }

    if (invocation.concurrency !== undefined) {
      const concurrency = parseIntegerOptionForCli(invocation.concurrency, 'concurrency', 2, 8);

      if (concurrency < 1) {
        throw new CliError('--concurrency must be between 1 and 8', 'INVALID_ARGUMENTS', 2);
      }
    }

    return;
  }

  if (command === 'companies' && subcommand === 'candidates') {
    requiredPositionals(invocation, 0);

    if (parseLimit(invocation) < 1) {
      throw new CliError('--limit must be between 1 and 500', 'INVALID_ARGUMENTS', 2);
    }

    parseOffset(invocation);

    return;
  }

  if (command === 'companies' && subcommand === 'import-enrichment') {
    requiredPositionals(invocation, 0);

    if (
      invocation.file === undefined ||
      (!invocation.file.endsWith('.jsonl') && !invocation.file.endsWith('.ndjson'))
    ) {
      throw new CliError(
        'companies import-enrichment requires --file <company-enrichment.jsonl>',
        'INVALID_ARGUMENTS',
        2,
      );
    }

    return;
  }

  if (command === 'sources' && subcommand === 'export') {
    requiredPositionals(invocation, 0);

    if (invocation.file === undefined) {
      throw new CliError('sources export requires --file <path>', 'INVALID_ARGUMENTS', 2);
    }

    parseOptionalProvider(invocation.provider);

    return;
  }

  if (command === 'sources' && subcommand === 'list') {
    requiredPositionals(invocation, 0);
    parseOptionalProvider(invocation.provider);
    parseLimit(invocation);
    parseOffset(invocation);

    return;
  }

  if (command === 'boards' && subcommand === 'list') {
    requiredPositionals(invocation, 0);
    parseOptionalProvider(invocation.provider);
    parseJsonStatus(BoardStatusSchema, invocation.status, 'board status');
    parseLimit(invocation);
    parseOffset(invocation);

    return;
  }

  if (
    (command === 'boards' &&
      (subcommand === 'get' || subcommand === 'verify' || subcommand === 'verifications')) ||
    (command === 'sync' && subcommand === 'board')
  ) {
    requiredPositionals(invocation, 2);
    parseProvider(positional(invocation, 0));

    if (subcommand === 'verifications') {
      parseLimit(invocation);
      parseOffset(invocation);
    }

    return;
  }

  if (command === 'jobs' && subcommand === 'list') {
    requiredPositionals(invocation, 0);
    parseOptionalProvider(invocation.provider);
    parseLimit(invocation);
    parseOffset(invocation);

    return;
  }

  if (command === 'jobs' && subcommand === 'search') {
    if (invocation.positionals.length === 0) {
      throw new CliError('jobs search requires a query', 'INVALID_ARGUMENTS', 2);
    }

    try {
      normalizeSearchQuery(invocation.positionals.join(' '));
    } catch {
      throw new CliError(
        'Search query must contain 1–256 UTF-8 bytes after normalization',
        'INVALID_ARGUMENTS',
        2,
      );
    }

    parseOptionalProvider(invocation.provider);

    if (invocation.boardId !== undefined && invocation.boardId.trim().length === 0) {
      throw new CliError('--board-id must not be blank', 'INVALID_ARGUMENTS', 2);
    }

    const limit = parseIntegerOptionForCli(invocation.limit, 'limit', 20, 50);

    if (limit < 1) {
      throw new CliError('--limit must be between 1 and 50', 'INVALID_ARGUMENTS', 2);
    }

    for (const values of [
      invocation.employmentTypes,
      invocation.countryCodes,
      invocation.workplaceTypes,
    ]) {
      if (values !== undefined && values.length > 20) {
        throw new CliError('Search filters accept at most 20 values each', 'INVALID_ARGUMENTS', 2);
      }
    }

    for (const value of invocation.employmentTypes ?? []) {
      if (!EmploymentTypeSchema.safeParse(value).success) {
        throw new CliError(`Invalid employment type: ${value}`, 'INVALID_ARGUMENTS', 2);
      }
    }

    for (const value of invocation.countryCodes ?? []) {
      if (!CountryCodeSchema.safeParse(value).success) {
        throw new CliError(`Invalid country code: ${value}`, 'INVALID_ARGUMENTS', 2);
      }
    }

    for (const value of invocation.workplaceTypes ?? []) {
      if (!WorkplaceTypeSchema.safeParse(value).success) {
        throw new CliError(`Invalid workplace type: ${value}`, 'INVALID_ARGUMENTS', 2);
      }
    }

    for (const [name, value] of [
      ['published-after', invocation.publishedAfter],
      ['published-before', invocation.publishedBefore],
    ] as const) {
      if (value !== undefined && !ISODateTimeSchema.safeParse(value).success) {
        throw new CliError(
          `--${name} must be an ISO timestamp with an offset`,
          'INVALID_ARGUMENTS',
          2,
        );
      }
    }

    if (
      invocation.cursor !== undefined &&
      (invocation.cursor.length === 0 || invocation.cursor.length > 2_048)
    ) {
      throw new CliError('--cursor must contain 1–2048 characters', 'INVALID_ARGUMENTS', 2);
    }

    return;
  }

  if (command === 'sync' && subcommand === 'verified') {
    requiredPositionals(invocation, 0);

    return;
  }

  if (command === 'sync-runs' && subcommand === 'list') {
    requiredPositionals(invocation, 0);
    parseOptionalProvider(invocation.provider);
    parseJsonStatus(SyncRunStatusSchema, invocation.status, 'sync-run status');
    parseLimit(invocation);
    parseOffset(invocation);

    return;
  }

  if (command === 'sync-runs' && subcommand === 'get') {
    requiredPositionals(invocation, 1);

    return;
  }

  throw new CliError(
    `Unknown command: ${[command, subcommand].filter(Boolean).join(' ') || '(none)'}`,
    'UNKNOWN_COMMAND',
    2,
  );
}
