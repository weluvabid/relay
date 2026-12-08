import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import type { DiscoveryCandidate } from '@relay/discovery';

import {
  buildSourceCdnUrl,
  parseSourcingCsvStream,
  purgeSourceCdnUrl,
  sourceSourcingSlug,
  SOURCING_PROVIDERS,
} from '../src/sourcing.ts';
import type { ProviderSource, SourcingProvider } from '../src/sourcing.ts';

const PROVENANCE = {
  sourceFingerprint: 'a'.repeat(64),
  sourceRef: 'main',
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
    assert.equal(result.candidate?.provenance?.sourceFingerprint, PROVENANCE.sourceFingerprint);
    assert.equal('sourceLastModified' in (result.candidate?.provenance ?? {}), false);
    assert.equal(result.candidate?.provenance?.sourceDownloadedAt, PROVENANCE.downloadedAt);
  }
});

await test('Sourcing Engine streams every unique accepted candidate in full-catalog mode', async () => {
  const source = sourceFor('greenhouse');
  const csv =
    'name,slug,url\n' +
    'Stripe,stripe,https://job-boards.greenhouse.io/stripe\n' +
    'Linear,linear,https://job-boards.greenhouse.io/linear\n' +
    'Stripe Duplicate,stripe,https://job-boards.greenhouse.io/stripe\n' +
    'Invalid,invalid,https://example.com/careers/invalid\n';
  const candidates: DiscoveryCandidate[] = [];
  const result = await parseSourcingCsvStream(
    Readable.from([csv]),
    source,
    undefined,
    PROVENANCE,
    undefined,
    async (candidate) => {
      candidates.push(candidate);
    },
  );

  assert.deepEqual(
    candidates.map((candidate) => candidate.boardId),
    ['stripe', 'linear'],
  );
  assert.deepEqual(result.counts, {
    parsedRows: 4,
    acceptedRows: 3,
    rejectedRows: 1,
    duplicateRows: 1,
  });
  assert.equal(result.candidate, undefined);
  assert.equal(result.rejectionDiagnostics.byReason.unsupported_url, 1);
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
  assert.deepEqual(result.rejectionDiagnostics, {
    total: 1,
    byReason: { unsupported_url: 1 },
    examplesByReason: {
      unsupported_url: [
        {
          recordNumber: 1,
          reason: 'unsupported_url',
          message: 'URL is not recognized as a supported greenhouse career board',
          fields: ['url'],
          values: {
            name: 'Stripe',
            slug: 'stripe',
            url: 'https://example.com/careers/stripe',
          },
        },
      ],
    },
    omittedExamples: 0,
  });
});

await test('Sourcing Engine reports missing fields and provider mismatches', async () => {
  const missing = await parseSourcingCsvStream(
    Readable.from(['name,slug,url\nStripe,,https://job-boards.greenhouse.io/stripe\n']),
    sourceFor('greenhouse'),
    'stripe',
    PROVENANCE,
  );

  assert.equal(missing.rejectionDiagnostics.byReason.missing_required_fields, 1);
  assert.deepEqual(missing.rejectionDiagnostics.examplesByReason.missing_required_fields?.[0], {
    recordNumber: 1,
    reason: 'missing_required_fields',
    message: 'Required field(s) missing or empty: slug',
    fields: ['slug'],
    values: { name: 'Stripe', url: 'https://job-boards.greenhouse.io/stripe' },
  });

  const mismatch = await parseSourcingCsvStream(
    Readable.from(['name,slug,url\nStripe,stripe,https://jobs.lever.co/stripe\n']),
    sourceFor('greenhouse'),
    'stripe',
    PROVENANCE,
  );

  assert.equal(mismatch.rejectionDiagnostics.byReason.provider_mismatch, 1);
  assert.equal(
    mismatch.rejectionDiagnostics.examplesByReason.provider_mismatch?.[0]?.message,
    'URL resolves to lever, not greenhouse',
  );

  const boardIdMismatch = await parseSourcingCsvStream(
    Readable.from([
      'name,slug,url\nStripe,stripe,https://job-boards.greenhouse.io/another-board\n',
    ]),
    sourceFor('greenhouse'),
    'stripe',
    PROVENANCE,
  );

  assert.equal(boardIdMismatch.rejectionDiagnostics.byReason.board_id_mismatch, 1);
  assert.equal(
    boardIdMismatch.rejectionDiagnostics.examplesByReason.board_id_mismatch?.[0]?.message,
    'URL resolves to board ID "another-board", but CSV slug resolves to "stripe"',
  );
});

