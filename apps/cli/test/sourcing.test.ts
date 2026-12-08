import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';

import { parseGreenhouseCsvStream } from '../src/sourcing.ts';

const PROVENANCE = {
  blobSha: 'a'.repeat(40),
  commitSha: 'b'.repeat(40),
  commitAuthorDate: '2026-12-01T10:00:00Z',
  commitDate: '2026-12-01T10:05:00Z',
  checkedAt: '2026-12-08T10:00:00Z',
  downloadedAt: '2026-12-08T10:01:00Z',
};

await test('Greenhouse sourcing parses the canonical CSV and maps one slug through URL discovery', async () => {
  const csv =
    'name,slug,url\n' +
    'Acme,acme,https://job-boards.greenhouse.io/acme\n' +
    '"Stripe, Inc.",stripe,https://job-boards.greenhouse.io/stripe\n' +
    'Globex,globex,https://job-boards.greenhouse.io/globex\n';
  const result = await parseGreenhouseCsvStream(Readable.from([csv]), 'stripe', PROVENANCE);

  assert.equal(result.candidate?.provider, 'greenhouse');
  assert.equal(result.candidate?.boardId, 'stripe');
  assert.equal(result.candidate?.companyName, 'Stripe, Inc.');
  assert.equal(result.candidate?.source, 'import');
  assert.deepEqual(result.counts, {
    parsedRows: 3,
    acceptedRows: 3,
    rejectedRows: 0,
    duplicateRows: 0,
  });
  assert.equal(result.candidate?.provenance?.sourceBlobSha, PROVENANCE.blobSha);
  assert.equal(result.candidate?.provenance?.sourceCommitDate, PROVENANCE.commitDate);
  assert.equal(result.candidate?.provenance?.sourceDownloadedAt, PROVENANCE.downloadedAt);
});

await test('Greenhouse sourcing handles quoted commas, escaped quotes and embedded newlines', async () => {
  const csv =
    'name,slug,url\n' +
    '"Stripe, ""Inc.""\nEngineering",stripe,https://job-boards.greenhouse.io/stripe\n';
  const result = await parseGreenhouseCsvStream(Readable.from([csv]), 'stripe', PROVENANCE);

  assert.equal(result.candidate?.companyName, 'Stripe, "Inc."\nEngineering');
});

await test('Greenhouse sourcing rejects duplicate requested slugs', async () => {
  const csv =
    'name,slug,url\n' +
    'Stripe,stripe,https://job-boards.greenhouse.io/stripe\n' +
    'Stripe Ltd,stripe,https://job-boards.greenhouse.io/stripe\n';

  await assert.rejects(
    parseGreenhouseCsvStream(Readable.from([csv]), 'stripe', PROVENANCE),
    /duplicate slug "stripe"/u,
  );
});

await test('Greenhouse sourcing rejects unexpected headers and malformed CSV', async () => {
  await assert.rejects(
    parseGreenhouseCsvStream(
      Readable.from(['company,slug,url\nStripe,stripe,https://job-boards.greenhouse.io/stripe\n']),
      'stripe',
      PROVENANCE,
    ),
    /Unexpected Greenhouse CSV headers/u,
  );

  await assert.rejects(
    parseGreenhouseCsvStream(
      Readable.from(['name,slug,url\n"Stripe,stripe,https://job-boards.greenhouse.io/stripe\n']),
      'stripe',
      PROVENANCE,
    ),
    /Unable to parse/u,
  );
});

await test('Greenhouse sourcing rejects a target slug whose URL does not resolve to Greenhouse', async () => {
  const csv = 'name,slug,url\nStripe,stripe,https://example.com/careers/stripe\n';
  const result = await parseGreenhouseCsvStream(Readable.from([csv]), 'stripe', PROVENANCE);

  assert.equal(result.candidate, undefined);
  assert.deepEqual(result.counts, {
    parsedRows: 1,
    acceptedRows: 0,
    rejectedRows: 1,
    duplicateRows: 0,
  });
});
