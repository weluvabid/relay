import { readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import * as z from 'zod';

import { createDefaultAdapters } from '@relay/adapter-catalog';
import { createRelayLogger } from '@relay/observability';
import { RelayApplication } from '@relay/application';
import {
  BoardStatusSchema,
  DiscoveryCandidateSchema,
  normalizeDiscoveryCandidate,
} from '@relay/discovery';
import { EmploymentTypeSchema, normalizeSearchQuery, WorkplaceTypeSchema } from '@relay/domain';
import type { DiscoveryCandidate } from '@relay/discovery';
import { SyncRunStatusSchema } from '@relay/ingestion';
import type { JobSearchPage } from '@relay/ingestion';
import {
  PostgresBoardRegistry,
  PostgresIngestionStore,
  PostgresWebhookStore,
  createPrismaClient,
  parseWebhookSecretPreviousKeys,
} from '@relay/persistence';
import type { WebhookSecretCipherOptions } from '@relay/persistence';

import { AtsDirectoryImportError, parseAtsDirectoryCsv } from './ats-directory.ts';
import { parseInvocation } from './arguments.ts';
import { writeResult } from './output.ts';
import type { CliInvocation } from './arguments.ts';
import {
  CliError,
  parseJsonStatus,
  parseLimit,
  parseOffset,
  parseOptionalProvider,
  parseProvider,
  positional,
  readJsonFile,
  readJsonLinesFile,
  writeJsonLinesFile,
  requiredPositionals,
} from './helpers.ts';
import { validateInvocation } from './validation.ts';

const logger = createRelayLogger(
  'cli',
  {
    level: process.env.LOG_LEVEL ?? 'info',
  },
  pino.destination(2),
);

let interrupted = false;

const HELP = `Relay CLI

Usage:
  pnpm relay [--json] <command> <subcommand> [options]

Source catalog:
  sources list [--provider <provider>] [--limit <n>] [--offset <n>]
  sources export --file <registry.jsonl> [--provider <provider>]

Boards:
  boards discover <url>
  boards discover-many <url> [url ...]
  boards import --file <candidates.json|candidates.jsonl>
  boards import-directory --file <ats-company-directory.csv>
  boards list [--provider <provider>] [--status <status>] [--limit <n>] [--offset <n>]
  boards get <provider> <board-id>
  boards verify <provider> <board-id>
  boards verifications <provider> <board-id> [--limit <n>] [--offset <n>]

Jobs and sync:
  jobs list [--provider <provider>] [--board-id <id>] [--limit <n>] [--offset <n>]
  jobs search <query> [--provider <provider>] [--board-id <id>] [--employment-type <type> ...]
              [--country-code <ISO-2> ...] [--workplace-type <type> ...]
              [--published-after <timestamp>] [--published-before <timestamp>]
              [--limit <1-50>] [--cursor <opaque-cursor>]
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
      --employment-type  Repeatable canonical employment type filter
      --country-code     Repeatable ISO Alpha-2 country filter
      --workplace-type   Repeatable workplace type filter
      --published-after  Inclusive publication timestamp lower bound
      --published-before Inclusive publication timestamp upper bound
      --cursor           Opaque search continuation cursor
  -h, --help             Show this help

Exit codes:
  0 success  1 operational failure  2 invalid usage  3 resource not found  130 interrupted
`;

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

function createApplication(
  prisma: ReturnType<typeof createPrismaClient>,
  webhookSecretEncryptionKey: string,
  secretCipherOptions: WebhookSecretCipherOptions,
): RelayApplication {
  return new RelayApplication({
    adapters: createDefaultAdapters(),
    boardRegistry: new PostgresBoardRegistry(prisma),
    ingestionStore: new PostgresIngestionStore(prisma),
    webhookStore: new PostgresWebhookStore(prisma, webhookSecretEncryptionKey, secretCipherOptions),
  });
}

async function execute(invocation: CliInvocation): Promise<unknown> {
  let importCandidates: readonly DiscoveryCandidate[] | undefined;
  let importDirectoryCandidates: readonly DiscoveryCandidate[] | undefined;

  if (invocation.command === 'boards' && invocation.subcommand === 'import-directory') {
    const file = invocation.file;

    if (file === undefined) {
      throw new CliError('boards import-directory requires --file <path>', 'INVALID_ARGUMENTS', 2);
    }

    let source: string;

    try {
      const fileStats = await stat(file);

      if (!fileStats.isFile()) {
        throw new CliError(
          'ATS directory import path must be a regular file',
          'INVALID_ARGUMENTS',
          2,
        );
      }

      if (fileStats.size > 10_000_000) {
        throw new CliError(
          'ATS directory CSV exceeds the 10 MB import limit',
          'INVALID_ARGUMENTS',
          2,
        );
      }

      source = await readFile(file, 'utf8');
    } catch (error) {
      if (error instanceof CliError) {
        throw error;
      }

      throw new CliError(
        `Unable to read ${file}: ${error instanceof Error ? error.message : 'unknown error'}`,
        'FILE_READ_FAILED',
        1,
      );
    }

    try {
      importDirectoryCandidates = parseAtsDirectoryCsv(source);
    } catch (error) {
      if (error instanceof AtsDirectoryImportError) {
        throw new CliError(error.message, 'INVALID_CSV', 2);
      }

      throw error;
    }
  }

  if (invocation.command === 'boards' && invocation.subcommand === 'import') {
    const file = invocation.file;

    if (file === undefined) {
      throw new CliError('boards import requires --file <path>', 'INVALID_ARGUMENTS', 2);
    }

    if (!file.endsWith('.jsonl') && !file.endsWith('.ndjson')) {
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

      importCandidates = candidateResult.data.map((candidate, index) => {
        try {
          return normalizeDiscoveryCandidate(candidate);
        } catch (error) {
          throw new CliError(
            `Invalid discovery candidate at index ${index}: ${error instanceof Error ? error.message : 'invalid candidate'}`,
            'INVALID_JSON',
            2,
          );
        }
      });
    }
  }

  const prisma = createPrismaClient(undefined, { allowExitOnIdle: true });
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

    const application = createApplication(prisma, webhookSecretEncryptionKey, {
      activeKeyId: process.env.WEBHOOK_SECRET_ENCRYPTION_KEY_ID?.trim() || 'primary',
      previousKeys: parseWebhookSecretPreviousKeys(
        process.env.WEBHOOK_SECRET_ENCRYPTION_PREVIOUS_KEYS ?? '',
      ),
    });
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

    if (command === 'boards' && subcommand === 'import-directory') {
      const candidates = importDirectoryCandidates ?? [];
      let imported = 0;
      let batches = 0;

      for (let offset = 0; offset < candidates.length; offset += 500) {
        const batch = candidates.slice(offset, offset + 500);

        await application.boards.importCandidates(batch);
        imported += batch.length;
        batches += 1;
      }

      return {
        dataset: 'lastroundai-ats-company-directory-2026-08',
        importedCandidates: imported,
        batches,
        format: 'csv',
        replaySafe: true,
      };
    }

    if (command === 'boards' && subcommand === 'import') {
      const file = invocation.file;

      if (file !== undefined && (file.endsWith('.jsonl') || file.endsWith('.ndjson'))) {
        const batch: DiscoveryCandidate[] = [];
        let imported = 0;
        let batches = 0;

        for await (const item of readJsonLinesFile(file)) {
          const candidate = DiscoveryCandidateSchema.safeParse(item.value);

          if (!candidate.success) {
            throw new CliError(
              `Invalid discovery candidate at ${file}:${item.line}: ${candidate.error.message}`,
              'INVALID_JSON',
              2,
            );
          }

          try {
            batch.push(normalizeDiscoveryCandidate(candidate.data));
          } catch (error) {
            throw new CliError(
              `Invalid discovery candidate at ${file}:${item.line}: ${error instanceof Error ? error.message : 'invalid candidate'}`,
              'INVALID_JSON',
              2,
            );
          }

          if (batch.length === 500) {
            await application.boards.importCandidates(batch);
            imported += batch.length;
            batches += 1;
            batch.length = 0;
          }
        }

        if (batch.length > 0) {
          await application.boards.importCandidates(batch);
          imported += batch.length;
          batches += 1;
        }

        return { importedCandidates: imported, batches, format: 'jsonl', replaySafe: true };
      }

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

    if (command === 'sources' && subcommand === 'export') {
      const file = invocation.file;

      if (file === undefined) {
        throw new CliError('sources export requires --file <path>', 'INVALID_ARGUMENTS', 2);
      }

      const provider = parseOptionalProvider(invocation.provider);
      const records = await application.boards.listSources({
        ...(provider === undefined ? {} : { provider }),
        limit: 100_001,
        offset: 0,
      });

      if (records.length > 100_000) {
        throw new CliError(
          'Source export exceeded the 100,000-record safety limit; export one provider at a time',
          'EXPORT_LIMIT_EXCEEDED',
          2,
        );
      }

      const result = await writeJsonLinesFile(
        file,
        (async function* () {
          yield* records;
        })(),
      );

      return {
        file,
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        ...result,
      };
    }

    if (command === 'sources' && subcommand === 'list') {
      const provider = parseOptionalProvider(invocation.provider);

      return application.boards.listSources({
        ...(provider === undefined ? {} : { provider }),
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

    if (command === 'boards' && subcommand === 'verifications') {
      requiredPositionals(invocation, 2);
      const provider = parseProvider(positional(invocation, 0));
      const boardId = positional(invocation, 1);

      return application.boards.listVerificationAttempts(provider, boardId, {
        limit: parseLimit(invocation),
        offset: parseOffset(invocation),
      });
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

    if (command === 'jobs' && subcommand === 'search') {
      const query = normalizeSearchQuery(invocation.positionals.join(' '));
      const provider = parseOptionalProvider(invocation.provider);
      let page: JobSearchPage;

      try {
        page = await application.jobs.searchJobsPage({
          query,
          limit: Number(invocation.limit ?? 20),
          ...(provider === undefined ? {} : { provider }),
          ...(invocation.boardId === undefined ? {} : { boardId: invocation.boardId }),
          ...(invocation.employmentTypes === undefined
            ? {}
            : {
                employmentTypes: invocation.employmentTypes.map((value) =>
                  EmploymentTypeSchema.parse(value),
                ),
              }),
          ...(invocation.countryCodes === undefined
            ? {}
            : { countryCodes: invocation.countryCodes.map((value) => value.toUpperCase()) }),
          ...(invocation.workplaceTypes === undefined
            ? {}
            : {
                workplaceTypes: invocation.workplaceTypes.map((value) =>
                  WorkplaceTypeSchema.parse(value),
                ),
              }),
          ...(invocation.publishedAfter === undefined
            ? {}
            : { publishedAfter: invocation.publishedAfter }),
          ...(invocation.publishedBefore === undefined
            ? {}
            : { publishedBefore: invocation.publishedBefore }),
          ...(invocation.cursor === undefined ? {} : { cursor: invocation.cursor }),
        });
      } catch (error) {
        if (error instanceof RangeError || error instanceof TypeError) {
          throw new CliError(error.message, 'INVALID_SEARCH_REQUEST', 2);
        }

        throw error;
      }

      return {
        data: page.jobs,
        page: {
          limit: Number(invocation.limit ?? 20),
          hasMore: page.nextCursor !== undefined,
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        },
      };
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
