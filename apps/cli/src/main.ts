import { rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import * as z from 'zod';

import { createDefaultAdapters } from '@relay/adapter-catalog';
import { createRelayLogger } from '@relay/observability';
import { RelayApplication } from '@relay/application';
import {
  BoardStatusSchema,
  DiscoveryCandidateSchema,
  CompanyEnrichmentSchema,
  normalizeDiscoveryCandidate,
} from '@relay/discovery';
import {
  ATS_PROVIDERS,
  EmploymentTypeSchema,
  normalizeSearchQuery,
  WorkplaceTypeSchema,
} from '@relay/domain';
import type { BoardRecord, DiscoveryCandidate, CompanyEnrichment } from '@relay/discovery';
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

import { isSourcingProvider, sourceSourcingCatalog, sourceSourcingSlug } from './sourcing.ts';
import type { SourcingProvider } from './sourcing.ts';
import { mapSettledWithConcurrency } from './concurrency.ts';
import { findCrossProviderCompanyMatches } from './company-candidates.ts';
import { parseInvocation } from './arguments.ts';
import { writeResult } from './output.ts';
import type { CliInvocation } from './arguments.ts';
import {
  CliError,
  boardNotFoundError,
  getSyncExitCode,
  getVerificationExitCode,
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
import { initializeEnvironment } from './init.ts';
import { runInteractiveCli, showSettingsMenu } from './interactive.ts';
import { RelaySettingsStore } from './settings.ts';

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
  pnpm relay                         Open the interactive workspace
  pnpm relay add <company...>        Connect companies by catalog alias
  pnpm relay add --file <companies.txt>
  pnpm relay [--json] <command> <subcommand> [options]

Setup:
  init [--yes]

Interactive:
  add [company-alias ...] [--file <companies.txt>] [--yes]
  settings                 Open persistent Relay settings

Source catalog:
  sources list [--provider <provider>] [--limit <n>] [--offset <n>]
  sources export --file <registry.jsonl> [--provider <provider>]
  sourcing <provider> (--slug <board-slug> | --all) [--yes] [--dry-run] [--force-refresh]
    providers: ashby, greenhouse, lever, smartrecruiters, workable, recruitee, teamtailor, pinpoint

Companies:
  companies candidates [--limit <n>] [--offset <n>]
  companies import-enrichment --file <company-enrichment.jsonl>

Boards:
  boards discover <url>
  boards discover-many <url> [url ...]
  boards import --file <candidates.json|candidates.jsonl>
  boards list [--provider <provider>] [--status <status>] [--limit <n>] [--offset <n>]
  boards get <provider> <board-id>
  boards verify <provider> <board-id>
  boards verify-candidates --provider <provider> [--limit <1-1000>] [--concurrency <1-8>] [--dry-run]
  boards verify-candidates --all [--concurrency <1-8>] [--dry-run]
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
  -v, --verbose          Show retry and recovery diagnostics
  -f, --file <path>      Read command-specific input from a file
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
      --all               Verify all candidates or source the complete provider catalog (explicit opt-in)
      --dry-run           Show preflight or candidate counts without downloading or importing
      --slug               Provider board slug for targeted sourcing
      --yes                Approve setup, catalog downloads and company imports
      --force-refresh      Bypass the local catalog metadata revalidation interval
      --concurrency       Concurrent verifications per provider (default 2, maximum 8)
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
  verbose: boolean,
  settings: RelaySettingsStore,
): RelayApplication {
  return new RelayApplication({
    adapters: createDefaultAdapters(),
    boardRegistry: new PostgresBoardRegistry(prisma, {
      processRole: 'cli',
      onTransactionDiagnostic: (event) => {
        if (!verbose) return;

        if (event.phase === 'recovered') {
          logger.info(event, 'Database transaction recovered after retry');
        } else {
          logger.warn(event, 'Database transaction conflict');
        }
      },
    }),
    ingestionStore: new PostgresIngestionStore(prisma),
    ingestionOptions: settings.current.sync,
    webhookStore: new PostgresWebhookStore(prisma, webhookSecretEncryptionKey, secretCipherOptions),
  });
}

async function execute(invocation: CliInvocation, settings: RelaySettingsStore): Promise<unknown> {
  let importCandidates: readonly DiscoveryCandidate[] | undefined;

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

  let sourcedCandidate: DiscoveryCandidate | undefined;
  let sourcingResult: unknown;

  let sourcedProvider: SourcingProvider | undefined;
  let sourcedCatalogPath: string | undefined;

  if (invocation.command === 'sourcing' && isSourcingProvider(invocation.subcommand)) {
    const provider = invocation.subcommand;
    const slug = invocation.slug;

    const sourcingAbortController = new AbortController();
    const abortSourcing = (): void => {
      interrupted = true;
      sourcingAbortController.abort(new Error('Sourcing interrupted'));
    };

    process.once('SIGINT', abortSourcing);
    process.once('SIGTERM', abortSourcing);

    try {
      const result =
        slug === undefined
          ? await sourceSourcingCatalog({
              provider,
              approveDownload: invocation.yes,
              dryRun: invocation.dryRun,
              forceRefresh: invocation.forceRefresh,
              signal: sourcingAbortController.signal,
            })
          : await sourceSourcingSlug({
              provider,
              slug,
              approveDownload: invocation.yes,
              dryRun: invocation.dryRun,
              forceRefresh: invocation.forceRefresh,
              signal: sourcingAbortController.signal,
            });

      if (result.candidateFilePath !== undefined) {
        sourcedCatalogPath = result.candidateFilePath;
        sourcedProvider = provider;
        sourcingResult = result.summary;
      } else if (result.candidate !== undefined) {
        sourcedCandidate = result.candidate;
        sourcedProvider = provider;
        sourcingResult = result.summary;
      } else {
        return result.summary;
      }
    } catch (error) {
      throw new CliError(
        error instanceof Error ? error.message : 'Sourcing failed',
        interrupted ? 'INTERRUPTED' : 'SOURCING_FAILED',
        interrupted ? 130 : 1,
      );
    } finally {
      process.removeListener('SIGINT', abortSourcing);
      process.removeListener('SIGTERM', abortSourcing);
    }
  }

  if (invocation.command === undefined || invocation.command === 'add') {
    const databaseUrl = process.env.DATABASE_URL?.trim();
    const webhookSecretEncryptionKey = process.env.WEBHOOK_SECRET_ENCRYPTION_KEY?.trim();

    if (
      databaseUrl === undefined ||
      databaseUrl.length === 0 ||
      webhookSecretEncryptionKey === undefined ||
      webhookSecretEncryptionKey.length < 43
    ) {
      throw new CliError(
        'Relay is not initialized. Run `pnpm relay init`, then `pnpm stack:up`.',
        'INVALID_CONFIGURATION',
        1,
      );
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
    invocation.command === undefined ||
    invocation.command === 'add' ||
    (invocation.command === 'boards' &&
      (invocation.subcommand === 'verify' || invocation.subcommand === 'verify-candidates')) ||
    (invocation.command === 'sync' &&
      (invocation.subcommand === 'board' || invocation.subcommand === 'verified'));

  if (supportsCancellation) {
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
  }

  try {
    const webhookSecretEncryptionKey = process.env.WEBHOOK_SECRET_ENCRYPTION_KEY?.trim();

    if (webhookSecretEncryptionKey === undefined || webhookSecretEncryptionKey.length < 43) {
      if (invocation.command === undefined || invocation.command === 'add') {
        throw new CliError(
          'Relay is not initialized. Run `pnpm relay init`, then `pnpm stack:up`.',
          'INVALID_CONFIGURATION',
          1,
        );
      }

      throw new CliError(
        'WEBHOOK_SECRET_ENCRYPTION_KEY must be configured with a base64-encoded 32-byte key',
        'INVALID_CONFIGURATION',
        1,
      );
    }

    try {
      await prisma.$connect();
    } catch (error) {
      if (invocation.command === undefined || invocation.command === 'add') {
        const retryCommand =
          invocation.command === 'add' ? 'pnpm relay add <company-alias>' : 'pnpm relay';

        throw new CliError(
          `PostgreSQL is not reachable. Start the local stack with \`pnpm stack:up\`, then run \`${retryCommand}\` again.`,
          'DATABASE_UNAVAILABLE',
          1,
        );
      }

      throw error;
    }

    const application = createApplication(
      prisma,
      webhookSecretEncryptionKey,
      {
        activeKeyId: process.env.WEBHOOK_SECRET_ENCRYPTION_KEY_ID?.trim() || 'primary',
        previousKeys: parseWebhookSecretPreviousKeys(
          process.env.WEBHOOK_SECRET_ENCRYPTION_PREVIOUS_KEYS ?? '',
        ),
      },
      invocation.verbose || settings.current.terminal.verboseDiagnostics,
      settings,
    );
    const command = invocation.command;
    const subcommand = invocation.subcommand;

    if (command === undefined) {
      await runInteractiveCli(application, { signal: abortController.signal, settings });

      return undefined;
    }

    if (command === 'add') {
      const aliases = [
        ...(subcommand === undefined ? [] : [subcommand]),
        ...invocation.positionals,
      ];

      await runInteractiveCli(application, {
        signal: abortController.signal,
        settings,
        initialAliases: aliases,
        ...(invocation.file === undefined ? {} : { companyFile: invocation.file }),
        yes: invocation.yes,
      });

      return undefined;
    }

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

    if (command === 'sourcing' && sourcedProvider !== undefined) {
      if (sourcedCatalogPath !== undefined) {
        const batch: DiscoveryCandidate[] = [];
        let importedCandidates = 0;
        let batches = 0;

        try {
          for await (const item of readJsonLinesFile(sourcedCatalogPath)) {
            const parsed = DiscoveryCandidateSchema.safeParse(item.value);

            if (!parsed.success) {
              throw new CliError(
                `Invalid sourced candidate at ${sourcedCatalogPath}:${item.line}: ${parsed.error.message}`,
                'SOURCING_FAILED',
                1,
              );
            }

            batch.push(normalizeDiscoveryCandidate(parsed.data));

            if (batch.length === 500) {
              const imported = await application.boards.importCandidates(batch);

              importedCandidates += imported.length;
              batches += 1;
              batch.length = 0;
            }
          }

          if (batch.length > 0) {
            const imported = await application.boards.importCandidates(batch);

            importedCandidates += imported.length;
            batches += 1;
          }
        } finally {
          await rm(sourcedCatalogPath, { force: true });
        }

        return {
          ...(typeof sourcingResult === 'object' && sourcingResult !== null ? sourcingResult : {}),
          importedCandidates,
          batches,
          replaySafe: true,
        };
      }

      if (sourcedCandidate === undefined) {
        throw new CliError('Sourcing completed without a candidate', 'SOURCING_FAILED', 1);
      }

      const imported = await application.boards.importCandidates([sourcedCandidate]);
      const [board] = imported;

      if (board === undefined) {
        throw new CliError('Sourcing candidate was not persisted', 'SOURCING_FAILED', 1);
      }

      return {
        ...(typeof sourcingResult === 'object' && sourcingResult !== null ? sourcingResult : {}),
        importedCandidates: imported.length,
        board,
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

    if (command === 'companies' && subcommand === 'candidates') {
      const records = await application.boards.listBoards();
      const matches = findCrossProviderCompanyMatches(records);

      const offset = parseOffset(invocation);
      const limit = parseLimit(invocation);

      return {
        totalMatches: matches.length,
        offset,
        limit,
        matches: matches.slice(offset, offset + limit),
      };
    }

    if (command === 'companies' && subcommand === 'import-enrichment') {
      const file = invocation.file;

      if (file === undefined) {
        throw new CliError(
          'companies import-enrichment requires --file <company-enrichment.jsonl>',
          'INVALID_ARGUMENTS',
          2,
        );
      }

      let fileStats: Awaited<ReturnType<typeof stat>>;

      try {
        fileStats = await stat(file);
      } catch (error) {
        throw new CliError(
          `Unable to read ${file}: ${error instanceof Error ? error.message : 'unknown error'}`,
          'FILE_READ_FAILED',
          1,
        );
      }

      if (!fileStats.isFile() || fileStats.size > 25_000_000) {
        throw new CliError(
          'Company enrichment input must be a regular file no larger than 25 MB',
          'INVALID_ARGUMENTS',
          2,
        );
      }

      const entries: { readonly line: number; readonly value: CompanyEnrichment }[] = [];
      const seenSources = new Set<string>();

      for await (const item of readJsonLinesFile(file)) {
        const parsed = CompanyEnrichmentSchema.safeParse(item.value);

        if (!parsed.success) {
          throw new CliError(
            `Invalid company enrichment at ${file}:${item.line}: ${parsed.error.message}`,
            'INVALID_JSON',
            2,
          );
        }

        const sourceKey = `${parsed.data.provider}:${parsed.data.boardId}`;

        if (seenSources.has(sourceKey)) {
          throw new CliError(
            `Duplicate source ${sourceKey} in ${file}; provide exactly one enrichment record per ATS source`,
            'DUPLICATE_ENRICHMENT_SOURCE',
            2,
          );
        }

        seenSources.add(sourceKey);
        entries.push({ line: item.line, value: parsed.data });

        if (entries.length > 50_000) {
          throw new CliError(
            'Company enrichment import exceeds the 50,000-record safety limit',
            'IMPORT_LIMIT_EXCEEDED',
            2,
          );
        }
      }

      if (entries.length === 0) {
        throw new CliError('Company enrichment file contains no records', 'EMPTY_IMPORT', 2);
      }

      const results = await mapSettledWithConcurrency(
        entries,
        8,
        async ({ value }) => application.boards.enrichCompany(value),
        abortController.signal,
      );
      const failures = results.flatMap((result, index) =>
        result.status === 'rejected'
          ? [
              {
                line: entries[index]?.line,
                message: result.reason instanceof Error ? result.reason.message : 'Unknown error',
              },
            ]
          : [],
      );

      if (failures.length > 0) {
        const preview = failures
          .slice(0, 10)
          .map(({ line, message }) => `line ${line}: ${message}`)
          .join('; ');

        throw new CliError(
          `Company enrichment partially applied: ${results.length - failures.length} succeeded, ${failures.length} failed. Re-run is safe after correcting the failures. ${preview}`,
          'ENRICHMENT_PARTIAL_FAILURE',
          1,
        );
      }

      const applied = results.filter(
        (result) => result.status === 'fulfilled' && result.value === 'applied',
      ).length;
      const alreadyApplied = results.length - applied;

      return {
        imported: results.length,
        applied,
        alreadyApplied,
        failed: 0,
        concurrency: 8,
        replaySafe: true,
      };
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
        throw boardNotFoundError(providerValue, boardId);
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
        throw boardNotFoundError(providerValue, boardId);
      }

      return application.boards.verifyBoard(provider, boardId, {
        signal: abortController.signal,
        requestId: randomUUID(),
      });
    }

    if (command === 'boards' && subcommand === 'verify-candidates') {
      const requestedProvider = parseOptionalProvider(invocation.provider);
      const providers = requestedProvider === undefined ? ATS_PROVIDERS : [requestedProvider];
      const concurrency = Number(invocation.concurrency ?? 2);
      const limit = invocation.all ? Number.POSITIVE_INFINITY : Number(invocation.limit ?? 1000);
      const providerResults: Array<Record<string, unknown>> = [];
      const scope =
        invocation.all && requestedProvider === undefined
          ? 'all-imported-candidates'
          : invocation.all
            ? 'all-provider-imported-candidates'
            : 'provider-imported-candidates';

      for (const provider of providers) {
        const candidates: BoardRecord[] = [];
        let offset = 0;

        // Snapshot the full candidate page set before mutating board status. This avoids
        // offset pagination skipping rows as successful verifications leave the queue.
        while (true) {
          const page = await application.boards.listBoards({
            provider,
            status: 'candidate',
            limit: 500,
            offset,
          });

          candidates.push(...page.filter((board) => board.source === 'import'));

          if (page.length < 500) break;

          offset += page.length;
        }

        const unchecked = candidates.filter((board) => board.lastCheckedAt === undefined);
        const selected = unchecked.slice(0, limit);

        if (invocation.dryRun) {
          providerResults.push({
            provider,
            candidates: candidates.length,
            alreadyChecked: candidates.length - unchecked.length,
            selected: selected.length,
          });
          continue;
        }

        if (selected.length === 0) {
          providerResults.push({
            provider,
            candidates: candidates.length,
            alreadyChecked: candidates.length - unchecked.length,
            selected: 0,
            verified: 0,
            notFound: 0,
            unavailable: 0,
            authenticationRequired: 0,
            unsupported: 0,
            inactive: 0,
            failed: 0,
          });
          continue;
        }

        const counts = {
          provider,
          candidates: candidates.length,
          alreadyChecked: candidates.length - unchecked.length,
          selected: selected.length,
          verified: 0,
          notFound: 0,
          unavailable: 0,
          authenticationRequired: 0,
          unsupported: 0,
          inactive: 0,
          failed: 0,
        };
        const failures: Array<{ boardId: string; message: string }> = [];

        // Keep each result window bounded and emit progress to stderr so long runs
        // remain observable without contaminating --json output on stdout.
        for (let start = 0; start < selected.length; start += 50) {
          const batch = selected.slice(start, start + 50);
          const outcomes = await mapSettledWithConcurrency(
            batch,
            concurrency,
            (board, _index, signal) =>
              application.boards.verifyBoard(provider, board.boardId, {
                signal,
                requestId: randomUUID(),
              }),
            abortController.signal,
          );

          for (let index = 0; index < outcomes.length; index += 1) {
            const outcome = outcomes[index];

            if (outcome === undefined) continue;

            if (outcome.status === 'rejected') {
              counts.failed += 1;

              if (failures.length < 20) {
                const board = batch[index];

                failures.push({
                  boardId: board?.boardId ?? 'unknown',
                  message:
                    outcome.reason instanceof Error ? outcome.reason.message : 'Unknown error',
                });
              }

              continue;
            }

            const record = outcome.value;

            if (record.status === 'inactive') counts.inactive += 1;

            switch (record.lastVerificationStatus) {
              case 'verified':
                counts.verified += 1;
                break;
              case 'not-found':
                counts.notFound += 1;
                break;
              case 'unavailable':
                counts.unavailable += 1;
                break;
              case 'authentication-required':
                counts.authenticationRequired += 1;
                break;
              case 'unsupported':
                counts.unsupported += 1;
                break;
            }
          }

          process.stderr.write(
            `${provider}: processed ${Math.min(start + batch.length, selected.length)}/${selected.length}\n`,
          );
        }

        providerResults.push({ ...counts, ...(failures.length === 0 ? {} : { failures }) });
      }

      if (invocation.dryRun) {
        return {
          dryRun: true,
          scope,
          providers: providerResults,
          selected: providerResults.reduce(
            (total, result) => total + Number(result.selected ?? 0),
            0,
          ),
        };
      }

      return {
        dryRun: false,
        scope,
        concurrencyPerProvider: concurrency,
        providers: providerResults,
        selected: providerResults.reduce(
          (total, result) => total + Number(result.selected ?? 0),
          0,
        ),
      };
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
        throw boardNotFoundError(providerValue, boardId);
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

    if (
      invocation.help ||
      (invocation.command === undefined && !(process.stdin.isTTY && process.stdout.isTTY))
    ) {
      process.stdout.write(HELP);

      return;
    }

    if (invocation.command === undefined && invocation.json) {
      throw new CliError(
        'The interactive workspace does not support --json; use an explicit CLI command.',
        'INVALID_ARGUMENTS',
        2,
      );
    }

    if (invocation.command !== undefined) validateInvocation(invocation);

    if (invocation.command === 'add') {
      const aliases = [
        ...(invocation.subcommand === undefined ? [] : [invocation.subcommand]),
        ...invocation.positionals,
      ];
      const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;

      if (!interactive && !invocation.yes) {
        throw new CliError('Non-interactive `relay add` requires --yes', 'INVALID_ARGUMENTS', 2);
      }

      if (!interactive && aliases.length === 0 && invocation.file === undefined) {
        throw new CliError(
          'Provide company aliases or --file <companies.txt>',
          'INVALID_ARGUMENTS',
          2,
        );
      }
    }

    if (invocation.command === 'init') {
      const result = await initializeEnvironment({ yes: invocation.yes });

      if (result.status === 'created') {
        process.stdout.write(
          `Created ${result.path} with local defaults and generated application secrets.\n` +
            'Next: review .env, then run `pnpm stack:up` to start PostgreSQL, ' +
            'apply migrations, and launch the local stack.\n',
        );
      } else if (result.status === 'exists') {
        process.stdout.write(
          `${result.path} already exists; left it unchanged.\n` +
            'Review the existing values and run `pnpm stack:up` when the database ' +
            'configuration is ready.\n',
        );
      } else if (process.exitCode !== 130) {
        process.stdout.write('Setup cancelled; no files were changed.\n');
      }

      return;
    }

    const settings = await RelaySettingsStore.load();

    if (invocation.command === 'settings') {
      if (
        invocation.subcommand !== undefined ||
        invocation.positionals.length > 0 ||
        invocation.json ||
        !process.stdin.isTTY ||
        !process.stdout.isTTY
      ) {
        throw new CliError(
          '`relay settings` requires an interactive terminal and does not accept arguments',
          'INVALID_ARGUMENTS',
          2,
        );
      }

      await showSettingsMenu(settings, new AbortController().signal);

      return;
    }

    const result = await execute(invocation, settings);

    if (invocation.command !== undefined && invocation.command !== 'add') {
      writeResult(result, invocation.json);
    }

    if (invocation.command === 'sync') {
      const syncExitCode = getSyncExitCode(result);

      if (syncExitCode !== undefined) {
        process.exitCode = syncExitCode;
      }
    }

    if (invocation.command === 'boards' && invocation.subcommand === 'verify-candidates') {
      const verificationExitCode = getVerificationExitCode(result);

      if (verificationExitCode !== undefined) {
        process.exitCode = verificationExitCode;
      }
    }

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
