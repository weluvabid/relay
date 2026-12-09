import { BoardVerificationSchema } from '@relay/adapter-sdk';
import type { BoardVerification } from '@relay/adapter-sdk';
import { ATS_PROVIDERS } from '@relay/domain';
import type { ATSProvider } from '@relay/domain';

import {
  BoardRecordSchema,
  BoardVerificationAttemptSchema,
  normalizeDiscoveryCandidate,
  SourceCatalogRecordSchema,
  CompanyEnrichmentSchema,
  SOURCE_REGISTRY_SCHEMA_VERSION,
} from './schemas.ts';
import type {
  BoardRecord,
  BoardVerificationAttempt,
  BoardStatus,
  DiscoveryCandidate,
  SourceCatalogRecord,
  CompanyEnrichment,
} from './schemas.ts';

export interface BoardRegistryFilter {
  readonly provider?: ATSProvider;
  readonly status?: BoardStatus;
  readonly limit?: number;
  readonly offset?: number;
  readonly order?: 'recent' | 'provider';
}

export interface BoardRegistryStats {
  readonly totalBoards: number;
  readonly verifiedBoards: number;
  readonly indexedJobs: number;
}

export interface SourceCatalogFilter {
  readonly provider?: ATSProvider;
  readonly limit?: number;
  readonly offset?: number;
}

export interface VerificationPolicy {
  readonly notFoundThreshold: number;
}

export interface BoardRegistry {
  upsertCandidate(candidate: DiscoveryCandidate): Promise<BoardRecord>;
  get(provider: ATSProvider, boardId: string): Promise<BoardRecord | undefined>;
  list(filter?: BoardRegistryFilter): Promise<readonly BoardRecord[]>;
  getStats(): Promise<BoardRegistryStats>;
  listSources(filter?: SourceCatalogFilter): Promise<readonly SourceCatalogRecord[]>;
  enrichCompany(enrichment: CompanyEnrichment): Promise<'applied' | 'already_applied'>;
  listVerificationAttempts(
    provider: ATSProvider,
    boardId: string,
    filter?: Pick<SourceCatalogFilter, 'limit' | 'offset'>,
  ): Promise<readonly BoardVerificationAttempt[]>;
  recordVerification(
    provider: ATSProvider,
    boardId: string,
    verification: BoardVerification,
    policy?: VerificationPolicy,
  ): Promise<BoardRecord>;
  recordSuccessfulSync(
    provider: ATSProvider,
    boardId: string,
    syncedAt: string,
    jobCount: number,
  ): Promise<BoardRecord>;
}

export const DEFAULT_VERIFICATION_POLICY: VerificationPolicy = {
  notFoundThreshold: 3,
};

export class InMemoryBoardRegistry implements BoardRegistry {
  private readonly records = new Map<string, BoardRecord>();
  private readonly sourceProvenance = new Map<string, Record<string, unknown>>();
  private readonly sourceDiscoveredAt = new Map<string, string>();
  private readonly companyEnrichments = new Map<string, CompanyEnrichment>();
  private readonly verificationHistory = new Map<string, BoardVerificationAttempt[]>();
  private verificationAttemptSequence = 0;