await test('Sourcing Engine bounds diagnostic examples while retaining exact reason counts', async () => {
  const rows = Array.from(
    { length: 12 },
    (_, index) => `Company ${index},slug-${index},https://example.com/careers/${index}`,
  ).join('\n');
  const result = await parseSourcingCsvStream(
    Readable.from([`name,slug,url\n${rows}\n`]),
    sourceFor('greenhouse'),
    'missing',
    PROVENANCE,
  );

  assert.equal(result.rejectionDiagnostics.total, 12);
  assert.equal(result.rejectionDiagnostics.byReason.unsupported_url, 12);
  assert.equal(result.rejectionDiagnostics.examplesByReason.unsupported_url?.length, 5);
  assert.equal(result.rejectionDiagnostics.omittedExamples, 7);
});

await test('Sourcing Engine rejects source/provider mismatches', async () => {
  const source = sourceFor('smartrecruiters');
  const csv = 'name,slug,url\nStripe,stripe,https://job-boards.greenhouse.io/stripe\n';
  const result = await parseSourcingCsvStream(Readable.from([csv]), source, 'stripe', PROVENANCE);

  assert.equal(result.candidate, undefined);
  assert.equal(result.counts.rejectedRows, 1);
  assert.equal(result.rejectionDiagnostics.byReason.provider_mismatch, 1);
});

await test('Sourcing Engine derives Lever board IDs from URL-valued slug fields', async () => {
  const source = sourceFor('lever');
  const csv =
    'name,slug,url\n' +
    'Aave Labs,https://jobs.eu.lever.co/aavelabs,https://jobs.eu.lever.co/aavelabs\n';
  const result = await parseSourcingCsvStream(Readable.from([csv]), source, 'aavelabs', PROVENANCE);

  assert.equal(result.candidate?.provider, 'lever');
  assert.equal(result.candidate?.boardId, 'aavelabs');
  assert.deepEqual(result.counts, {
    parsedRows: 1,
    acceptedRows: 1,
    rejectedRows: 0,
    duplicateRows: 0,
  });
  assert.equal(result.normalizationDiagnostics.total, 1);
  assert.equal(result.normalizationDiagnostics.byReason.slug_url, 1);
  assert.equal(
    result.normalizationDiagnostics.examplesByReason.slug_url?.[0]?.message,
    'Derived the lever board ID "aavelabs" from the URL in the CSV slug field',
  );
});

await test('Sourcing Engine accepts case-only Ashby board ID differences and preserves URL casing', async () => {
  const source = sourceFor('ashby');
  const csv = 'name,slug,url\nHaast,haast,https://jobs.ashbyhq.com/Haast\n';
  const result = await parseSourcingCsvStream(Readable.from([csv]), source, 'haast', PROVENANCE);

  assert.equal(result.candidate?.provider, 'ashby');
  assert.equal(result.candidate?.boardId, 'Haast');
  assert.equal(result.counts.acceptedRows, 1);
  assert.equal(result.counts.rejectedRows, 0);
  assert.equal(result.normalizationDiagnostics.byReason.case_insensitive_board_id, 1);
  assert.match(
    result.normalizationDiagnostics.examplesByReason.case_insensitive_board_id?.[0]?.message ?? '',
    /preserved URL casing/u,
  );
});

await test('Sourcing Engine distinguishes invalid Ashby board IDs from unsupported URLs', async () => {
  const source = sourceFor('ashby');
  const csv =
    'name,slug,url\n' +
    '1st Formations,1st%20formations,https://jobs.ashbyhq.com/1st%20formations\n';
  const result = await parseSourcingCsvStream(
    Readable.from([csv]),
    source,
    '1st%20formations',
    PROVENANCE,
  );

  assert.equal(result.candidate, undefined);
  assert.equal(result.counts.rejectedRows, 1);
  assert.equal(result.rejectionDiagnostics.byReason.invalid_board_id, 1);
  assert.equal(result.rejectionDiagnostics.byReason.unsupported_url, undefined);
  assert.match(
    result.rejectionDiagnostics.examplesByReason.invalid_board_id?.[0]?.message ?? '',
    /Ashby board ID "1st formations" contains unsupported characters/u,
  );
});

await test('Sourcing Engine builds branch-based jsDelivr URLs', () => {
  assert.equal(
    buildSourceCdnUrl('main', 'ats-companies/greenhouse.csv'),
    'https://cdn.jsdelivr.net/gh/kalil0321/ats-scrapers@main/ats-companies/greenhouse.csv',
  );
  assert.throws(
    () => buildSourceCdnUrl('../main', 'ats-companies/greenhouse.csv'),
    /Invalid source ref/u,
  );
  assert.throws(
    () => buildSourceCdnUrl('main', 'ats-companies/../README.md'),
    /Invalid source path/u,
  );
});

