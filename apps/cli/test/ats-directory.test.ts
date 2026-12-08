import assert from 'node:assert/strict';
import test from 'node:test';

import { AtsDirectoryImportError, parseAtsDirectoryCsv } from '../src/ats-directory.ts';

const HEADER = 'ats_vendor,company_name,board_slug,last_crawled';

await test('ATS directory import maps vendor slugs to provider API discovery candidates', () => {
  const candidates = parseAtsDirectoryCsv(
    `${HEADER}\n` +
      'greenhouse,"Acme, Inc.",acme,2026-08-01\n' +
      'lever,Globex,globex,2026-07-31\n' +
      'ashby,Initech,initech,2026-07-17\n',
  );

  assert.equal(candidates.length, 3);
  assert.deepEqual(
    candidates.map(({ provider, boardId, providerBoardId, sourceUrl, discoveredAt }) => ({
      provider,
      boardId,
      providerBoardId,
      sourceUrl,
      discoveredAt,
    })),
    [
      {
        provider: 'greenhouse',
        boardId: 'acme',
        providerBoardId: 'acme',
        sourceUrl: 'https://boards-api.greenhouse.io/v1/boards/acme/jobs',
        discoveredAt: '2026-08-01T00:00:00.000Z',
      },
      {
        provider: 'lever',
        boardId: 'globex',
        providerBoardId: 'globex',
        sourceUrl: 'https://api.lever.co/v0/postings/globex?mode=json',
        discoveredAt: '2026-07-31T00:00:00.000Z',
      },
      {
        provider: 'ashby',
        boardId: 'initech',
        providerBoardId: 'initech',
        sourceUrl: 'https://api.ashbyhq.com/posting-api/job-board/initech',
        discoveredAt: '2026-07-17T00:00:00.000Z',
      },
    ],
  );
  assert.equal(candidates[0]?.companyName, 'Acme, Inc.');
  assert.deepEqual(candidates[0]?.provenance, {
    companyName: 'Acme, Inc.',
    dataset: 'lastroundai-ats-company-directory-2026-08',
    datasetSource:
      'https://github.com/fyrosofttech/lastroundai-hiring-data/tree/' +
      '2816bfadd65b7bbec23701dd036bcc7496c729db/ats-directory',
    datasetDoi: 'https://doi.org/10.6084/m9.figshare.33154145',
    attribution: 'LastRound AI',
    attributionUrl: 'https://lastroundai.com/blog/salary-transparency-study-2026',
    license: 'CC-BY-4.0',
    lastCrawled: '2026-08-01',
  });
  assert.equal(candidates[0]?.source, 'import');
});

await test('ATS directory CSV parser supports escaped quotes and quoted newlines', () => {
  const [candidate] = parseAtsDirectoryCsv(
    `${HEADER}\r\nashby,"Research ""AI""\nLabs",research-labs,2026-07-17\r\n`,
  );

  assert.equal(candidate?.companyName, 'Research "AI"\nLabs');
});

await test('ATS directory import rejects duplicate provider and slug pairs', () => {
  assert.throws(
    () =>
      parseAtsDirectoryCsv(
        `${HEADER}\ngreenhouse,Acme,acme,2026-08-01\ngreenhouse,Acme Again,acme,2026-08-01\n`,
      ),
    (error: unknown) =>
      error instanceof AtsDirectoryImportError &&
      /duplicate vendor\/slug pair/u.test(error.message),
  );
});

await test('ATS directory import rejects unsupported providers and invalid dates', () => {
  assert.throws(
    () => parseAtsDirectoryCsv(`${HEADER}\nworkday,Acme,acme,2026-08-01\n`),
    (error: unknown) =>
      error instanceof AtsDirectoryImportError && /unsupported ATS vendor/u.test(error.message),
  );
  assert.throws(
    () => parseAtsDirectoryCsv(`${HEADER}\nlever,Acme,acme,2026-02-30\n`),
    (error: unknown) =>
      error instanceof AtsDirectoryImportError && /valid YYYY-MM-DD/u.test(error.message),
  );
});

await test('ATS directory import rejects malformed CSV and unexpected columns', () => {
  assert.throws(
    () => parseAtsDirectoryCsv(`${HEADER}\nlever,"Acme,acme,2026-08-01\n`),
    (error: unknown) =>
      error instanceof AtsDirectoryImportError && /unterminated quoted field/u.test(error.message),
  );
  assert.throws(
    () => parseAtsDirectoryCsv('vendor,company,slug,date\n'),
    (error: unknown) =>
      error instanceof AtsDirectoryImportError &&
      /Unexpected ATS directory columns/u.test(error.message),
  );
});
