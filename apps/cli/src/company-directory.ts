import type { DiscoveryCandidate } from '@relay/discovery';

function compareLexical(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export interface CompanyDirectoryEntry {
  readonly key: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly candidates: readonly DiscoveryCandidate[];
}

export function normalizeCompanyAlias(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

interface MutableCompanyGroup {
  displayName: string;
  aliases: Set<string>;
  candidates: Map<string, DiscoveryCandidate>;
}

export class CompanyDirectoryBuilder {
  private readonly groups = new Map<string, MutableCompanyGroup>();

  add(candidate: DiscoveryCandidate): void {
    const companyName = candidate.companyName?.trim() || undefined;
    const displayName = companyName || candidate.boardId;
    const keySource = companyName ?? `${candidate.provider}:${candidate.boardId}`;
    const key = normalizeCompanyAlias(keySource);

    if (key.length === 0) return;

    let group = this.groups.get(key);

    if (group === undefined) {
      group = { displayName, aliases: new Set(), candidates: new Map() };
      this.groups.set(key, group);
    } else if (displayName.length < group.displayName.length) {
      group.displayName = displayName;
    }

    group.aliases.add(displayName);
    group.aliases.add(candidate.boardId);
    group.aliases.add(`${candidate.provider}:${candidate.boardId}`);
    group.candidates.set(`${candidate.provider}:${candidate.boardId}`, candidate);
  }

  build(): readonly CompanyDirectoryEntry[] {
    return [...this.groups.entries()]
      .map(([key, group]) => ({
        key,
        displayName: group.displayName,
        aliases: [...group.aliases].sort(compareLexical),
        candidates: [...group.candidates.values()].sort((left, right) =>
          compareLexical(`${left.provider}:${left.boardId}`, `${right.provider}:${right.boardId}`),
        ),
      }))
      .sort((left, right) => compareLexical(left.displayName, right.displayName));
  }
}

export function buildCompanyDirectory(
  candidates: Iterable<DiscoveryCandidate>,
): readonly CompanyDirectoryEntry[] {
  const builder = new CompanyDirectoryBuilder();

  for (const candidate of candidates) builder.add(candidate);

  return builder.build();
}

export function resolveCompanyAliases(
  aliases: readonly string[],
  directory: readonly CompanyDirectoryEntry[],
): {
  readonly matches: readonly CompanyDirectoryEntry[];
  readonly unmatched: readonly string[];
  readonly ambiguous: readonly {
    readonly alias: string;
    readonly matches: readonly CompanyDirectoryEntry[];
  }[];
} {
  const byAlias = new Map<string, Map<string, CompanyDirectoryEntry>>();

  for (const entry of directory) {
    for (const alias of entry.aliases) {
      const key = normalizeCompanyAlias(alias);
      const matches = byAlias.get(key) ?? new Map<string, CompanyDirectoryEntry>();

      matches.set(entry.key, entry);
      byAlias.set(key, matches);
    }
  }

  const matches = new Map<string, CompanyDirectoryEntry>();
  const unmatched: string[] = [];
  const ambiguous: Array<{
    alias: string;
    matches: readonly CompanyDirectoryEntry[];
  }> = [];
  const seenAliases = new Set<string>();

  for (const alias of aliases) {
    const key = normalizeCompanyAlias(alias);

    if (key.length === 0 || seenAliases.has(key)) continue;

    seenAliases.add(key);

    const entries = [...(byAlias.get(key)?.values() ?? [])];

    if (entries.length === 1) {
      const entry = entries[0];

      if (entry !== undefined) matches.set(entry.key, entry);
    } else if (entries.length > 1) {
      ambiguous.push({ alias, matches: entries });
    } else {
      unmatched.push(alias);
    }
  }

  return { matches: [...matches.values()], unmatched, ambiguous };
}

export function rankMultiBoardCompanies(
  directory: readonly CompanyDirectoryEntry[],
  limit: number,
): readonly CompanyDirectoryEntry[] {
  const multiBoard = directory.filter((entry) => entry.candidates.length > 1);
  const source = multiBoard.length > 0 ? multiBoard : directory;

  return [...source]
    .sort((left, right) => {
      const providerDifference =
        new Set(right.candidates.map((candidate) => candidate.provider)).size -
        new Set(left.candidates.map((candidate) => candidate.provider)).size;

      return (
        providerDifference ||
        right.candidates.length - left.candidates.length ||
        compareLexical(left.displayName, right.displayName)
      );
    })
    .slice(0, limit);
}
