import { readFile } from 'node:fs/promises';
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