  async upsertCandidate(candidate: DiscoveryCandidate): Promise<BoardRecord> {
    const parsedCandidate = normalizeDiscoveryCandidate(candidate);
    const key = createBoardKey(parsedCandidate.provider, parsedCandidate.boardId);
    const existing = this.records.get(key);
    const now = new Date().toISOString();
    const sourceUrls = new Set(existing?.sourceUrls ?? []);

    sourceUrls.add(parsedCandidate.sourceUrl);

    const providerBoardId = parsedCandidate.providerBoardId ?? parsedCandidate.boardId;

    if (existing !== undefined && existing.providerBoardId !== providerBoardId) {
      throw new Error(`Conflicting provider board identifiers for ${key}`);
    }

    const existingProvenance = this.sourceProvenance.get(key);
    const existingDiscoveryAt = latestDiscoveryTimestamp(existingProvenance);
    const shouldReplaceDiscovery =
      existingDiscoveryAt === undefined ||
      Date.parse(parsedCandidate.discoveredAt) >= Date.parse(existingDiscoveryAt);
    const latestDiscovery = shouldReplaceDiscovery
      ? {
          source: parsedCandidate.source,
          sourceUrl: parsedCandidate.sourceUrl,
          discoveredAt: parsedCandidate.discoveredAt,
          ...(parsedCandidate.provenance === undefined
            ? {}
            : { evidence: parsedCandidate.provenance }),
        }
      : existingProvenance?.latestDiscovery;
    const provenance = {
      ...existingProvenance,
      ...(latestDiscovery === undefined ? {} : { latestDiscovery }),
    };

    if (Object.keys(provenance).length > 0) {
      this.sourceProvenance.set(key, provenance);
    }

    const careerSiteUrl = parsedCandidate.careerSiteUrl ?? existing?.careerSiteUrl;
    const companyName = parsedCandidate.companyName ?? existing?.companyName;
    const companyWebsite = parsedCandidate.companyWebsite ?? existing?.companyWebsite;
    const status =
      existing?.status === 'inactive' ? 'candidate' : (existing?.status ?? 'candidate');
    const consecutiveNotFound =
      existing?.status === 'inactive' ? 0 : (existing?.consecutiveNotFound ?? 0);

    const record: BoardRecord = {
      provider: parsedCandidate.provider,
      boardId: parsedCandidate.boardId,
      providerBoardId: parsedCandidate.providerBoardId ?? parsedCandidate.boardId,
      source: existing?.source ?? parsedCandidate.source,
      sourceUrls: [...sourceUrls],
      status,
      createdAt: existing?.createdAt ?? parsedCandidate.discoveredAt,
      updatedAt: now,
      verificationFailures: existing?.verificationFailures ?? 0,
      consecutiveNotFound,
      ...(careerSiteUrl === undefined ? {} : { careerSiteUrl }),
      ...(companyName === undefined ? {} : { companyName }),
      ...(companyWebsite === undefined ? {} : { companyWebsite }),
      ...(existing?.lastCheckedAt === undefined ? {} : { lastCheckedAt: existing.lastCheckedAt }),
      ...(existing?.lastVerifiedAt === undefined
        ? {}
        : { lastVerifiedAt: existing.lastVerifiedAt }),
      ...(existing?.lastSuccessfulSyncAt === undefined
        ? {}
        : { lastSuccessfulSyncAt: existing.lastSuccessfulSyncAt }),
      ...(existing?.lastVerificationStatus === undefined
        ? {}
        : { lastVerificationStatus: existing.lastVerificationStatus }),
      ...(existing?.lastFailureMessage === undefined
        ? {}
        : { lastFailureMessage: existing.lastFailureMessage }),
      ...(existing?.jobCount === undefined ? {} : { jobCount: existing.jobCount }),
    };

    const parsedRecord = BoardRecordSchema.parse(record);

    this.records.set(key, parsedRecord);

    return parsedRecord;
  }

  async get(provider: ATSProvider, boardId: string): Promise<BoardRecord | undefined> {
    return this.records.get(createBoardKey(provider, boardId));
  }

  async list(filter: BoardRegistryFilter = {}): Promise<readonly BoardRecord[]> {
    return [...this.records.values()]
      .filter((record) => filter.provider === undefined || record.provider === filter.provider)
      .filter((record) => filter.status === undefined || record.status === filter.status)
      .sort((left, right) => {
        const byProvider =
          ATS_PROVIDERS.indexOf(left.provider) - ATS_PROVIDERS.indexOf(right.provider);

        if (filter.order === 'provider') {
          return byProvider || left.boardId.localeCompare(right.boardId);
        }

        const byUpdatedAt = right.updatedAt.localeCompare(left.updatedAt);

        return byUpdatedAt || byProvider || left.boardId.localeCompare(right.boardId);
      })
      .slice(filter.offset ?? 0, (filter.offset ?? 0) + (filter.limit ?? Number.POSITIVE_INFINITY));
  }

  async getStats(): Promise<BoardRegistryStats> {
    let totalBoards = 0;
    let verifiedBoards = 0;
    let indexedJobs = 0;

    for (const board of this.records.values()) {
      totalBoards += 1;

      if (board.status === 'verified') {
        verifiedBoards += 1;
      }

      indexedJobs += board.jobCount ?? 0;
    }

    return { totalBoards, verifiedBoards, indexedJobs };
  }

