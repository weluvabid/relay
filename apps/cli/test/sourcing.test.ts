import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';

import { parseSourcingCsvStream, SOURCING_PROVIDERS } from '../src/sourcing.ts';
import type { ProviderSource, SourcingProvider } from '../src/sourcing.ts';

const PROVENANCE = {
  blobSha: 'a'.repeat(40),
  commitSha: 'b'.repeat(40),
  commitAuthorDate: '2026-12-01T10:00:00Z',
  commitDate: '2026-12-01T10:05:00Z',
  checkedAt: '2026-12-08T10:00:00Z',
  downloadedAt: '2026-12-08T10:01:00Z',
};

const FIXTURES: readonly {
  readonly provider: SourcingProvider;
  readonly slug: string;
  readonly url: string;
}[] = [
  { provider: 'ashby', slug: '0g', url: 'https://jobs.ashbyhq.com/0g' },
  {
    provider: 'greenhouse',
    slug: 'stripe',
    url: 'https://job-boards.greenhouse.io/stripe',
  },
  { provider: 'lever', slug: '100ms', url: 'https://jobs.lever.co/100ms' },
  {
    provider: 'smartrecruiters',
    slug: 'Stripe',
    url: 'https://careers.smartrecruiters.com/Stripe',
  },
  { provider: 'workable', slug: '0x', url: 'https://apply.workable.com/0x' },
  { provider: 'recruitee', slug: '11bitstudios', url: 'https://11bitstudios.recruitee.com' },
  { provider: 'teamtailor', slug: '123pousse', url: 'https://123pousse.teamtailor.com' },
  { provider: 'pinpoint', slug: '10kai', url: 'https://10kai.pinpointhq.com' },
];

function sourceFor(provider: SourcingProvider): ProviderSource {
  return {
    provider,
    sourcePath: `ats-companies/${provider}.csv`,
    sourceRef: 'main',
  };
}

await test('Sourcing Engine supports all enabled provider catalogs and excludes Workday', () => {
  assert.deepEqual(SOURCING_PROVIDERS, [
    'ashby',
    'greenhouse',
    'lever',
    'smartrecruiters',
    'workable',
    'recruitee',
    'teamtailor',
    'pinpoint',
  ]);
});

await test('Sourcing Engine maps canonical CSV rows through existing URL discovery', async () => {
  for (const fixture of FIXTURES) {
    const csv =
      'name,slug,url\n' +
      `Acme,other,${fixture.url.replace(fixture.slug, 'other')}\n` +
      `${fixture.provider},${fixture.slug},${fixture.url}\n`;
    const result = await parseSourcingCsvStream(
      Readable.from([csv]),
      sourceFor(fixture.provider),
      fixture.slug,
      PROVENANCE,
    );

    assert.equal(result.candidate?.provider, fixture.provider);
    assert.equal(result.candidate?.boardId, fixture.slug);
    assert.equal(result.candidate?.companyName, fixture.provider);
    assert.equal(result.candidate?.source, 'import');
    assert.deepEqual(result.counts, {
      parsedRows: 2,
      acceptedRows: 2,
      rejectedRows: 0,
      duplicateRows: 0,
    });
    assert.equal(result.candidate?.provenance?.sourceBlobSha, PROVENANCE.blobSha);
    assert.equal(result.candidate?.provenance?.sourceCommitDate, PROVENANCE.commitDate);
    assert.equal(result.candidate?.provenance?.sourceDownloadedAt, PROVENANCE.downloadedAt);
  }
});

await test('Sourcing Engine handles quoted fields and embedded newlines', async () => {
  const source = sourceFor('greenhouse');
  const csv =
    'name,slug,url\n' +
    '"Stripe, ""Inc.""\nEngineering",stripe,https://job-boards.greenhouse.io/stripe\n';
  const result = await parseSourcingCsvStream(Readable.from([csv]), source, 'stripe', PROVENANCE);

  assert.equal(result.candidate?.companyName, 'Stripe, "Inc."\nEngineering');
});

await test('Sourcing Engine rejects duplicate requested slugs', async () => {
  const source = sourceFor('greenhouse');
  const csv =
    'name,slug,url\n' +
    'Stripe,stripe,https://job-boards.greenhouse.io/stripe\n' +
    'Stripe Ltd,stripe,https://job-boards.greenhouse.io/stripe\n';

  await assert.rejects(
    parseSourcingCsvStream(Readable.from([csv]), source, 'stripe', PROVENANCE),
    /greenhouse source contains duplicate slug "stripe"/u,
  );
});

await test('Sourcing Engine rejects unexpected headers and malformed CSV', async () => {
  const source = sourceFor('greenhouse');

  await assert.rejects(
    parseSourcingCsvStream(
      Readable.from(['company,slug,url\nStripe,stripe,https://job-boards.greenhouse.io/stripe\n']),
      source,
      'stripe',
      PROVENANCE,
    ),
    /Unexpected greenhouse CSV headers/u,
  );

  await assert.rejects(
    parseSourcingCsvStream(
      Readable.from(['name,slug,url\n"Stripe,stripe,https://job-boards.greenhouse.io/stripe\n']),
      source,
      'stripe',
      PROVENANCE,
    ),
    /Unable to parse ats-companies\/greenhouse\.csv/u,
  );
});

await test('Sourcing Engine rejects a URL from another provider', async () => {
  const source = sourceFor('greenhouse');
  const csv = 'name,slug,url\nStripe,stripe,https://example.com/careers/stripe\n';
  const result = await parseSourcingCsvStream(Readable.from([csv]), source, 'stripe', PROVENANCE);

  assert.equal(result.candidate, undefined);
  assert.deepEqual(result.counts, {
    parsedRows: 1,
    acceptedRows: 0,
    rejectedRows: 1,
    duplicateRows: 0,
  });
});

await test('Sourcing Engine rejects source/provider mismatches', async () => {
  const source = sourceFor('smartrecruiters');
  const csv = 'name,slug,url\nStripe,stripe,https://job-boards.greenhouse.io/stripe\n';
  const result = await parseSourcingCsvStream(Readable.from([csv]), source, 'stripe', PROVENANCE);

  assert.equal(result.candidate, undefined);
  assert.equal(result.counts.rejectedRows, 1);
});
