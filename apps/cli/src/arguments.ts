import { parseArgs } from 'node:util';
import * as z from 'zod';

const CliDecimalIntegerSchema = z
  .string()
  .regex(/^(0|[1-9]\d*)$/u)
  .transform(Number)
  .pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER));

export interface CliInvocation {
  readonly command: string | undefined;
  readonly subcommand: string | undefined;
  readonly positionals: readonly string[];
  readonly json: boolean;
  readonly verbose: boolean;
  readonly help: boolean;
  readonly all: boolean;
  readonly dryRun: boolean;
  readonly forceRefresh: boolean;
  readonly yes: boolean;
  readonly slug: string | undefined;
  readonly concurrency: string | undefined;
  readonly file: string | undefined;
  readonly provider: string | undefined;
  readonly status: string | undefined;
  readonly boardId: string | undefined;
  readonly limit: string | undefined;
  readonly offset: string | undefined;
  readonly cursor: string | undefined;
  readonly employmentTypes: readonly string[] | undefined;
  readonly countryCodes: readonly string[] | undefined;
  readonly workplaceTypes: readonly string[] | undefined;
  readonly publishedAfter: string | undefined;
  readonly publishedBefore: string | undefined;
}

export function parseInvocation(args: readonly string[]): CliInvocation {
  const parsed = parseArgs({
    args: [...args],
    options: {
      json: { type: 'boolean', short: 'j' },
      verbose: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
      all: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      'force-refresh': { type: 'boolean' },
      yes: { type: 'boolean' },
      slug: { type: 'string' },
      concurrency: { type: 'string' },
      file: { type: 'string', short: 'f' },
      provider: { type: 'string' },
      status: { type: 'string' },
      'board-id': { type: 'string' },
      limit: { type: 'string' },
      offset: { type: 'string' },
      cursor: { type: 'string' },
      'employment-type': { type: 'string', multiple: true },
      'country-code': { type: 'string', multiple: true },
      'workplace-type': { type: 'string', multiple: true },
      'published-after': { type: 'string' },
      'published-before': { type: 'string' },
    },
    allowPositionals: true,
    strict: true,
  });

  const [command, subcommand, ...positionals] = parsed.positionals;

  return {
    command,
    subcommand,
    positionals,
    json: parsed.values.json ?? false,
    verbose: parsed.values.verbose ?? false,
    help: parsed.values.help ?? false,
    all: parsed.values.all ?? false,
    dryRun: parsed.values['dry-run'] ?? false,
    forceRefresh: parsed.values['force-refresh'] ?? false,
    yes: parsed.values.yes ?? false,
    slug: parsed.values.slug,
    concurrency: parsed.values.concurrency,
    file: parsed.values.file,
    provider: parsed.values.provider,
    status: parsed.values.status,
    boardId: parsed.values['board-id'],
    limit: parsed.values.limit,
    offset: parsed.values.offset,
    cursor: parsed.values.cursor,
    employmentTypes: parsed.values['employment-type'],
    countryCodes: parsed.values['country-code'],
    workplaceTypes: parsed.values['workplace-type'],
    publishedAfter: parsed.values['published-after'],
    publishedBefore: parsed.values['published-before'],
  };
}

export function parseIntegerOption(
  value: string | undefined,
  name: string,
  fallback: number,
  maximum: number,
): number {
  if (value === undefined) {
    return fallback;
  }

  const parsed = CliDecimalIntegerSchema.safeParse(value);

  if (!parsed.success) {
    throw new Error(`--${name} must be a non-negative integer`);
  }

  if (parsed.data > maximum) {
    throw new Error(`--${name} must be between 0 and ${maximum}`);
  }

  return parsed.data;
}