  async listSources(filter: SourceCatalogFilter = {}): Promise<readonly SourceCatalogRecord[]> {
    return [...this.records.values()]
      .filter((record) => filter.provider === undefined || record.provider === filter.provider)
      .sort(
        (left, right) =>
          left.provider.localeCompare(right.provider) || left.boardId.localeCompare(right.boardId),
      )
      .slice(filter.offset ?? 0, (filter.offset ?? 0) + (filter.limit ?? Number.POSITIVE_INFINITY))
      .map((record) => {
        const sourceKey = createBoardKey(record.provider, record.boardId);
        const enrichment = this.companyEnrichments.get(sourceKey);
        const canonicalDomain =
          enrichment?.canonicalDomain ??
          (record.companyWebsite === undefined
            ? undefined
            : new URL(record.companyWebsite).hostname
                .toLowerCase()
                .replace(/^www\./u, '')
                .replace(/\.$/u, ''));

        return SourceCatalogRecordSchema.parse({
          schemaVersion: SOURCE_REGISTRY_SCHEMA_VERSION,
          sourceKey: createBoardKey(record.provider, record.boardId),
          provider: record.provider,
          boardId: record.boardId,
          providerBoardId: record.providerBoardId,
          ...(record.careerSiteUrl === undefined ? {} : { careerSiteUrl: record.careerSiteUrl }),
          status: record.lastVerifiedAt === undefined ? 'candidate' : 'verified',
          source: record.source,
          sourceUrls: record.sourceUrls,
          discoveredAt:
            this.sourceDiscoveredAt.get(createBoardKey(record.provider, record.boardId)) ??
            record.createdAt,
          ...(record.lastVerifiedAt === undefined ? {} : { lastVerifiedAt: record.lastVerifiedAt }),
          ...(canonicalDomain === undefined
            ? {}
            : {
                company: {
                  id: `company:${canonicalDomain}`,
                  canonicalDomain,
                  displayName: enrichment?.displayName ?? record.companyName ?? canonicalDomain,
                  aliases: [],
                },
              }),
          provenance: {
            ...(this.sourceProvenance.get(sourceKey) ?? {}),
            ...(enrichment === undefined ? {} : { companyEnrichment: enrichment }),
          },
        });
      });
  }

  async enrichCompany(enrichment: CompanyEnrichment): Promise<'applied' | 'already_applied'> {
    const parsed = CompanyEnrichmentSchema.parse(enrichment);
    const sourceKey = createBoardKey(parsed.provider, parsed.boardId);
    const board = this.records.get(sourceKey);

    if (board?.status !== 'verified' || board.lastVerifiedAt === undefined) {
      throw new Error(`Company enrichment requires a verified ATS source: ${sourceKey}`);
    }

    const existing = this.companyEnrichments.get(sourceKey);

    if (existing !== undefined && existing.canonicalDomain !== parsed.canonicalDomain) {
      throw new Error(`Source ${sourceKey} is already linked to ${existing.canonicalDomain}`);
    }

    if (
      existing?.canonicalDomain === parsed.canonicalDomain &&
      existing.evidenceUrl === parsed.evidenceUrl &&
      existing.evidenceType === parsed.evidenceType
    ) {
      return 'already_applied';
    }

    this.companyEnrichments.set(sourceKey, parsed);

    return 'applied';
  }

  async listVerificationAttempts(
    provider: ATSProvider,
    boardId: string,
    filter: Pick<SourceCatalogFilter, 'limit' | 'offset'> = {},
  ): Promise<readonly BoardVerificationAttempt[]> {
    const attempts = this.verificationHistory.get(createBoardKey(provider, boardId)) ?? [];
    const start = filter.offset ?? 0;
    const end = filter.limit === undefined ? undefined : start + filter.limit;

    return [...attempts]
      .sort(
        (left, right) =>
          Date.parse(right.checkedAt) - Date.parse(left.checkedAt) ||
          right.id.localeCompare(left.id),
      )
      .slice(start, end);
  }

  async recordVerification(
    provider: ATSProvider,
    boardId: string,
    verification: BoardVerification,
    policy: VerificationPolicy = DEFAULT_VERIFICATION_POLICY,
  ): Promise<BoardRecord> {
    const key = createBoardKey(provider, boardId);
    const existing = this.records.get(key);

    if (existing === undefined) {
      throw new Error(`Cannot verify unknown board ${key}`);
    }

    const parsedVerification = BoardVerificationSchema.parse(verification);
    const next = applyBoardVerification(existing, parsedVerification, policy);

    this.verificationAttemptSequence += 1;
    const attempt = BoardVerificationAttemptSchema.parse({
      id: `verification:${key}:${this.verificationAttemptSequence}`,
      provider,
      boardId,
      status: parsedVerification.status,
      checkedAt: parsedVerification.checkedAt,
      ...(parsedVerification.jobCount === undefined
        ? {}
        : { jobCount: parsedVerification.jobCount }),
      ...(parsedVerification.status === 'verified'
        ? {}
        : { failureMessage: verificationFailureMessage(parsedVerification.status) }),
    });
    const history = this.verificationHistory.get(key) ?? [];

    history.push(attempt);
    this.verificationHistory.set(key, history);

    this.records.set(key, next);

    return next;
  }

