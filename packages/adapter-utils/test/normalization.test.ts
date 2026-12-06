import assert from 'node:assert/strict';
import test from 'node:test';

import {
  dateToIso,
  normalizeCompensationInterval,
  normalizeCompensation,
  normalizeEmploymentType,
  normalizeWorkplaceType,
} from '../src/index.ts';

await test('employment and workplace normalization preserves unknown values', () => {
  assert.equal(normalizeEmploymentType('Full-time'), 'FULL_TIME');
  assert.equal(normalizeEmploymentType('part_time'), 'PART_TIME');
  assert.equal(normalizeEmploymentType('contract_temp'), 'CONTRACT');
  assert.equal(normalizeEmploymentType('internship'), 'INTERNSHIP');
  assert.equal(normalizeEmploymentType('some-new-provider-value'), 'UNKNOWN');
  assert.equal(normalizeWorkplaceType('fully'), 'REMOTE');
  assert.equal(normalizeWorkplaceType('hybrid'), 'HYBRID');
  assert.equal(normalizeWorkplaceType('unknown'), 'UNSPECIFIED');
  assert.equal(
    normalizeWorkplaceType(undefined, {
      remote: true,
      hybrid: true,
      onsite: true,
    }),
    'UNSPECIFIED',
  );
  assert.equal(normalizeCompensationInterval('two_weeks'), 'UNKNOWN');
  assert.equal(normalizeCompensationInterval('per-week-salary'), 'WEEK');
});

await test('date normalization rejects unparseable provider dates', () => {
  assert.equal(dateToIso('2026-11-01T10:00:00Z'), '2026-11-01T10:00:00.000Z');
  assert.equal(dateToIso('Posted yesterday'), undefined);
  assert.equal(dateToIso(undefined), undefined);
});

await test('compensation normalization drops incomplete or inconsistent salary data', () => {
  assert.deepEqual(
    normalizeCompensation({
      minAmount: 50_000,
      maxAmount: 65_000,
      currency: 'EUR',
      interval: 'year',
    }),
    {
      currency: 'EUR',
      minAmount: 50_000,
      maxAmount: 65_000,
      interval: 'YEAR',
    },
  );
  assert.equal(
    normalizeCompensation({
      minAmount: 65_000,
      maxAmount: 50_000,
      currency: 'EUR',
      interval: 'year',
    }),
    undefined,
  );
  assert.equal(
    normalizeCompensation({
      minAmount: 50_000,
      currency: 'ZZZ',
      interval: 'year',
    }),
    undefined,
  );
});
