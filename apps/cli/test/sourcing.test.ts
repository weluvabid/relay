import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import type { DiscoveryCandidate } from '@relay/discovery';

import {
  buildSourceCdnUrl,
  parseSourcingCsvStream,
  sourceSourcingCatalog,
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
    assert.equal('sourceUpdatedAt' in (result.candidate?.provenance ?? {}), false);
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

await test('Sourcing Engine resolves file-specific GitHub revision metadata and uses immutable CDN URLs', async () => {
  const originalFetch = globalThis.fetch;
  const previousGitHubToken = process.env.GITHUB_TOKEN;
  const previousGhToken = process.env.GH_TOKEN;
  const requests: { readonly url: string; readonly method: string }[] = [];
  const commitSha = 'a'.repeat(40);

  process.env.GITHUB_TOKEN = 'must-not-be-used';
  process.env.GH_TOKEN = 'must-not-be-used-either';

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';

    requests.push({ url, method });

    if (url.startsWith('https://api.github.com/')) {
      const parsedUrl = new URL(url);

      assert.equal(parsedUrl.searchParams.get('path'), 'ats-companies/recruitee.csv');
      assert.equal(parsedUrl.searchParams.get('sha'), 'main');
      assert.equal(parsedUrl.searchParams.get('per_page'), '1');

      return Response.json([
        {
          sha: commitSha,
          commit: { committer: { date: '2026-12-07T09:30:00Z' } },
        },
      ]);
    }

    assert.equal(method, 'HEAD');
    assert.equal(
      url,
      `https://cdn.jsdelivr.net/gh/kalil0321/ats-scrapers@${commitSha}/ats-companies/recruitee.csv`,
    );

    return new Response(null, {
      status: 200,
      headers: { etag: '"seed-catalog-v1"', 'content-length': '1024' },
    });
  };

  try {
    const result = await sourceSourcingSlug({
      provider: 'recruitee',
      slug: 'example',
      approveDownload: false,
      dryRun: true,
      forceRefresh: true,
    });

    assert.equal(result.summary.downloadRequired, true);
    assert.match(String(result.summary.upstreamSourceFingerprint), /^[a-f0-9]{64}$/u);
    assert.equal(result.summary.upstreamSourceCommitSha, commitSha);
    assert.equal(result.summary.upstreamSourceUpdatedAt, '2026-12-07T09:30:00.000Z');
    assert.deepEqual(
      requests.map(({ url, method }) => ({
        url: url.startsWith('https://api.github.com/') ? 'github-commit-history' : url,
        method,
      })),
      [
        { url: 'github-commit-history', method: 'GET' },
        {
          url: `https://cdn.jsdelivr.net/gh/kalil0321/ats-scrapers@${commitSha}/ats-companies/recruitee.csv`,
          method: 'HEAD',
        },
      ],
    );
    assert.ok(requests.every((request) => !request.url.includes('purge.jsdelivr.net')));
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

await test('Sourcing Engine uses stable file commit fingerprints when CDN ETag is absent', async () => {
  const originalFetch = globalThis.fetch;
  const fingerprints: string[] = [];
  const commitShas = ['b'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];
  let invocation = 0;

  globalThis.fetch = async (input, init) => {
    const url = String(input);

    if (url.startsWith('https://api.github.com/')) {
      return Response.json([
        {
          sha: commitShas[invocation] ?? 'c'.repeat(40),
          commit: { committer: { date: '2026-12-01T10:05:00Z' } },
        },
      ]);
    }

    assert.equal(init?.method, 'HEAD');

    return new Response(null, {
      status: 200,
      headers: { 'content-length': '1024' },
    });
  };

  try {
    for (let index = 0; index < 3; index += 1) {
      const result = await sourceSourcingSlug({
        provider: 'recruitee',
        slug: 'example',
        approveDownload: false,
        dryRun: true,
        forceRefresh: true,
      });

      assert.equal(result.summary.downloadRequired, true);
      assert.equal(result.summary.estimatedDownloadBytes, 1024);
      assert.equal(result.summary.upstreamSourceUpdatedAt, '2026-12-01T10:05:00.000Z');
      fingerprints.push(String(result.summary.upstreamSourceFingerprint));
      invocation += 1;
    }

    assert.equal(fingerprints[0], fingerprints[1]);
    assert.notEqual(fingerprints[1], fingerprints[2]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await test('Sourcing Engine caches metadata for 24 hours and force-refresh bypasses the cache', async () => {
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd();
  const previousInterval = process.env.RELAY_CATALOG_REVALIDATION_INTERVAL_HOURS;
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'relay-sourcing-cache-'));
  let commitSha = 'd'.repeat(40);
  let metadataRequests = 0;

  delete process.env.RELAY_CATALOG_REVALIDATION_INTERVAL_HOURS;
  process.chdir(temporaryDirectory);
  globalThis.fetch = async (input, init) => {
    const url = String(input);

    if (url.startsWith('https://api.github.com/')) {
      metadataRequests += 1;

      return Response.json([
        {
          sha: commitSha,
          commit: { committer: { date: '2026-12-07T09:30:00Z' } },
        },
      ]);
    }

    assert.equal(init?.method, 'HEAD');

    return new Response(null, {
      status: 200,
      headers: { etag: '"cached-catalog"', 'content-length': '1024' },
    });
  };

  try {
    const first = await sourceSourcingSlug({
      provider: 'recruitee',
      slug: 'example',
      approveDownload: false,
      dryRun: false,
    });

    assert.equal(first.summary.metadataRevalidated, true);
    assert.equal(metadataRequests, 1);

    const cached = await sourceSourcingSlug({
      provider: 'recruitee',
      slug: 'example',
      approveDownload: false,
      dryRun: true,
    });

    assert.equal(cached.summary.metadataRevalidated, false);
    assert.equal(cached.summary.checkedAt, first.summary.checkedAt);
    assert.equal(cached.summary.metadataRevalidationIntervalHours, 24);
    assert.equal(metadataRequests, 1);

    const manifestPath = join(temporaryDirectory, '.relay', 'catalog', 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      sources: Record<string, { checkedAt: string }>;
    };
    const sourceMetadata = manifest.sources.recruitee;

    assert.ok(sourceMetadata);
    sourceMetadata.checkedAt = new Date(Date.now() - 25 * 3_600_000).toISOString();
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);

    const expired = await sourceSourcingSlug({
      provider: 'recruitee',
      slug: 'example',
      approveDownload: false,
      dryRun: true,
    });

    assert.equal(expired.summary.metadataRevalidated, true);
    assert.equal(metadataRequests, 2);

    commitSha = 'e'.repeat(40);
    const forced = await sourceSourcingSlug({
      provider: 'recruitee',
      slug: 'example',
      approveDownload: false,
      dryRun: true,
      forceRefresh: true,
    });

    assert.equal(forced.summary.metadataRevalidated, true);
    assert.equal(forced.summary.upstreamSourceCommitSha, commitSha);
    assert.equal(metadataRequests, 3);
  } finally {
    globalThis.fetch = originalFetch;
    process.chdir(originalCwd);

    if (previousInterval === undefined) {
      delete process.env.RELAY_CATALOG_REVALIDATION_INTERVAL_HOURS;
    } else {
      process.env.RELAY_CATALOG_REVALIDATION_INTERVAL_HOURS = previousInterval;
    }

    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

await test('Sourcing Engine can parse a retained catalog when upstream metadata is unavailable', async () => {
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd();
  const previousInterval = process.env.RELAY_CATALOG_REVALIDATION_INTERVAL_HOURS;
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'relay-sourcing-stale-'));
  const csv = 'name,slug,url\n' + 'Stripe,stripe,https://job-boards.greenhouse.io/stripe\n';
  let candidateFilePath: string | undefined;

  delete process.env.RELAY_CATALOG_REVALIDATION_INTERVAL_HOURS;
  process.chdir(temporaryDirectory);
  globalThis.fetch = async (input, init) => {
    const url = String(input);

    if (url.startsWith('https://api.github.com/')) {
      return Response.json([
        {
          sha: 'f'.repeat(40),
          commit: { committer: { date: '2026-12-08T09:30:00Z' } },
        },
      ]);
    }

    if (init?.method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: { etag: '"catalog-v1"', 'content-length': String(Buffer.byteLength(csv)) },
      });
    }

    return new Response(csv, {
      status: 200,
      headers: { 'content-length': String(Buffer.byteLength(csv)) },
    });
  };

  try {
    const initial = await sourceSourcingCatalog({
      provider: 'greenhouse',
      approveDownload: true,
      dryRun: false,
      quiet: true,
    });

    candidateFilePath = initial.candidateFilePath;

    assert.equal(initial.summary.downloadedBytes, Buffer.byteLength(csv));

    if (candidateFilePath !== undefined) {
      await rm(candidateFilePath, { force: true });
      candidateFilePath = undefined;
    }

    const manifestPath = join(temporaryDirectory, '.relay', 'catalog', 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      sources: Record<string, { checkedAt: string }>;
    };
    const sourceMetadata = manifest.sources.greenhouse;

    if (sourceMetadata === undefined)
      throw new Error('Greenhouse source metadata was not persisted');

    sourceMetadata.checkedAt = new Date(Date.now() - 25 * 3_600_000).toISOString();
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);

    let offlineMetadataRequests = 0;

    globalThis.fetch = async (input) => {
      offlineMetadataRequests += 1;
      assert.ok(String(input).startsWith('https://api.github.com/'));
      throw new Error('upstream metadata unavailable');
    };

    const stale = await sourceSourcingCatalog({
      provider: 'greenhouse',
      approveDownload: true,
      dryRun: false,
      allowStale: true,
      quiet: true,
    });

    candidateFilePath = stale.candidateFilePath;

    assert.equal(stale.summary.staleSource, true);
    assert.equal(stale.summary.metadataRevalidated, false);
    assert.equal(stale.summary.downloadedBytes, 0);
    assert.equal((stale.summary.counts as { acceptedRows: number }).acceptedRows, 1);
    assert.equal(offlineMetadataRequests, 1);

    if (candidateFilePath !== undefined) {
      await rm(candidateFilePath, { force: true });
      candidateFilePath = undefined;
    }

    const reused = await sourceSourcingCatalog({
      provider: 'greenhouse',
      approveDownload: true,
      dryRun: false,
      allowStale: true,
      reuseStaleMetadata: true,
      quiet: true,
    });

    candidateFilePath = reused.candidateFilePath;

    assert.equal(reused.summary.staleSource, true);
    assert.equal(reused.summary.downloadedBytes, 0);
    assert.equal(offlineMetadataRequests, 1);
  } finally {
    globalThis.fetch = originalFetch;
    process.chdir(originalCwd);

    if (previousInterval === undefined) {
      delete process.env.RELAY_CATALOG_REVALIDATION_INTERVAL_HOURS;
    } else {
      process.env.RELAY_CATALOG_REVALIDATION_INTERVAL_HOURS = previousInterval;
    }

    if (candidateFilePath !== undefined) {
      await rm(candidateFilePath, { force: true });
    }

    await rm(temporaryDirectory, { recursive: true, force: true });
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