  async recordSuccessfulSync(
    provider: ATSProvider,
    boardId: string,
    syncedAt: string,
    jobCount: number,
  ): Promise<BoardRecord> {
    const key = createBoardKey(provider, boardId);
    const existing = this.records.get(key);

    if (existing === undefined) {
      throw new Error(`Cannot record sync for unknown board ${key}`);
    }

    if (!Number.isSafeInteger(jobCount) || jobCount < 0 || Number.isNaN(Date.parse(syncedAt))) {
      throw new RangeError('Successful sync metadata is invalid');
    }

    if (
      existing.lastSuccessfulSyncAt !== undefined &&
      Date.parse(syncedAt) < Date.parse(existing.lastSuccessfulSyncAt)
    ) {
      return existing;
    }

    const next = BoardRecordSchema.parse({
      ...existing,
      lastSuccessfulSyncAt: syncedAt,
      jobCount,
      updatedAt:
        Date.parse(syncedAt) >= Date.parse(existing.updatedAt) ? syncedAt : existing.updatedAt,
    });

    this.records.set(key, next);

    return next;
  }
}

function latestDiscoveryTimestamp(
  provenance: Record<string, unknown> | undefined,
): string | undefined {
  const latestDiscovery = provenance?.latestDiscovery;

  if (
    latestDiscovery === null ||
    typeof latestDiscovery !== 'object' ||
    Array.isArray(latestDiscovery)
  ) {
    return undefined;
  }

  const discoveredAt = (latestDiscovery as Record<string, unknown>).discoveredAt;

  return typeof discoveredAt === 'string' ? discoveredAt : undefined;
}

function verificationFailureMessage(status: BoardVerification['status']): string {
  switch (status) {
    case 'not-found':
      return 'Provider returned not found for this board';
    case 'authentication-required':
      return 'Provider requires credentials to verify this board';
    case 'unsupported':
      return 'Provider does not support this board operation';
    case 'unavailable':
      return 'Provider could not be reached during verification';
    case 'verified':
      return 'Verification succeeded';
  }
}

export function applyBoardVerification(
  existing: BoardRecord,
  verification: BoardVerification,
  policy: VerificationPolicy = DEFAULT_VERIFICATION_POLICY,
): BoardRecord {
  const parsedVerification = BoardVerificationSchema.parse(verification);

  if (
    parsedVerification.provider !== existing.provider ||
    parsedVerification.boardId !== existing.boardId
  ) {
    throw new Error('Verification result does not match the requested board');
  }

  if (!Number.isSafeInteger(policy.notFoundThreshold) || policy.notFoundThreshold < 1) {
    throw new RangeError('notFoundThreshold must be a positive safe integer');
  }

  if (
    existing.lastCheckedAt !== undefined &&
    Date.parse(parsedVerification.checkedAt) < Date.parse(existing.lastCheckedAt)
  ) {
    return existing;
  }

  const { lastFailureMessage: previousFailureMessage, ...base } = existing;

  void previousFailureMessage;

  const common = {
    ...base,
    updatedAt: parsedVerification.checkedAt,
    lastCheckedAt: parsedVerification.checkedAt,
    lastVerificationStatus: parsedVerification.status,
  };

  let next: BoardRecord;

  switch (parsedVerification.status) {
    case 'verified':
      next = {
        ...common,
        status: 'verified',
        verificationFailures: 0,
        consecutiveNotFound: 0,
        lastVerifiedAt: parsedVerification.checkedAt,
        ...(parsedVerification.jobCount === undefined
          ? {}
          : { jobCount: parsedVerification.jobCount }),
      };
      break;
    case 'not-found': {
      const consecutiveNotFound = existing.consecutiveNotFound + 1;

      next = {
        ...common,
        status: consecutiveNotFound >= policy.notFoundThreshold ? 'inactive' : 'candidate',
        verificationFailures: existing.verificationFailures + 1,
        consecutiveNotFound,
        lastFailureMessage: 'Provider returned not found for this board',
      };
      break;
    }
    case 'authentication-required':
      next = {
        ...common,
        status: 'candidate',
        verificationFailures: existing.verificationFailures + 1,
        consecutiveNotFound: 0,
        lastFailureMessage: 'Provider requires credentials to verify this board',
      };
      break;
    case 'unsupported':
      next = {
        ...common,
        status: 'quarantined',
        verificationFailures: existing.verificationFailures + 1,
        consecutiveNotFound: 0,
        lastFailureMessage: 'Provider does not support this board operation',
      };
      break;
    case 'unavailable':
      next = {
        ...common,
        status: 'candidate',
        verificationFailures: existing.verificationFailures + 1,
        consecutiveNotFound: 0,
        lastFailureMessage: 'Provider could not be reached during verification',
      };
      break;
  }

  return BoardRecordSchema.parse(next);
}

export function createBoardKey(provider: ATSProvider, boardId: string): string {
  return `${provider}:${boardId}`;
}
