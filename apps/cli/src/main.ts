import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import pino from 'pino';
import * as z from 'zod';

import { createAshbyAdapter } from '@relay/adapter-ashby';
import { createGreenhouseAdapter } from '@relay/adapter-greenhouse';
import { createLeverAdapter } from '@relay/adapter-lever';
import { createPinpointAdapter } from '@relay/adapter-pinpoint';
import { createRecruiteeAdapter } from '@relay/adapter-recruitee';
import { createSmartRecruitersAdapter } from '@relay/adapter-smartrecruiters';
import { createTeamtailorAdapter } from '@relay/adapter-teamtailor';
import { createWorkableAdapter } from '@relay/adapter-workable';
import { parseAdapterEnvironment } from '@relay/adapter-utils';
import { createWorkdayAdapter } from '@relay/adapter-workday';
import { RelayApplication } from '@relay/application';
import { BoardStatusSchema, DiscoveryCandidateSchema } from '@relay/discovery';
import type { DiscoveryCandidate } from '@relay/discovery';
import { ATSProviderSchema } from '@relay/domain';
import { SyncRunStatusSchema } from '@relay/ingestion';
import {
  PostgresBoardRegistry,
  PostgresIngestionStore,
  PostgresWebhookStore,
  createPrismaClient,
} from '@relay/persistence';

import { parseIntegerOption, parseInvocation } from './arguments.ts';
import type { CliInvocation } from './arguments.ts';

const configuredLogLevel = z
  .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
  .safeParse(process.env.LOG_LEVEL ?? 'info');

const logger = pino(
  {
    level: configuredLogLevel.success ? configuredLogLevel.data : 'info',
    base: { service: 'relay-cli' },
    redact: {
      paths: ['secret', 'password', 'token', 'authorization', 'DATABASE_URL', 'DIRECT_URL'],
      censor: '[REDACTED]',
    },
  },
  pino.destination(2),
);

let interrupted = false;

const HELP = `Relay CLI

Usage:
  pnpm relay [--json] <command> <subcommand> [options]

Boards:
  boards discover <url>
  boards discover-many <url> [url ...]
  boards import --file <candidates.json>
  boards list [--provider <provider>] [--status <status>] [--limit <n>] [--offset <n>]
  boards get <provider> <board-id>
  boards verify <provider> <board-id>

Jobs and sync:
  jobs list [--provider <provider>] [--board-id <id>] [--limit <n>] [--offset <n>]
  sync board <provider> <board-id>
  sync verified
  sync-runs list [--provider <provider>] [--board-id <id>] [--status <status>] [--limit <n>] [--offset <n>]
  sync-runs get <run-id>

Options:
  -j, --json             Emit machine-readable JSON to stdout
  -f, --file <path>      Read JSON input from a file
      --provider <name>  Filter by ATS provider
      --status <status>  Filter by board or sync-run status
      --board-id <id>    Filter by board ID
      --limit <n>        Page size (default 50, maximum 500)
      --offset <n>       Page offset (default 0)
  -h, --help             Show this help

Exit codes:
  0 success  1 operational failure  2 invalid usage  3 resource not found  130 interrupted
`;

class CliError extends Error {
  readonly exitCode: number;
  readonly code: string;

