import assert from 'node:assert/strict';
import test from 'node:test';

import { parseInvocation } from '../src/arguments.ts';
import { CliError } from '../src/helpers.ts';
import { validateInvocation } from '../src/validation.ts';

await test('company add accepts aliases and a plain-text company list', () => {
  assert.doesNotThrow(() => validateInvocation(parseInvocation(['add', 'stripe', 'linear'])));
  assert.doesNotThrow(() =>
    validateInvocation(parseInvocation(['add', '--file', 'companies.txt', '--yes'])),
  );

  for (const args of [
    ['add', '--file', 'companies.json'],
    ['add', 'stripe', '--provider', 'ashby'],
    ['add', 'stripe', '--json'],
  ]) {
    assert.throws(
      () => validateInvocation(parseInvocation(args)),
      (error: unknown) => error instanceof CliError && error.code === 'INVALID_ARGUMENTS',
    );
  }
});

await test('CLI initialization accepts only the optional non-interactive approval flag', () => {
  assert.doesNotThrow(() => validateInvocation(parseInvocation(['init'])));
  assert.doesNotThrow(() => validateInvocation(parseInvocation(['init', '--yes'])));

  for (const args of [
    ['init', 'unexpected'],
    ['init', '--json'],
    ['init', '--all'],
    ['init', '--dry-run'],
    ['init', '--provider', 'greenhouse'],
  ]) {
    assert.throws(
      () => validateInvocation(parseInvocation(args)),
      (error: unknown) => error instanceof CliError && error.code === 'INVALID_ARGUMENTS',
    );
  }
});

await test('jobs search accepts a normalized query and repeated structured filters', () => {
  const invocation = parseInvocation([
    'jobs',
    'search',
    'senior',
    'engineer',
    '--employment-type',
    'FULL_TIME',
    '--employment-type',
    'CONTRACT',
    '--country-code',
    'us',
    '--workplace-type',
    'REMOTE',
    '--published-after',
    '2026-01-01T00:00:00Z',
    '--limit',
    '25',
  ]);

  assert.doesNotThrow(() => validateInvocation(invocation));
});

await test('jobs search rejects a missing, oversized, or blank query', () => {
  for (const args of [
    ['jobs', 'search'],
    ['jobs', 'search', '   '],
    ['jobs', 'search', 'x'.repeat(257)],
  ]) {
    assert.throws(
      () => validateInvocation(parseInvocation(args)),
      (error: unknown) => error instanceof CliError && error.code === 'INVALID_ARGUMENTS',
    );
  }
});

await test('jobs search rejects invalid enum, country, date, and page-size filters', () => {
  const invalidArguments = [
    ['jobs', 'search', 'engineer', '--employment-type', 'PERMANENT'],
    ['jobs', 'search', 'engineer', '--country-code', 'USA'],
    ['jobs', 'search', 'engineer', '--workplace-type', 'ANYWHERE'],
    ['jobs', 'search', 'engineer', '--published-after', 'yesterday'],
    ['jobs', 'search', 'engineer', '--limit', '0'],
    ['jobs', 'search', 'engineer', '--limit', '51'],
  ];

  for (const args of invalidArguments) {
    assert.throws(
      () => validateInvocation(parseInvocation(args)),
      (error: unknown) => error instanceof CliError && error.code === 'INVALID_ARGUMENTS',
    );
  }
});

await test('source catalog listing accepts provider and pagination filters', () => {
  const invocation = parseInvocation(['sources', 'list', '--provider', 'workday', '--limit', '20']);

  assert.doesNotThrow(() => validateInvocation(invocation));
});

await test('board verification history accepts provider, board ID, and pagination', () => {
  const invocation = parseInvocation([
    'boards',
    'verifications',
    'workday',
    'workday~acme~Careers',
  ]);

  assert.doesNotThrow(() => validateInvocation(invocation));
});

