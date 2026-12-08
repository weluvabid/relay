import * as z from 'zod';

import { DiscoveryCandidateSchema, ProviderBoardIdSchema } from '@relay/discovery';
import { NonBlankStringSchema } from '@relay/domain';
import type { DiscoveryCandidate } from '@relay/discovery';

const DATASET_ID = 'lastroundai-ats-company-directory-2026-08';
const DATASET_SOURCE =
  'https://github.com/fyrosofttech/lastroundai-hiring-data/tree/' +
  '2816bfadd65b7bbec23701dd036bcc7496c729db/ats-directory';
const DATASET_DOI = 'https://doi.org/10.6084/m9.figshare.33154145';
const ATTRIBUTION_URL = 'https://lastroundai.com/blog/salary-transparency-study-2026';
const EXPECTED_HEADERS = ['ats_vendor', 'company_name', 'board_slug', 'last_crawled'] as const;
const ImportableProviderSchema = z.enum(['ashby', 'greenhouse', 'lever']);

export class AtsDirectoryImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AtsDirectoryImportError';
  }
}

/**
 * Parse the published LastRound AI ATS directory into Relay discovery candidates.
 * The parser supports RFC 4180 quoting, escaped quotes, CRLF and quoted newlines.
 */
export function parseAtsDirectoryCsv(source: string): readonly DiscoveryCandidate[] {
  const records = parseCsvRecords(source.replace(/^\uFEFF/u, ''));

  if (records.length === 0) {
    throw new AtsDirectoryImportError('ATS directory CSV is empty');
  }

  const headers = records[0];

  if (
    headers === undefined ||
    headers.length !== EXPECTED_HEADERS.length ||
    headers.some((header, index) => header !== EXPECTED_HEADERS[index])
  ) {
    throw new AtsDirectoryImportError(
      `Unexpected ATS directory columns; expected ${EXPECTED_HEADERS.join(', ')}`,
    );
  }

  if (records.length === 1) {
    throw new AtsDirectoryImportError('ATS directory CSV contains no company rows');
  }

  const candidates: DiscoveryCandidate[] = [];
  const seen = new Set<string>();

  for (let index = 1; index < records.length; index += 1) {
    const line = index + 1;
    const row = records[index];

    if (row === undefined || row.length !== EXPECTED_HEADERS.length) {
      throw new AtsDirectoryImportError(
        `Invalid ATS directory row ${line}: expected ${EXPECTED_HEADERS.length} columns`,
      );
    }

    const [rawProvider, rawCompanyName, rawSlug, rawLastCrawled] = row;

    const provider = ImportableProviderSchema.safeParse(rawProvider);

    if (!provider.success) {
      throw new AtsDirectoryImportError(
        `Invalid ATS directory row ${line}: unsupported ATS vendor "${rawProvider}"`,
      );
    }

    const companyName = NonBlankStringSchema.safeParse(rawCompanyName);

    if (!companyName.success) {
      throw new AtsDirectoryImportError(
        `Invalid ATS directory row ${line}: company_name must not be blank`,
      );
    }

    const boardSlug = ProviderBoardIdSchema.safeParse(rawSlug);

    if (!boardSlug.success) {
      throw new AtsDirectoryImportError(
        `Invalid ATS directory row ${line}: invalid board_slug "${rawSlug}"`,
      );
    }

    if (!isIsoCalendarDate(rawLastCrawled)) {
      throw new AtsDirectoryImportError(
        `Invalid ATS directory row ${line}: last_crawled must be a valid YYYY-MM-DD date`,
      );
    }

    const key = `${provider.data}:${boardSlug.data}`;

    if (seen.has(key)) {
      throw new AtsDirectoryImportError(
        `Invalid ATS directory row ${line}: duplicate vendor/slug pair ${key}`,
      );
    }

    seen.add(key);

    const discoveredAt = `${rawLastCrawled}T00:00:00.000Z`;
    const sourceUrl = getProviderBoardApiUrl(provider.data, boardSlug.data);

    try {
      candidates.push(
        DiscoveryCandidateSchema.parse({
          provider: provider.data,
          boardId: boardSlug.data,
          providerBoardId: boardSlug.data,
          sourceUrl,
          companyName: companyName.data,
          source: 'import',
          discoveredAt,
          provenance: {
            companyName: companyName.data,
            dataset: DATASET_ID,
            datasetSource: DATASET_SOURCE,
            datasetDoi: DATASET_DOI,
            attribution: 'LastRound AI',
            attributionUrl: ATTRIBUTION_URL,
            license: 'CC-BY-4.0',
            lastCrawled: rawLastCrawled,
          },
        }),
      );
    } catch (error) {
      throw new AtsDirectoryImportError(
        `Invalid ATS directory row ${line}: ${
          error instanceof Error ? error.message : 'invalid candidate'
        }`,
      );
    }
  }

  return candidates;
}

function isIsoCalendarDate(value: string | undefined): value is string {
  if (value === undefined || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    return false;
  }

  const parsed = new Date(`${value}T00:00:00.000Z`);

  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function getProviderBoardApiUrl(provider: 'ashby' | 'greenhouse' | 'lever', slug: string): string {
  const encodedSlug = encodeURIComponent(slug);

  switch (provider) {
    case 'ashby':
      return `https://api.ashbyhq.com/posting-api/job-board/${encodedSlug}`;
    case 'greenhouse':
      return `https://boards-api.greenhouse.io/v1/boards/${encodedSlug}/jobs`;
    case 'lever':
      return `https://api.lever.co/v0/postings/${encodedSlug}?mode=json`;
  }
}

function parseCsvRecords(source: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  let quoteClosed = false;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];

    if (character === undefined) {
      continue;
    }

    if (inQuotes) {
      if (character === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
          quoteClosed = true;
        }
      } else {
        field += character;
      }

      continue;
    }

    if (quoteClosed) {
      if (character === ',') {
        record.push(field);
        field = '';
        quoteClosed = false;
        continue;
      }

      if (character === '\n' || character === '\r') {
        if (character === '\r' && source[index + 1] === '\n') {
          index += 1;
        }

        record.push(field);
        records.push(record);
        record = [];
        field = '';
        quoteClosed = false;
        continue;
      }

      throw new AtsDirectoryImportError(
        `Malformed ATS directory CSV: unexpected character after closing quote at offset ${index}`,
      );
    }

    if (character === '"') {
      if (field.length !== 0) {
        throw new AtsDirectoryImportError(
          `Malformed ATS directory CSV: unexpected quote at offset ${index}`,
        );
      }

      inQuotes = true;
      continue;
    }

    if (character === ',') {
      record.push(field);
      field = '';
      continue;
    }

    if (character === '\n' || character === '\r') {
      if (character === '\r' && source[index + 1] === '\n') {
        index += 1;
      }

      record.push(field);
      records.push(record);
      record = [];
      field = '';
      continue;
    }

    field += character;
  }

  if (inQuotes) {
    throw new AtsDirectoryImportError('Malformed ATS directory CSV: unterminated quoted field');
  }

  if (quoteClosed || field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }

  while (records.at(-1)?.length === 1 && records.at(-1)?.[0] === '') {
    records.pop();
  }

  return records;
}