  constructor(message: string, code: string, exitCode: number) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

function requiredPositionals(invocation: CliInvocation, count: number): void {
  if (invocation.positionals.length !== count) {
    throw new CliError(
      `Expected ${count} positional argument(s), received ${invocation.positionals.length}`,
      'INVALID_ARGUMENTS',
      2,
    );
  }
}

function positional(invocation: CliInvocation, index: number): string {
  const value = invocation.positionals[index];

  if (value === undefined) {
    throw new CliError(`Missing positional argument at index ${index}`, 'INVALID_ARGUMENTS', 2);
  }

  return value;
}

function parseProvider(value: string | undefined) {
  const parsed = ATSProviderSchema.safeParse(value);

  if (!parsed.success) {
    throw new CliError(
      `Invalid or missing provider. Supported providers: ${ATSProviderSchema.options.join(', ')}`,
      'INVALID_PROVIDER',
      2,
    );
  }

  return parsed.data;
}

function parseIntegerOptionForCli(
  value: string | undefined,
  name: string,
  fallback: number,
  maximum: number,
): number {
  try {
    return parseIntegerOption(value, name, fallback, maximum);
  } catch (error) {
    throw new CliError(
      error instanceof Error ? error.message : `Invalid --${name} value`,
      'INVALID_ARGUMENTS',
      2,
    );
  }
}

function parseLimit(invocation: CliInvocation): number {
  return parseIntegerOptionForCli(invocation.limit, 'limit', 50, 500);
}

function parseOffset(invocation: CliInvocation): number {
  return parseIntegerOptionForCli(invocation.offset, 'offset', 0, Number.MAX_SAFE_INTEGER);
}

function parseOptionalProvider(value: string | undefined) {
  if (value === undefined) {
    return undefined;
  }

  return parseProvider(value);
}

function parseJsonStatus<T extends z.ZodType>(schema: T, value: string | undefined, label: string) {
  if (value === undefined) {
    return undefined;
  }

  const parsed = schema.safeParse(value);

  if (!parsed.success) {
    throw new CliError(`Invalid ${label}: ${value}`, 'INVALID_ARGUMENTS', 2);
  }

  return parsed.data;
}

function nestedValue(row: Record<string, unknown>, field: string, key: string): unknown {
  const nested = row[field];

  if (typeof nested !== 'object' || nested === null) {
    return undefined;
  }

  return (nested as Record<string, unknown>)[key];
}

function writeHumanTable(
  rows: readonly Record<string, unknown>[],
  columns: readonly {
    readonly label: string;
    readonly value: (row: Record<string, unknown>) => unknown;
  }[],
): void {
  if (rows.length === 0) {
    process.stdout.write('No results.\n');

    return;
  }

  const values = rows.map((row) =>
    columns.map(({ value: getValue }) => {
      const value = getValue(row);

      if (value === null || value === undefined) {
        return '-';
      }

      if (typeof value === 'object') {
        return JSON.stringify(value) ?? String(value);
      }

      return String(value);
    }),
  );
  const widths = columns.map(({ label }, index) =>
    Math.min(32, Math.max(label.length, ...values.map((row) => (row[index] ?? '').length))),
  );
  const render = (cells: readonly string[]) =>
    cells.map((cell, index) => cell.slice(0, widths[index]).padEnd(widths[index] ?? 0)).join('  ');

  process.stdout.write(`${render(columns.map(({ label }) => label.toUpperCase()))}\n`);
  process.stdout.write(`${widths.map((width) => '-'.repeat(width)).join('  ')}\n`);

  for (const row of values) {
    process.stdout.write(`${render(row)}\n`);
  }
}

function writeResult(value: unknown, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

    return;
  }

  if (Array.isArray(value)) {
    if (value.length > 0 && typeof value[0] === 'object' && value[0] !== null) {
      const rows = value as readonly Record<string, unknown>[];
      const first = rows[0] ?? {};

      if ('provider' in first && 'boardId' in first && 'status' in first && 'startedAt' in first) {
        writeHumanTable(rows, [
          { label: 'id', value: (row) => row.id },
          { label: 'provider', value: (row) => row.provider },
          { label: 'board', value: (row) => row.boardId },
          { label: 'status', value: (row) => row.status },
          { label: 'started', value: (row) => row.startedAt },
          { label: 'jobs', value: (row) => row.jobsFetched },
          { label: 'pages', value: (row) => row.pagesFetched },
        ]);
      } else if ('source' in first && 'title' in first) {
        writeHumanTable(rows, [
          { label: 'provider', value: (row) => nestedValue(row, 'source', 'provider') },
          { label: 'board', value: (row) => nestedValue(row, 'source', 'boardId') },
          { label: 'external id', value: (row) => nestedValue(row, 'source', 'externalId') },
          { label: 'title', value: (row) => row.title },
          { label: 'location', value: (row) => row.locations },
        ]);
      } else if (
        'provider' in first &&
        'boardId' in first &&
        'status' in first &&
        ('companyName' in first || 'updatedAt' in first)
      ) {
        writeHumanTable(rows, [
          { label: 'provider', value: (row) => row.provider },
          { label: 'board', value: (row) => row.boardId },
          { label: 'status', value: (row) => row.status },
          { label: 'company', value: (row) => row.companyName },
          { label: 'jobs', value: (row) => row.jobCount },
          { label: 'updated', value: (row) => row.updatedAt },
        ]);
      } else if ('provider' in first && 'boardId' in first && 'status' in first) {
        writeHumanTable(rows, [
          { label: 'provider', value: (row) => row.provider },
          { label: 'board', value: (row) => row.boardId },
          { label: 'status', value: (row) => row.status },
          { label: 'jobs', value: (row) => row.jobsFetched },
          { label: 'failure', value: (row) => row.failure },
        ]);
      } else {
        writeHumanTable(
          rows,
          Object.keys(first)
            .slice(0, 7)
            .map((key) => ({
              label: key,
              value: (row: Record<string, unknown>) => row[key],
            })),
        );
      }
    } else {
      const output = value.length === 0 ? 'No results.\n' : `${value.map(String).join('\n')}\n`;

      process.stdout.write(output);
    }

    return;
  }

