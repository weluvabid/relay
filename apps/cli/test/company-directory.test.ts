import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { DiscoveryCandidate } from '@relay/discovery';

import {
  buildCompanyDirectory,
  normalizeCompanyAlias,
  rankMultiBoardCompanies,
  resolveCompanyAliases,
} from '../src/company-directory.ts';

function candidate(
  provider: DiscoveryCandidate['provider'],
  boardId: string,
  companyName?: string,
): DiscoveryCandidate {
  return {
    provider,
    boardId,
    providerBoardId: boardId,
    sourceUrl: `https://jobs.example.test/${provider}/${boardId}`,
    careerSiteUrl: `https://careers.example.test/${boardId}`,
    ...(companyName === undefined ? {} : { companyName }),
    source: 'import',
    discoveredAt: '2026-12-09T00:00:00.000Z',
  };
}

await test('company alias normalization is deterministic and punctuation-insensitive', () => {
  assert.equal(normalizeCompanyAlias('  STRIPE, Inc.  '), 'stripe inc');
  assert.equal(normalizeCompanyAlias('Ａｉｒｔａｂｌｅ'), 'airtable');
});

await test('directory groups exact normalized company names without merging board identities', () => {
  const directory = buildCompanyDirectory([
    candidate('greenhouse', 'stripe', 'Stripe'),
    candidate('ashby', 'stripe', 'STRIPE'),
    candidate('lever', 'stripe-eu', 'Stripe'),
    candidate('ashby', 'linear', 'Linear'),
  ]);

  const stripe = directory.find((entry) => entry.key === 'stripe');

  assert.equal(stripe?.candidates.length, 3);
  assert.deepEqual(
    stripe?.candidates.map((entry) => `${entry.provider}:${entry.boardId}`),
    ['ashby:stripe', 'greenhouse:stripe', 'lever:stripe-eu'],
  );
});

await test('alias resolution deduplicates selections and reports unknown aliases', () => {
  const directory = buildCompanyDirectory([
    candidate('greenhouse', 'stripe', 'Stripe'),
    candidate('ashby', 'linear', 'Linear'),
  ]);

  const result = resolveCompanyAliases(
    ['STRIPE', 'Stripe.', 'greenhouse:stripe', 'unknown'],
    directory,
  );

  assert.equal(result.matches.length, 1);
  assert.deepEqual(result.unmatched, ['unknown']);
});

await test('ambiguous board aliases are reported instead of guessed', () => {
  const directory = buildCompanyDirectory([
    candidate('greenhouse', 'acme', 'Acme Corporation'),
    candidate('ashby', 'acme', 'Acme Labs'),
  ]);

  const result = resolveCompanyAliases(['acme'], directory);

  assert.equal(result.matches.length, 0);
  assert.equal(result.unmatched.length, 0);
  assert.equal(result.ambiguous.length, 1);
  assert.deepEqual(
    result.ambiguous[0]?.matches.map((entry) => entry.displayName),
    ['Acme Corporation', 'Acme Labs'],
  );
});

await test('unnamed catalog candidates remain provider-scoped', () => {
  const directory = buildCompanyDirectory([
    candidate('greenhouse', 'careers'),
    candidate('ashby', 'careers'),
  ]);

  assert.equal(directory.length, 2);

  const ambiguous = resolveCompanyAliases(['careers'], directory);
  const exact = resolveCompanyAliases(['greenhouse:careers'], directory);

  assert.equal(ambiguous.ambiguous.length, 1);
  assert.equal(exact.matches.length, 1);
  assert.equal(exact.matches[0]?.candidates[0]?.provider, 'greenhouse');
});

await test('multi-board companies rank cross-provider coverage before source count', () => {
  const directory = buildCompanyDirectory([
    candidate('greenhouse', 'stripe', 'Stripe'),
    candidate('ashby', 'stripe', 'Stripe'),
    candidate('lever', 'stripe', 'Stripe'),
    candidate('greenhouse', 'linear', 'Linear'),
    candidate('ashby', 'airtable', 'Airtable'),
    candidate('greenhouse', 'airtable', 'Airtable'),
  ]);

  assert.deepEqual(
    rankMultiBoardCompanies(directory, 2).map((entry) => entry.displayName),
    ['Stripe', 'Airtable'],
  );
});
