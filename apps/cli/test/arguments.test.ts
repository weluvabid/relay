import assert from 'node:assert/strict';
import test from 'node:test';

import { parseIntegerOption, parseInvocation } from '../src/arguments.ts';

await test('CLI parser separates command, subcommand, positionals and global output mode', () => {
  const invocation = parseInvocation([
    'boards',
    'list',
    '--provider',
    'greenhouse',
    '--limit=25',
    '--json',
  ]);

  assert.equal(invocation.command, 'boards');
  assert.equal(invocation.subcommand, 'list');
  assert.deepEqual(invocation.positionals, []);
  assert.equal(invocation.provider, 'greenhouse');
  assert.equal(invocation.limit, '25');
  assert.equal(invocation.json, true);
});

await test('CLI parser preserves positional URLs following command options', () => {
  const invocation = parseInvocation([
    'boards',
    'discover-many',
    'https://jobs.ashbyhq.com/acme',
    'https://boards.greenhouse.io/acme',
  ]);

  assert.deepEqual(invocation.positionals, [
    'https://jobs.ashbyhq.com/acme',
    'https://boards.greenhouse.io/acme',
  ]);
});

await test('integer options reject malformed and unsafe values', () => {
  assert.equal(parseIntegerOption('50', 'limit', 10, 500), 50);
  assert.throws(() => parseIntegerOption('-1', 'limit', 10, 500), /non-negative integer/);
  assert.throws(() => parseIntegerOption('1.5', 'limit', 10, 500), /non-negative integer/);
  assert.throws(() => parseIntegerOption('501', 'limit', 10, 500), /between 0 and 500/);
});

await test('CLI parser preserves repeatable job-search filters and cursor options', () => {
  const invocation = parseInvocation([
    'jobs',
    'search',
    'senior',
    'software',
    'engineer',
    '--employment-type',
    'FULL_TIME',
    '--employment-type=CONTRACT',
    '--country-code',
    'us',
    '--country-code=GB',
    '--workplace-type',
    'REMOTE',
    '--cursor',
    'opaque-token',
    '--limit',
    '25',
  ]);

  assert.deepEqual(invocation.positionals, ['senior', 'software', 'engineer']);
  assert.deepEqual(invocation.employmentTypes, ['FULL_TIME', 'CONTRACT']);
  assert.deepEqual(invocation.countryCodes, ['us', 'GB']);
  assert.deepEqual(invocation.workplaceTypes, ['REMOTE']);
  assert.equal(invocation.cursor, 'opaque-token');
  assert.equal(invocation.limit, '25');
});