  process.stdout.write(
    `${inspect(value, { colors: process.stdout.isTTY, depth: 6, compact: false })}\n`,
  );
}

function writeError(error: unknown, json: boolean): number {
  const cliError = error instanceof CliError ? error : undefined;
  const message = error instanceof Error ? error.message : 'Unknown error';
  const exitCode = cliError?.exitCode ?? 1;

  if (json) {
    process.stderr.write(
      `${JSON.stringify({ error: { code: cliError?.code ?? 'OPERATION_FAILED', message } })}\n`,
    );
  } else {
    process.stderr.write(`relay: ${message}\n`);
  }

  if (exitCode === 1) {
    logger.error({ err: error }, 'CLI command failed');
  }

  return exitCode;
}

async function readJsonFile(path: string): Promise<unknown> {
  let source: string;

  try {
    source = await readFile(path, 'utf8');
  } catch (error) {
    throw new CliError(
      `Unable to read ${path}: ${error instanceof Error ? error.message : 'unknown error'}`,
      'FILE_READ_FAILED',
      1,
    );
  }

  try {
    return JSON.parse(source) as unknown;
  } catch (error) {
    throw new CliError(
      `Invalid JSON in ${path}: ${error instanceof Error ? error.message : 'unknown error'}`,
      'INVALID_JSON',
      2,
    );
  }
}

function createApplication(
  prisma: ReturnType<typeof createPrismaClient>,
  webhookSecretEncryptionKey: string,
): RelayApplication {
  const adapterEnvironment = parseAdapterEnvironment(process.env);

  return new RelayApplication({
    adapters: [
      createAshbyAdapter(),
      createGreenhouseAdapter(),
      createLeverAdapter(),
      createWorkdayAdapter(),
      createSmartRecruitersAdapter(),
      createWorkableAdapter(),
      createRecruiteeAdapter({
        ...(adapterEnvironment.RECRUITEE_CAREERS_SITE_TOKEN === undefined
          ? {}
          : { careersSiteToken: adapterEnvironment.RECRUITEE_CAREERS_SITE_TOKEN }),
      }),
      createTeamtailorAdapter({
        ...(adapterEnvironment.TEAMTAILOR_API_TOKEN === undefined
          ? {}
          : { apiToken: adapterEnvironment.TEAMTAILOR_API_TOKEN }),
        region: adapterEnvironment.TEAMTAILOR_REGION,
      }),
      createPinpointAdapter(),
    ],
    boardRegistry: new PostgresBoardRegistry(prisma),
    ingestionStore: new PostgresIngestionStore(prisma),
    webhookStore: new PostgresWebhookStore(prisma, webhookSecretEncryptionKey),
  });
}

