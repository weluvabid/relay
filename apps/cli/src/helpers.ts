import { readFile, rename, rm } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type * as z from 'zod';

import { ATSProviderSchema } from '@relay/domain';
import { parseIntegerOption } from './arguments.ts';
import type { CliInvocation } from './arguments.ts';

export class CliError extends Error {
  readonly exitCode: number;
  readonly code: string;

  constructor(message: string, code: string, exitCode: number) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function boardNotFoundError(provider: string, boardId: string): CliError {
  return new CliError(
    `Board ${provider}/${boardId} was not found. Run \`relay boards discover <career-board-url>\` to add it, or \`relay boards list --provider ${provider}\` to inspect known boards.`,
    'BOARD_NOT_FOUND',
    3,
  );
}

export function getSyncExitCode(value: unknown): number | undefined {
  const results = Array.isArray(value) ? value : [value];
  let cancelled = false;

  for (const result of results) {
    if (typeof result !== 'object' || result === null || !('status' in result)) {
      continue;
    }

    if (result.status === 'failed') {
      return 1;
    }

    if (result.status === 'cancelled') {
      cancelled = true;
    }
  }

  return cancelled ? 130 : undefined;
}

export function getVerificationExitCode(value: unknown): number | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('providers' in value) ||
    !Array.isArray(value.providers)
  ) {
    return undefined;
  }

  return value.providers.some(
    (provider) =>
      typeof provider === 'object' &&
      provider !== null &&
      'failed' in provider &&
      typeof provider.failed === 'number' &&
      provider.failed > 0,
  )
    ? 1
    : undefined;
}

export function requiredPositionals(invocation: CliInvocation, count: number): void {
  if (invocation.positionals.length !== count) {
    throw new CliError(
      `Expected ${count} positional argument(s), received ${invocation.positionals.length}`,
      'INVALID_ARGUMENTS',
      2,
    );
  }
}

export function positional(invocation: CliInvocation, index: number): string {
  const value = invocation.positionals[index];

  if (value === undefined) {
    throw new CliError(`Missing positional argument at index ${index}`, 'INVALID_ARGUMENTS', 2);
  }

  return value;
}

export function parseProvider(value: string | undefined) {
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

export function parseIntegerOptionForCli(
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

export function parseLimit(invocation: CliInvocation): number {
  return parseIntegerOptionForCli(invocation.limit, 'limit', 50, 500);
}

export function parseOffset(invocation: CliInvocation): number {
  return parseIntegerOptionForCli(invocation.offset, 'offset', 0, Number.MAX_SAFE_INTEGER);
}

export function parseOptionalProvider(value: string | undefined) {
  if (value === undefined) {
    return undefined;
  }

  return parseProvider(value);
}

export function parseJsonStatus<T extends z.ZodType>(
  schema: T,
  value: string | undefined,
  label: string,
) {
  if (value === undefined) {
    return undefined;
  }

  const parsed = schema.safeParse(value);

  if (!parsed.success) {
    throw new CliError(`Invalid ${label}: ${value}`, 'INVALID_ARGUMENTS', 2);
  }

  return parsed.data;
}

export async function readJsonFile(path: string): Promise<unknown> {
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

export async function* readJsonLinesFile(path: string): AsyncGenerator<{
  readonly value: unknown;
  readonly line: number;
}> {
  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;

  try {
    for await (const line of lines) {
      lineNumber += 1;

      if (line.trim().length === 0) {
        continue;
      }

      if (Buffer.byteLength(line, 'utf8') > 1_000_000) {
        throw new CliError(`JSONL line ${lineNumber} exceeds the 1 MB limit`, 'INVALID_JSON', 2);
      }

      try {
        yield { value: JSON.parse(line) as unknown, line: lineNumber };
      } catch (error) {
        throw new CliError(
          `Invalid JSONL at ${path}:${lineNumber}: ${error instanceof Error ? error.message : 'unknown error'}`,
          'INVALID_JSON',
          2,
        );
      }
    }
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }

    throw new CliError(
      `Unable to read ${path}: ${error instanceof Error ? error.message : 'unknown error'}`,
      'FILE_READ_FAILED',
      1,
    );
  } finally {
    lines.close();
    input.destroy();
  }
}

export async function writeJsonLinesFile(
  path: string,
  records: AsyncIterable<unknown>,
): Promise<{ readonly recordCount: number; readonly sha256: string }> {
  const temporaryPath = `${path}.tmp-${randomUUID()}`;
  const hash = createHash('sha256');
  let recordCount = 0;

  async function* serializeRecords(): AsyncGenerator<string> {
    for await (const record of records) {
      const serialized = JSON.stringify(record);

      if (serialized === undefined) {
        throw new CliError(
          'JSONL export records must be JSON-serializable values',
          'INVALID_JSON',
          2,
        );
      }

      const line = `${serialized}\n`;

      hash.update(line);
      recordCount += 1;
      yield line;
    }
  }

  try {
    await pipeline(
      Readable.from(serializeRecords()),
      createWriteStream(temporaryPath, { encoding: 'utf8', flags: 'wx' }),
    );
    await rename(temporaryPath, path);

    return { recordCount, sha256: hash.digest('hex') };
  } catch (error) {
    await rm(temporaryPath, { force: true });

    if (error instanceof CliError) {
      throw error;
    }

    throw new CliError(
      `Unable to export JSONL to ${path}: ${error instanceof Error ? error.message : 'unknown error'}`,
      'FILE_WRITE_FAILED',
      1,
    );
  }
}