await test('cross-provider company candidate discovery accepts pagination only', () => {
  assert.doesNotThrow(() =>
    validateInvocation(
      parseInvocation(['companies', 'candidates', '--limit', '100', '--offset', '20']),
    ),
  );

  for (const args of [
    ['companies', 'candidates', 'extra'],
    ['companies', 'candidates', '--limit', '0'],
    ['companies', 'candidates', '--limit', '501'],
    ['companies', 'candidates', '--offset=-1'],
  ]) {
    assert.throws(
      () => validateInvocation(parseInvocation(args)),
      (error: unknown) => error instanceof CliError && error.code === 'INVALID_ARGUMENTS',
    );
  }
});

await test('company enrichment import requires a JSONL file and no positional arguments', () => {
  assert.doesNotThrow(() =>
    validateInvocation(
      parseInvocation(['companies', 'import-enrichment', '--file', 'company-enrichment.jsonl']),
    ),
  );

  for (const args of [
    ['companies', 'import-enrichment'],
    ['companies', 'import-enrichment', '--file', 'company-enrichment.csv'],
    ['companies', 'import-enrichment', '--file', 'company-enrichment.jsonl', 'extra'],
  ]) {
    assert.throws(
      () => validateInvocation(parseInvocation(args)),
      (error: unknown) => error instanceof CliError && error.code === 'INVALID_ARGUMENTS',
    );
  }
});

await test('source catalog export requires a file and accepts provider filters', () => {
  const invocation = parseInvocation([
    'sources',
    'export',
    '--file',
    'registry.jsonl',
    '--provider',
    'ashby',
  ]);

  assert.doesNotThrow(() => validateInvocation(invocation));
});

await test('Sourcing Engine accepts supported providers and requires approval', () => {
  for (const provider of [
    'ashby',
    'greenhouse',
    'lever',
    'smartrecruiters',
    'workable',
    'recruitee',
    'teamtailor',
    'pinpoint',
  ]) {
    assert.doesNotThrow(() =>
      validateInvocation(parseInvocation(['sourcing', provider, '--slug', 'board-123'])),
    );
    assert.doesNotThrow(() =>
      validateInvocation(parseInvocation(['sourcing', provider, '--slug', 'board-123', '--yes'])),
    );
    assert.doesNotThrow(() => validateInvocation(parseInvocation(['sourcing', provider, '--all'])));
    assert.doesNotThrow(() =>
      validateInvocation(parseInvocation(['sourcing', provider, '--all', '--force-refresh'])),
    );
    assert.doesNotThrow(() =>
      validateInvocation(parseInvocation(['sourcing', provider, '--all', '--yes'])),
    );
  }

  for (const args of [
    ['sourcing', 'greenhouse'],
    ['sourcing', 'greenhouse', '--slug', 'stripe', '--all'],
    ['sourcing', 'greenhouse', '--slug', '../stripe'],
    ['sourcing', 'greenhouse', '--slug', 'stripe', '--yes', '--dry-run'],
    ['sourcing', 'greenhouse', '--slug', 'stripe', 'unexpected'],
    ['sourcing', 'workday', '--slug', 'stripe'],
    ['sourcing', 'unknown', '--slug', 'stripe'],
    ['sourcing'],
    ['companies', 'candidates', '--force-refresh'],
  ]) {
    assert.throws(
      () => validateInvocation(parseInvocation(args)),
      (error: unknown) => error instanceof CliError && error.code === 'INVALID_ARGUMENTS',
    );
  }
});

await test('bulk board verification requires an explicit provider or --all', () => {
  assert.throws(
    () => validateInvocation(parseInvocation(['boards', 'verify-candidates'])),
    (error: unknown) => error instanceof CliError && error.code === 'INVALID_ARGUMENTS',
  );

  assert.doesNotThrow(() =>
    validateInvocation(
      parseInvocation([
        'boards',
        'verify-candidates',
        '--provider',
        'greenhouse',
        '--limit',
        '100',
        '--concurrency',
        '2',
        '--dry-run',
      ]),
    ),
  );

  assert.doesNotThrow(() =>
    validateInvocation(parseInvocation(['boards', 'verify-candidates', '--all', '--dry-run'])),
  );

  assert.doesNotThrow(() =>
    validateInvocation(
      parseInvocation([
        'boards',
        'verify-candidates',
        '--provider',
        'ashby',
        '--limit',
        '1000',
        '--concurrency',
        '8',
      ]),
    ),
  );
});

