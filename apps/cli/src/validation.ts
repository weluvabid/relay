import { BoardStatusSchema } from '@relay/discovery';
import { SyncRunStatusSchema } from '@relay/ingestion';

import type { CliInvocation } from './arguments.ts';
import {
  CliError,
  parseJsonStatus,
  parseLimit,
  parseOffset,
  parseOptionalProvider,
  parseProvider,
  positional,
  requiredPositionals,
} from './helpers.ts';

export function validateInvocation(invocation: CliInvocation): void {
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
