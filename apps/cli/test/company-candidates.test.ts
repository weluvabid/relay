import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardRecord } from '@relay/discovery';

import { findCrossProviderCompanyMatches } from '../src/company-candidates.ts';

function board(
  provider: BoardRecord['provider'],
  boardId: string,
  companyName: string,
): BoardRecord {
  return {
    provider,
    boardId,
    providerBoardId: boardId,
    companyName,
    careerSiteUrl: `https://careers.example/${boardId}`,
    source: 'import',
    sourceUrls: [`https://careers.example/${boardId}`],
    status: 'candidate',
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    verificationFailures: 0,
    consecutiveNotFound: 0,
  };
}

await test('cross-provider matching groups exact normalized names without merging sources', () => {
  const matches = findCrossProviderCompanyMatches([
    board('greenhouse', 'acme-gh', 'Acme, Inc.'),
    board('ashby', 'acme-ashby', 'ACME Inc'),
    board('lever', 'other', 'Other Company'),
  ]);

  assert.equal(matches.length, 1);
  assert.deepEqual(matches[0], {
    matchKey: 'acme inc',
    displayName: 'ACME Inc',
    matchBasis: 'normalized_company_name',
    reviewRequired: true,
    providerCount: 2,
    providers: ['ashby', 'greenhouse'],
    sourceCount: 2,
    sources: [
      {
        provider: 'ashby',
        boardId: 'acme-ashby',
        companyName: 'ACME Inc',
        status: 'candidate',
        careerSiteUrl: 'https://careers.example/acme-ashby',
      },
      {
        provider: 'greenhouse',
        boardId: 'acme-gh',
        companyName: 'Acme, Inc.',
        status: 'candidate',
        careerSiteUrl: 'https://careers.example/acme-gh',
      },
    ],
  });
});

await test('same-provider duplicates do not qualify as cross-provider matches', () => {
  const matches = findCrossProviderCompanyMatches([
    board('greenhouse', 'acme-one', 'Acme'),
    board('greenhouse', 'acme-two', 'ACME'),
  ]);

  assert.deepEqual(matches, []);
});

await test('company names with different legal suffixes remain separate suggestions', () => {
  const matches = findCrossProviderCompanyMatches([
    board('greenhouse', 'acme-one', 'Acme'),
    board('ashby', 'acme-two', 'Acme Holdings'),
  ]);

  assert.deepEqual(matches, []);
});

await test('missing and punctuation-only company names are ignored', () => {
  const missing = board('greenhouse', 'missing', '---');
  const empty = { ...board('ashby', 'empty', 'Acme'), companyName: '   ' };
  const matches = findCrossProviderCompanyMatches([missing, empty, board('lever', 'acme', 'Acme')]);

  assert.deepEqual(matches, []);
});

await test('multiple sources per provider are retained when another provider matches', () => {
  const matches = findCrossProviderCompanyMatches([
    board('greenhouse', 'acme-one', 'Acme'),
    board('greenhouse', 'acme-two', 'Acme'),
    board('ashby', 'acme-ashby', 'Acme'),
  ]);

  assert.equal(matches.length, 1);
  assert.equal(matches[0]?.providerCount, 2);
  assert.equal(matches[0]?.sourceCount, 3);
  assert.deepEqual(matches[0]?.providers, ['ashby', 'greenhouse']);
});
