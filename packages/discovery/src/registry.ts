import { BoardVerificationSchema } from '@relay/adapter-sdk';
import type { BoardVerification } from '@relay/adapter-sdk';
import { ATS_PROVIDERS } from '@relay/domain';
import type { ATSProvider } from '@relay/domain';

import { BoardRecordSchema, DiscoveryCandidateSchema } from './schemas.ts';
import type { BoardRecord, BoardStatus, DiscoveryCandidate } from './schemas.ts';

export interface BoardRegistryFilter {
  readonly provider?: ATSProvider;
  readonly status?: BoardStatus;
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

  async upsertCandidate(candidate: DiscoveryCandidate): Promise<BoardRecord> {
    const parsedCandidate = DiscoveryCandidateSchema.parse(candidate);
    const key = createBoardKey(parsedCandidate.provider, parsedCandidate.boardId);
    const existing = this.records.get(key);
    const now = new Date().toISOString();
    const sourceUrls = new Set(existing?.sourceUrls ?? []);

    sourceUrls.add(parsedCandidate.sourceUrl);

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
        const byUpdatedAt = right.updatedAt.localeCompare(left.updatedAt);
        const byProvider =
          ATS_PROVIDERS.indexOf(left.provider) - ATS_PROVIDERS.indexOf(right.provider);

        return byUpdatedAt || byProvider || left.boardId.localeCompare(right.boardId);
      })
      .slice(filter.offset ?? 0, (filter.offset ?? 0) + (filter.limit ?? Number.POSITIVE_INFINITY));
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

    const next = applyBoardVerification(existing, verification, policy);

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
