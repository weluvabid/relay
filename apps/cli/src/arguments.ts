import { parseArgs } from 'node:util';

export interface CliInvocation {
  readonly command: string | undefined;
  readonly subcommand: string | undefined;
  readonly positionals: readonly string[];
  readonly json: boolean;
  readonly help: boolean;
  readonly file: string | undefined;
  readonly provider: string | undefined;
  readonly status: string | undefined;
  readonly boardId: string | undefined;
  readonly limit: string | undefined;
  readonly offset: string | undefined;
}

export function parseInvocation(args: readonly string[]): CliInvocation {
  const parsed = parseArgs({
    args: [...args],
    options: {
      json: { type: 'boolean', short: 'j' },
      help: { type: 'boolean', short: 'h' },
      file: { type: 'string', short: 'f' },
      provider: { type: 'string' },
      status: { type: 'string' },
      'board-id': { type: 'string' },
      limit: { type: 'string' },
      offset: { type: 'string' },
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
    help: parsed.values.help ?? false,
    file: parsed.values.file,
    provider: parsed.values.provider,
    status: parsed.values.status,
    boardId: parsed.values['board-id'],
    limit: parsed.values.limit,
    offset: parsed.values.offset,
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

  if (!/^(0|[1-9]\d*)$/.test(value)) {
    throw new Error(`--${name} must be a non-negative integer`);
  }

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    throw new Error(`--${name} must be between 0 and ${maximum}`);
  }

  return parsed;
}
