import { AdapterError } from '@relay/adapter-sdk';
import type { ATSAdapter, AdapterExecutionContext } from '@relay/adapter-sdk';
import type { ATSProvider } from '@relay/domain';
import { BoardDiscoveryService, DEFAULT_VERIFICATION_POLICY } from '@relay/discovery';
import type {
  BoardRecord,
  BoardRegistry,
  BoardRegistryFilter,
  BoardRegistryStats,
  DiscoveryCandidate,
  DiscoveryMetadata,
  VerificationPolicy,
  SourceCatalogFilter,
  SourceCatalogRecord,
  BoardVerificationAttempt,
  CompanyEnrichment,
} from '@relay/discovery';

export interface BoardApplicationDependencies {
  readonly adapters: readonly ATSAdapter[];
  readonly registry: BoardRegistry;
  readonly verificationPolicy?: VerificationPolicy;
}

export class BoardApplicationService {
  private readonly adapters: ReadonlyMap<ATSProvider, ATSAdapter>;
  private readonly discovery: BoardDiscoveryService;
  private readonly registry: BoardRegistry;

  constructor(dependencies: BoardApplicationDependencies) {
    this.adapters = createAdapterMap(dependencies.adapters);
    this.registry = dependencies.registry;
    this.discovery = new BoardDiscoveryService(
      dependencies.registry,
      dependencies.verificationPolicy ?? DEFAULT_VERIFICATION_POLICY,
    );
  }

  discoverUrl(rawUrl: string, metadata: DiscoveryMetadata = {}): Promise<BoardRecord | undefined> {
    return this.discovery.discoverUrl(rawUrl, metadata);
  }

  discoverMany(
    urls: readonly string[],
    metadata: DiscoveryMetadata = {},
  ): Promise<readonly BoardRecord[]> {
    return this.discovery.discoverMany(urls, metadata);
  }

  importCandidates(candidates: readonly DiscoveryCandidate[]): Promise<readonly BoardRecord[]> {
    return this.discovery.importCandidates(candidates);
  }

  async verifyBoard(
    provider: ATSProvider,
    boardId: string,
    context: AdapterExecutionContext,
  ): Promise<BoardRecord> {
    const adapter = this.adapters.get(provider);

    if (adapter === undefined) {
      throw new AdapterError(
        provider,
        'verify-board',
        'UNSUPPORTED_OPERATION',
        `No adapter is registered for ${provider}`,
      );
    }

    return this.discovery.verifyBoard(provider, boardId, adapter, context);
  }

  getBoard(provider: ATSProvider, boardId: string): Promise<BoardRecord | undefined> {
    return this.registry.get(provider, boardId);
  }

  listBoards(filter: BoardRegistryFilter = {}): Promise<readonly BoardRecord[]> {
    return this.registry.list(filter);
  }

  getWorkspaceStats(): Promise<BoardRegistryStats> {
    return this.registry.getStats();
  }

  listSources(filter: SourceCatalogFilter = {}): Promise<readonly SourceCatalogRecord[]> {
    return this.registry.listSources(filter);
  }

  enrichCompany(enrichment: CompanyEnrichment): Promise<'applied' | 'already_applied'> {
    return this.registry.enrichCompany(enrichment);
  }

  listVerificationAttempts(
    provider: ATSProvider,
    boardId: string,
    filter: Pick<SourceCatalogFilter, 'limit' | 'offset'> = {},
  ): Promise<readonly BoardVerificationAttempt[]> {
    return this.registry.listVerificationAttempts(provider, boardId, filter);
  }
}

function createAdapterMap(adapters: readonly ATSAdapter[]): ReadonlyMap<ATSProvider, ATSAdapter> {
  const result = new Map<ATSProvider, ATSAdapter>();

  for (const adapter of adapters) {
    if (result.has(adapter.provider)) {
      throw new Error(`Duplicate adapter registration for ${adapter.provider}`);
    }

    result.set(adapter.provider, adapter);
  }

  return result;
}