function validateInvocation(invocation: CliInvocation): void {
  const { command, subcommand } = invocation;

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

  if (command === 'boards' && subcommand === 'list') {
    requiredPositionals(invocation, 0);
    parseOptionalProvider(invocation.provider);
    parseJsonStatus(BoardStatusSchema, invocation.status, 'board status');
    parseLimit(invocation);
    parseOffset(invocation);

    return;
  }

  if (
    (command === 'boards' && (subcommand === 'get' || subcommand === 'verify')) ||
    (command === 'sync' && subcommand === 'board')
  ) {
    requiredPositionals(invocation, 2);
    parseProvider(positional(invocation, 0));

    return;
  }

  if (command === 'jobs' && subcommand === 'list') {
    requiredPositionals(invocation, 0);
    parseOptionalProvider(invocation.provider);
    parseLimit(invocation);
    parseOffset(invocation);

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

async function execute(invocation: CliInvocation): Promise<unknown> {
  let importCandidates: readonly DiscoveryCandidate[] | undefined;

  if (invocation.command === 'boards' && invocation.subcommand === 'import') {
    const file = invocation.file;

    if (file === undefined) {
      throw new CliError('boards import requires --file <path>', 'INVALID_ARGUMENTS', 2);
    }

    const parsed = await readJsonFile(file);

    if (!Array.isArray(parsed)) {
      throw new CliError(
        'Import file must contain a JSON array of discovery candidates',
        'INVALID_JSON',
        2,
      );
    }

    const candidateResult = z.array(DiscoveryCandidateSchema).safeParse(parsed);

    if (!candidateResult.success) {
      throw new CliError(
        `Import file contains invalid discovery candidates: ${candidateResult.error.message}`,
        'INVALID_JSON',
        2,
      );
    }

    importCandidates = candidateResult.data;
  }

  const prisma = createPrismaClient();
  const abortController = new AbortController();
  const onSigint = (): void => {
    interrupted = true;
    abortController.abort(new Error('Interrupted by SIGINT'));
  };
  const onSigterm = (): void => {
    interrupted = true;
    abortController.abort(new Error('Interrupted by SIGTERM'));
  };
  const supportsCancellation =
    (invocation.command === 'boards' && invocation.subcommand === 'verify') ||
    (invocation.command === 'sync' &&
      (invocation.subcommand === 'board' || invocation.subcommand === 'verified'));

  if (supportsCancellation) {
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
  }

  try {
    await prisma.$connect();
    const webhookSecretEncryptionKey = process.env.WEBHOOK_SECRET_ENCRYPTION_KEY?.trim();

    if (webhookSecretEncryptionKey === undefined || webhookSecretEncryptionKey.length < 43) {
      throw new CliError(
        'WEBHOOK_SECRET_ENCRYPTION_KEY must be configured with a base64-encoded 32-byte key',
        'INVALID_CONFIGURATION',
        1,
      );
    }

    const application = createApplication(prisma, webhookSecretEncryptionKey);
    const command = invocation.command;
    const subcommand = invocation.subcommand;

    if (command === 'boards' && subcommand === 'discover') {
      requiredPositionals(invocation, 1);
      const url = positional(invocation, 0);
      const result = await application.boards.discoverUrl(url);

      if (result === undefined) {
        throw new CliError(
          'URL does not match a supported ATS career board',
          'UNSUPPORTED_BOARD_URL',
          2,
        );
      }

      return result;
    }

    if (command === 'boards' && subcommand === 'discover-many') {
      if (invocation.positionals.length === 0) {
        throw new CliError('Provide at least one career board URL', 'INVALID_ARGUMENTS', 2);
      }

      return application.boards.discoverMany(invocation.positionals);
    }

    if (command === 'boards' && subcommand === 'import') {
      return application.boards.importCandidates(importCandidates ?? []);
    }

    if (command === 'boards' && subcommand === 'list') {
      if (invocation.positionals.length !== 0) {
        throw new CliError(
          'boards list does not accept positional arguments',
          'INVALID_ARGUMENTS',
          2,
        );
      }

      const status = parseJsonStatus(BoardStatusSchema, invocation.status, 'board status');

      const provider = parseOptionalProvider(invocation.provider);

      return application.boards.listBoards({
        ...(provider === undefined ? {} : { provider }),
        ...(status === undefined ? {} : { status }),
        limit: parseLimit(invocation),
        offset: parseOffset(invocation),
      });
    }

    if (command === 'boards' && subcommand === 'get') {
      requiredPositionals(invocation, 2);
      const providerValue = positional(invocation, 0);
      const boardId = positional(invocation, 1);
      const board = await application.boards.getBoard(parseProvider(providerValue), boardId);

      if (board === undefined) {
        throw new CliError('Board was not found', 'BOARD_NOT_FOUND', 3);
      }

      return board;
    }

    if (command === 'boards' && subcommand === 'verify') {
      requiredPositionals(invocation, 2);
      const providerValue = positional(invocation, 0);
      const boardId = positional(invocation, 1);
      const provider = parseProvider(providerValue);
      const board = await application.boards.getBoard(provider, boardId);

      if (board === undefined) {
        throw new CliError('Board was not found', 'BOARD_NOT_FOUND', 3);
      }

      return application.boards.verifyBoard(provider, boardId, {
        signal: abortController.signal,
        requestId: randomUUID(),
      });
    }

    if (command === 'jobs' && subcommand === 'list') {
      if (invocation.positionals.length !== 0) {
        throw new CliError(
          'jobs list does not accept positional arguments',
          'INVALID_ARGUMENTS',
          2,
        );
      }

      const provider = parseOptionalProvider(invocation.provider);

      return application.jobs.listJobs({
        ...(provider === undefined ? {} : { provider }),
        ...(invocation.boardId === undefined ? {} : { boardId: invocation.boardId }),
        limit: parseLimit(invocation),
        offset: parseOffset(invocation),
      });
    }

    if (command === 'sync' && subcommand === 'board') {
      requiredPositionals(invocation, 2);
      const providerValue = positional(invocation, 0);
      const boardId = positional(invocation, 1);
      const provider = parseProvider(providerValue);
      const board = await application.boards.getBoard(provider, boardId);

      if (board === undefined) {
        throw new CliError('Board was not found', 'BOARD_NOT_FOUND', 3);
      }

      return application.jobs.syncBoard({ provider, boardId }, abortController.signal);
    }

    if (command === 'sync' && subcommand === 'verified') {
      requiredPositionals(invocation, 0);

      return application.jobs.syncVerifiedBoards(abortController.signal);
    }

    if (command === 'sync-runs' && subcommand === 'list') {
      if (invocation.positionals.length !== 0) {
        throw new CliError(
          'sync-runs list does not accept positional arguments',
          'INVALID_ARGUMENTS',
          2,
        );
      }

      const status = parseJsonStatus(SyncRunStatusSchema, invocation.status, 'sync-run status');

      const provider = parseOptionalProvider(invocation.provider);

      return application.jobs.listSyncRuns({
        ...(provider === undefined ? {} : { provider }),
        ...(invocation.boardId === undefined ? {} : { boardId: invocation.boardId }),
        ...(status === undefined ? {} : { status }),
        limit: parseLimit(invocation),
        offset: parseOffset(invocation),
      });
    }

    if (command === 'sync-runs' && subcommand === 'get') {
      requiredPositionals(invocation, 1);
      const runId = positional(invocation, 0);
      const run = await application.jobs.getSyncRun(runId);

      if (run === undefined) {
        throw new CliError('Sync run was not found', 'SYNC_RUN_NOT_FOUND', 3);
      }

      return run;
    }

    throw new CliError(
      `Unknown command: ${[command, subcommand].filter(Boolean).join(' ') || '(none)'}`,
      'UNKNOWN_COMMAND',
      2,
    );
  } finally {
    if (supportsCancellation) {
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
    }

    await prisma.$disconnect();
  }
}

async function main(): Promise<void> {
  let invocation: CliInvocation | undefined;

  try {
    invocation = parseInvocation(process.argv.slice(2));

    if (invocation.help || invocation.command === undefined) {
      process.stdout.write(HELP);

      return;
    }

    validateInvocation(invocation);
    const result = await execute(invocation);

    writeResult(result, invocation.json);

    if (interrupted) {
      process.exitCode = 130;
    }
  } catch (error) {
    const normalizedError = interrupted
      ? new CliError('Operation interrupted', 'INTERRUPTED', 130)
      : invocation === undefined && !(error instanceof CliError)
        ? new CliError(
            error instanceof Error ? error.message : 'Invalid command arguments',
            'INVALID_ARGUMENTS',
            2,
          )
        : error;
    const exitCode = writeError(normalizedError, invocation?.json ?? false);

    process.exitCode = interrupted ? 130 : exitCode;
  }
}

await main();
