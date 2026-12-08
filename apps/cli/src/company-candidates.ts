import type { BoardRecord } from '@relay/discovery';

export interface CompanyMatchSource {
  readonly provider: BoardRecord['provider'];
  readonly boardId: string;
  readonly companyName: string;
  readonly status: BoardRecord['status'];
  readonly careerSiteUrl?: string;
}

export interface CrossProviderCompanyMatch {
  readonly matchKey: string;
  readonly displayName: string;
  readonly matchBasis: 'normalized_company_name';
  readonly reviewRequired: true;
  readonly providerCount: number;
  readonly providers: readonly BoardRecord['provider'][];
  readonly sourceCount: number;
  readonly sources: readonly CompanyMatchSource[];
}

/**
 * Find conservative cross-provider company suggestions from existing board
 * records. This is a read-only report: it never links or merges company records.
 *
 * Matching uses exact company-name equality after Unicode compatibility
 * normalization, case folding, punctuation removal, and whitespace collapse.
 * Legal suffixes and words are intentionally retained to avoid broad matches.
 */
export function findCrossProviderCompanyMatches(
  records: readonly BoardRecord[],
): readonly CrossProviderCompanyMatch[] {
  const groups = new Map<string, CompanyMatchSource[]>();

  for (const record of records) {
    const companyName = record.companyName?.trim();

    if (companyName === undefined || companyName.length === 0) {
      continue;
    }

    const matchKey = normalizeCompanyMatchName(companyName);

    if (matchKey.length === 0) {
      continue;
    }

    const source: CompanyMatchSource = {
      provider: record.provider,
      boardId: record.boardId,
      companyName,
      status: record.status,
      ...(record.careerSiteUrl === undefined ? {} : { careerSiteUrl: record.careerSiteUrl }),
    };
    const group = groups.get(matchKey);

    if (group === undefined) {
      groups.set(matchKey, [source]);
    } else {
      group.push(source);
    }
  }

  const matches: CrossProviderCompanyMatch[] = [];

  for (const [matchKey, sources] of groups) {
    const providers = [...new Set(sources.map((source) => source.provider))].sort();

    if (providers.length < 2) {
      continue;
    }

    sources.sort(
      (left, right) =>
        left.provider.localeCompare(right.provider) || left.boardId.localeCompare(right.boardId),
    );

    const displayName = [...sources]
      .map((source) => source.companyName)
      .sort(
        (left, right) =>
          left.toLowerCase().localeCompare(right.toLowerCase()) || left.localeCompare(right),
      )[0];

    if (displayName === undefined) {
      continue;
    }

    matches.push({
      matchKey,
      displayName,
      matchBasis: 'normalized_company_name',
      reviewRequired: true,
      providerCount: providers.length,
      providers,
      sourceCount: sources.length,
      sources,
    });
  }

  return matches.sort(
    (left, right) =>
      left.matchKey.localeCompare(right.matchKey) ||
      left.displayName.localeCompare(right.displayName),
  );
}

function normalizeCompanyMatchName(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, ' ');
}