await test('Sourcing Engine treats jsDelivr branch purge as best-effort', async () => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];

  globalThis.fetch = async (input) => {
    requests.push(String(input));

    return new Response('branch aliases may not be purgeable', { status: 400 });
  };

  try {
    await purgeSourceCdnUrl(
      'https://cdn.jsdelivr.net/gh/kalil0321/ats-scrapers@main/ats-companies/greenhouse.csv',
      new AbortController().signal,
    );
    assert.deepEqual(requests, [
      'https://purge.jsdelivr.net/gh/kalil0321/ats-scrapers@main/ats-companies/greenhouse.csv',
    ]);

    globalThis.fetch = async () => {
      throw new Error('purge endpoint unavailable');
    };
    await assert.doesNotReject(() =>
      purgeSourceCdnUrl(
        'https://cdn.jsdelivr.net/gh/kalil0321/ats-scrapers@main/ats-companies/greenhouse.csv',
        new AbortController().signal,
      ),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await test('Sourcing Engine uses jsDelivr branch metadata without GitHub API or dry-run side effects', async () => {
  const originalFetch = globalThis.fetch;
  const previousGitHubToken = process.env.GITHUB_TOKEN;
  const previousGhToken = process.env.GH_TOKEN;
  const requests: { readonly url: string; readonly method: string }[] = [];

  process.env.GITHUB_TOKEN = 'must-not-be-used';
  process.env.GH_TOKEN = 'must-not-be-used-either';

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';

    requests.push({ url, method });

    return new Response(null, {
      status: 200,
      headers: {
        etag: '"seed-catalog-v1"',
        'content-length': '1024',
      },
    });
  };

  try {
    const result = await sourceSourcingSlug({
      provider: 'recruitee',
      slug: 'example',
      approveDownload: false,
      dryRun: true,
    });

    assert.equal(result.summary.downloadRequired, true);
    assert.match(String(result.summary.upstreamSourceFingerprint), /^[a-f0-9]{64}$/u);
    assert.deepEqual(requests, [
      {
        url: 'https://cdn.jsdelivr.net/gh/kalil0321/ats-scrapers@main/ats-companies/recruitee.csv',
        method: 'HEAD',
      },
    ]);
    assert.ok(requests.every((request) => !request.url.startsWith('https://api.github.com/')));
  } finally {
    globalThis.fetch = originalFetch;

    if (previousGitHubToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = previousGitHubToken;
    }

    if (previousGhToken === undefined) {
      delete process.env.GH_TOKEN;
    } else {
      process.env.GH_TOKEN = previousGhToken;
    }
  }
});

await test('Sourcing Engine ignores Last-Modified and forces SHA-256 fallback downloads without ETag', async () => {
  const originalFetch = globalThis.fetch;
  const fingerprints: string[] = [];

  globalThis.fetch = async (_input, init) => {
    assert.equal(init?.method, 'HEAD');

    return new Response(null, {
      status: 200,
      headers: {
        'last-modified': 'Tue, 01 Dec 2026 10:05:00 GMT',
        'content-length': '1024',
      },
    });
  };

  try {
    for (let index = 0; index < 2; index += 1) {
      if (index > 0) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }

      const result = await sourceSourcingSlug({
        provider: 'recruitee',
        slug: 'example',
        approveDownload: false,
        dryRun: true,
      });

      assert.equal(result.summary.downloadRequired, true);
      assert.equal(result.summary.estimatedDownloadBytes, 1024);
      fingerprints.push(String(result.summary.upstreamSourceFingerprint));
      assert.equal('upstreamLastModified' in result.summary, false);
    }

    assert.notEqual(fingerprints[0], fingerprints[1]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await test('Sourcing Engine imports Recruitee and Teamtailor custom career domains from provider catalogs', async () => {
  const fixtures = [
    {
      provider: 'recruitee' as const,
      slug: 'budget-thuis',
      url: 'https://werkenbijbudgetthuis.example/',
    },
    {
      provider: 'teamtailor' as const,
      slug: 'axpo',
      url: 'https://careers.axpo.example/',
    },
  ];

  for (const fixture of fixtures) {
    const result = await parseSourcingCsvStream(
      Readable.from([`name,slug,url\n${fixture.provider},${fixture.slug},${fixture.url}\n`]),
      sourceFor(fixture.provider),
      fixture.slug,
      PROVENANCE,
    );

    assert.equal(result.candidate?.provider, fixture.provider);
    assert.equal(result.candidate?.boardId, fixture.slug);
    assert.equal(result.candidate?.sourceUrl, fixture.url);
    assert.equal(result.candidate?.careerSiteUrl, fixture.url);
    assert.equal(result.candidate?.provenance?.catalogCustomDomain, true);
    assert.equal(result.counts.acceptedRows, 1);
    assert.equal(result.counts.rejectedRows, 0);
    assert.equal(result.normalizationDiagnostics.byReason.custom_domain, 1);
  }
});

await test('Sourcing Engine rejects non-root custom-domain URLs', async () => {
  const result = await parseSourcingCsvStream(
    Readable.from(['name,slug,url\nAcme,acme,https://careers.acme.example/jobs\n']),
    sourceFor('teamtailor'),
    'acme',
    PROVENANCE,
  );

  assert.equal(result.candidate, undefined);
  assert.equal(result.counts.rejectedRows, 1);
  assert.equal(result.rejectionDiagnostics.byReason.unsupported_url, 1);
});