await test('bulk board verification rejects unsafe limits and concurrency', () => {
  for (const args of [
    ['boards', 'verify-candidates', '--provider', 'greenhouse', '--limit', '0'],
    ['boards', 'verify-candidates', '--provider', 'greenhouse', '--limit', '1001'],
    ['boards', 'verify-candidates', '--provider', 'greenhouse', '--concurrency', '0'],
    ['boards', 'verify-candidates', '--provider', 'greenhouse', '--concurrency', '9'],
    ['boards', 'verify-candidates', '--provider', 'greenhouse', '--all', '--limit', '10'],
  ]) {
    assert.throws(
      () => validateInvocation(parseInvocation(args)),
      (error: unknown) => error instanceof CliError && error.code === 'INVALID_ARGUMENTS',
    );
  }
});

await test('commands reject recognized options that they do not consume', () => {
  for (const args of [
    ['jobs', 'list', '--yes'],
    ['boards', 'discover', 'https://boards.greenhouse.io/acme', '--file', 'unused.json'],
    ['boards', 'verify', 'greenhouse', 'acme', '--status', 'verified'],
    ['sync', 'verified', '--limit', '10'],
    ['sync-runs', 'get', 'run-id', '--provider', 'greenhouse'],
    ['sources', 'list', '--dry-run'],
    ['companies', 'candidates', '--cursor', 'unused'],
  ]) {
    assert.throws(
      () => validateInvocation(parseInvocation(args)),
      (error: unknown) => error instanceof CliError && error.code === 'INVALID_ARGUMENTS',
      `expected ${args.join(' ')} to reject an unused option`,
    );
  }
});

await test('JSON output remains available across non-interactive commands', () => {
  for (const args of [
    ['boards', 'discover', 'https://boards.greenhouse.io/acme', '--json'],
    ['boards', 'list', '--json'],
    ['jobs', 'list', '--json'],
    ['jobs', 'search', 'frontend', '--json'],
    ['sync', 'verified', '--json'],
    ['sync-runs', 'list', '--json'],
  ]) {
    assert.doesNotThrow(() => validateInvocation(parseInvocation(args)));
  }
});

await test('every documented command has a valid option contract', () => {
  const commands = [
    ['init'],
    ['add', 'stripe'],
    ['sourcing', 'greenhouse', '--slug', 'stripe'],
    ['boards', 'discover', 'https://boards.greenhouse.io/acme'],
    ['boards', 'discover-many', 'https://boards.greenhouse.io/acme'],
    ['boards', 'import', '--file', 'candidates.json'],
    ['boards', 'list'],
    ['boards', 'get', 'greenhouse', 'stripe'],
    ['boards', 'verify', 'greenhouse', 'stripe'],
    ['boards', 'verify-candidates', '--provider', 'greenhouse'],
    ['boards', 'verifications', 'greenhouse', 'stripe'],
    ['companies', 'candidates'],
    ['companies', 'import-enrichment', '--file', 'enrichment.jsonl'],
    ['sources', 'export', '--file', 'sources.jsonl'],
    ['sources', 'list'],
    ['jobs', 'list'],
    ['jobs', 'search', 'frontend engineer'],
    ['sync', 'board', 'greenhouse', 'stripe'],
    ['sync', 'verified'],
    ['sync-runs', 'list'],
    ['sync-runs', 'get', 'run-id'],
  ];

  for (const args of commands) {
    assert.doesNotThrow(
      () => validateInvocation(parseInvocation(args)),
      `expected ${args.join(' ')} to be a valid command`,
    );
  }
});
