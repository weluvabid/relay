import { randomUUID } from 'node:crypto';

import { BoardVerificationSchema } from '@relay/adapter-sdk';
import type { BoardVerification, BoardVerificationStatus } from '@relay/adapter-sdk';
import {
  BoardRecordSchema,
  BoardVerificationAttemptSchema,
  normalizeDiscoveryCandidate,
  applyBoardVerification,
  SourceCatalogRecordSchema,
  CompanyEnrichmentSchema,
  SOURCE_REGISTRY_SCHEMA_VERSION,
} from '@relay/discovery';
import type {
  BoardRecord,
  BoardVerificationAttempt,
  BoardRegistry,
  BoardRegistryFilter,
  BoardRegistryStats,
  BoardStatus,
  DiscoveryCandidate,
  VerificationPolicy,
  SourceCatalogFilter,
  SourceCatalogRecord,
  CompanyEnrichment,
} from '@relay/discovery';
import type { ATSProvider } from '@relay/domain';
import {
  createBoardDeactivatedEvent,
  createBoardVerifiedEvent,
  createOutboxWrite,
} from '@relay/events';

import { Prisma } from '../generated/prisma/client.ts';
import type { PrismaClient } from '../generated/prisma/client.ts';
import { retrySerializableTransaction } from './transaction-retry.ts';
import type { TransactionDiagnosticEvent } from './transaction-retry.ts';

const boardInclude = {
  sourceUrls: {
    orderBy: [{ createdAt: 'asc' as const }, { url: 'asc' as const }],
  },
} satisfies Prisma.BoardInclude;

type BoardWithSources = Prisma.BoardGetPayload<{ include: typeof boardInclude }>;
type PrismaVerificationStatus =
  'verified' | 'not_found' | 'authentication_required' | 'unsupported' | 'unavailable';

export interface PostgresBoardRegistryOptions {
  readonly processRole?: string;
  readonly onTransactionDiagnostic?: (event: TransactionDiagnosticEvent) => void;
}

export class PostgresBoardRegistry implements BoardRegistry {
  private readonly prisma: PrismaClient;
  private readonly options: PostgresBoardRegistryOptions;

  constructor(prisma: PrismaClient, options: PostgresBoardRegistryOptions = {}) {
    this.prisma = prisma;
    this.options = options;
  }

  async upsertCandidate(candidate: DiscoveryCandidate): Promise<BoardRecord> {
    const parsed = normalizeDiscoveryCandidate(candidate);
    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      const where = {
        provider_boardId: { provider: parsed.provider, boardId: parsed.boardId },
      };
      const existing = await tx.board.findUnique({ where });
      const providerBoardId = parsed.providerBoardId ?? parsed.boardId;

      if (existing !== null && existing.providerBoardId !== providerBoardId) {
        throw new Error(
          `Conflicting provider board identifiers for ${parsed.provider}:${parsed.boardId}`,
        );
      }

      const status: BoardStatus =
        existing?.status === 'inactive' ? 'candidate' : (existing?.status ?? 'candidate');
      const careerSiteUrl = parsed.careerSiteUrl ?? existing?.careerSiteUrl ?? null;
      const companyName = parsed.companyName ?? existing?.companyName ?? null;
      const companyWebsite = parsed.companyWebsite ?? existing?.companyWebsite ?? null;
      const consecutiveNotFound =
        existing?.status === 'inactive' ? 0 : (existing?.consecutiveNotFound ?? 0);
      const boardChanged =
        existing === null ||
        existing.providerBoardId !== providerBoardId ||
        existing.careerSiteUrl !== careerSiteUrl ||
        existing.companyName !== companyName ||
        existing.companyWebsite !== companyWebsite ||
        existing.status !== status ||
        existing.consecutiveNotFound !== consecutiveNotFound;

      if (existing === null || boardChanged) {
        await tx.board.upsert({
          where,
          create: {
            provider: parsed.provider,
            boardId: parsed.boardId,
            providerBoardId,
            careerSiteUrl,
            companyName,
            companyWebsite,
            source: parsed.source,
            status,
            createdAt: new Date(parsed.discoveredAt),
            updatedAt: now,
            verificationFailures: existing?.verificationFailures ?? 0,
            consecutiveNotFound,
          },
          update: {
            providerBoardId,
            careerSiteUrl,
            companyName,
            companyWebsite,
            status,
            consecutiveNotFound,
            updatedAt: now,
          },
        });
      }

      await tx.boardSourceUrl.createMany({
        data: [{ provider: parsed.provider, boardId: parsed.boardId, url: parsed.sourceUrl }],
        skipDuplicates: true,
      });

      const sourceKey = `${parsed.provider}:${parsed.boardId}`;
      const existingSource = await tx.atsSource.findUnique({ where: { sourceKey } });
      const companyDomain = canonicalCompanyDomain(parsed.companyWebsite);
      const existingCompany =
        companyDomain === undefined
          ? null
          : await tx.company.findUnique({ where: { canonicalDomain: companyDomain } });
      const shouldEnrichCompanyName =
        existingCompany !== null &&
        existingCompany.displayName === companyDomain &&
        parsed.companyName !== undefined &&
        parsed.companyName !== existingCompany.displayName;
      const company =
        companyDomain === undefined
          ? undefined
          : existingCompany !== null && !shouldEnrichCompanyName
            ? existingCompany
            : await tx.company.upsert({
                where: { canonicalDomain: companyDomain },
                create: {
                  id: `company:${companyDomain}`,
                  canonicalDomain: companyDomain,
                  displayName: parsed.companyName ?? companyDomain,
                  aliases: [],
                  provenance: {
                    source: parsed.source,
                    sourceUrl: parsed.sourceUrl,
                    ...(parsed.provenance === undefined
                      ? {}
                      : { evidence: toInputJsonObject(parsed.provenance) }),
                  },
                },
                update: {
                  ...(shouldEnrichCompanyName && parsed.companyName !== undefined
                    ? { displayName: parsed.companyName }
                    : {}),
                  updatedAt: now,
                },
              });
      const existingProvenance = asJsonObject(existingSource?.provenance);
      const existingDiscoveryAt = latestDiscoveryTimestamp(existingProvenance);
      const incomingSourceFingerprint =
        typeof parsed.provenance?.sourceFingerprint === 'string'
          ? parsed.provenance.sourceFingerprint
          : undefined;
      const sameSourceRevision =
        incomingSourceFingerprint !== undefined &&
        latestDiscoveryFingerprint(existingProvenance) === incomingSourceFingerprint;
      const shouldReplaceDiscovery =
        existingDiscoveryAt === undefined ||
        (!sameSourceRevision && Date.parse(parsed.discoveredAt) >= Date.parse(existingDiscoveryAt));
      const provenance: Prisma.InputJsonObject = {
        ...existingProvenance,
        ...(shouldReplaceDiscovery
          ? {
              latestDiscovery: {
                source: parsed.source,
                sourceUrl: parsed.sourceUrl,
                discoveredAt: parsed.discoveredAt,
                ...(parsed.provenance === undefined
                  ? {}
                  : { evidence: toInputJsonObject(parsed.provenance) }),
              },
            }
          : {}),
      };
      const sourceChanged =
        existingSource === null ||
        existingSource.providerBoardId !== providerBoardId ||
        (company !== undefined && existingSource.companyId !== company.id) ||
        (parsed.careerSiteUrl !== undefined &&
          existingSource.careerSiteUrl !== parsed.careerSiteUrl) ||
        JSON.stringify(existingProvenance) !== JSON.stringify(provenance);

      if (existingSource === null || sourceChanged) {
        await tx.atsSource.upsert({
          where: { sourceKey },
          create: {
            sourceKey,
            boardId: parsed.boardId,
            provider: parsed.provider,
            providerBoardId,
            companyId: company?.id ?? null,
            careerSiteUrl: parsed.careerSiteUrl ?? null,
            status: 'candidate',
            discoverySource: parsed.source,
            provenance,
            discoveredAt: new Date(parsed.discoveredAt),
          },
          update: {
            providerBoardId,
            ...(company === undefined ? {} : { companyId: company.id }),
            careerSiteUrl: parsed.careerSiteUrl ?? existingSource?.careerSiteUrl ?? null,
            provenance,
            updatedAt: now,
          },
        });
      }

      await tx.atsSourceUrl.createMany({
        data: [{ sourceKey, url: parsed.sourceUrl }],
        skipDuplicates: true,
      });

      const record = await tx.board.findUnique({ where, include: boardInclude });

      if (record === null) {
        throw new Error(
          `Board disappeared during candidate upsert: ${parsed.provider}:${parsed.boardId}`,
        );
      }

      return toBoardRecord(record);
    });
  }

  async get(provider: ATSProvider, boardId: string): Promise<BoardRecord | undefined> {
    const record = await this.prisma.board.findUnique({
      where: { provider_boardId: { provider, boardId } },
      include: boardInclude,
    });

    return record === null ? undefined : toBoardRecord(record);
  }

  async list(filter: BoardRegistryFilter = {}): Promise<readonly BoardRecord[]> {
    const records = await this.prisma.board.findMany({
      where: {
        ...(filter.provider === undefined ? {} : { provider: filter.provider }),
        ...(filter.status === undefined ? {} : { status: filter.status }),
      },
      include: boardInclude,
      orderBy:
        filter.order === 'provider'
          ? [{ provider: 'asc' }, { boardId: 'asc' }]
          : [{ updatedAt: 'desc' }, { provider: 'asc' }, { boardId: 'asc' }],
      ...(filter.offset === undefined ? {} : { skip: filter.offset }),
      ...(filter.limit === undefined ? {} : { take: filter.limit }),
    });

    return records.map(toBoardRecord);
  }

  async getStats(): Promise<BoardRegistryStats> {
    const [stats] = await this.prisma.$queryRaw<
      { totalBoards: bigint; verifiedBoards: bigint; indexedJobs: bigint }[]
    >(Prisma.sql`
      SELECT
        COUNT(*)::bigint AS "totalBoards",
        COUNT(*) FILTER (WHERE status = 'verified'::board_status)::bigint AS "verifiedBoards",
        COALESCE(SUM(job_count), 0)::bigint AS "indexedJobs"
      FROM boards
    `);

    if (stats === undefined) {
      throw new Error('PostgreSQL did not return workspace board statistics');
    }

    const result = {
      totalBoards: Number(stats.totalBoards),
      verifiedBoards: Number(stats.verifiedBoards),
      indexedJobs: Number(stats.indexedJobs),
    };

    if (Object.values(result).some((value) => !Number.isSafeInteger(value) || value < 0)) {
      throw new RangeError('Workspace statistics exceed JavaScript safe integer bounds');
    }

    return result;
  }

  async listSources(filter: SourceCatalogFilter = {}): Promise<readonly SourceCatalogRecord[]> {
    const records = await this.prisma.atsSource.findMany({
      where: filter.provider === undefined ? {} : { provider: filter.provider },
      include: {
        company: true,
        sourceUrls: { orderBy: [{ createdAt: 'asc' as const }, { url: 'asc' as const }] },
      },
      orderBy: [{ provider: 'asc' }, { boardId: 'asc' }],
      ...(filter.offset === undefined ? {} : { skip: filter.offset }),
      ...(filter.limit === undefined ? {} : { take: filter.limit }),
    });

    return records.map((record) =>
      SourceCatalogRecordSchema.parse({
        schemaVersion: SOURCE_REGISTRY_SCHEMA_VERSION,
        sourceKey: record.sourceKey,
        provider: record.provider,
        boardId: record.boardId,
        providerBoardId: record.providerBoardId,
        ...(record.careerSiteUrl === null ? {} : { careerSiteUrl: record.careerSiteUrl }),
        status: record.status,
        source: record.discoverySource,
        sourceUrls: record.sourceUrls.map(({ url }) => url),
        discoveredAt: record.discoveredAt.toISOString(),
        ...(record.lastVerifiedAt === null
          ? {}
          : { lastVerifiedAt: record.lastVerifiedAt.toISOString() }),
        ...(record.company === null
          ? {}
          : {
              company: {
                id: record.company.id,
                canonicalDomain: record.company.canonicalDomain,
                displayName: record.company.displayName,
                aliases: record.company.aliases,
              },
            }),
        provenance: asJsonObject(record.provenance),
      }),
    );
  }

  async enrichCompany(enrichment: CompanyEnrichment): Promise<'applied' | 'already_applied'> {
    const parsed = CompanyEnrichmentSchema.parse(enrichment);
    const sourceKey = `${parsed.provider}:${parsed.boardId}`;
    const now = new Date();

    return retrySerializableTransaction(
      () =>
        this.prisma.$transaction(
          async (tx) => {
            const source = await tx.atsSource.findUnique({
              where: { sourceKey },
              include: { company: true },
            });

            if (source === null || source.status !== 'verified' || source.lastVerifiedAt === null) {
              throw new Error(`Company enrichment requires a verified ATS source: ${sourceKey}`);
            }

            if (
              source.company !== null &&
              source.company.canonicalDomain !== parsed.canonicalDomain
            ) {
              throw new Error(
                `ATS source ${sourceKey} is already linked to ${source.company.canonicalDomain}; refusing reassignment`,
              );
            }

            const sourceProvenance = asJsonObject(source.provenance);
            const previousEnrichment = sourceProvenance.companyEnrichment;
            const sameEvidence =
              previousEnrichment !== null &&
              typeof previousEnrichment === 'object' &&
              !Array.isArray(previousEnrichment) &&
              'canonicalDomain' in previousEnrichment &&
              previousEnrichment.canonicalDomain === parsed.canonicalDomain &&
              'evidenceUrl' in previousEnrichment &&
              previousEnrichment.evidenceUrl === parsed.evidenceUrl &&
              'evidenceType' in previousEnrichment &&
              previousEnrichment.evidenceType === parsed.evidenceType &&
              source.company !== null;

            if (sameEvidence) {
              return 'already_applied';
            }

            const existingCompany = await tx.company.findUnique({
              where: { canonicalDomain: parsed.canonicalDomain },
            });
            const aliases = new Set(existingCompany?.aliases ?? []);

            if (
              existingCompany !== null &&
              existingCompany.displayName !== parsed.displayName &&
              existingCompany.displayName !== parsed.canonicalDomain
            ) {
              aliases.add(parsed.displayName);
            }

            const companyProvenance = asJsonObject(existingCompany?.provenance);
            const enrichmentEvidence = {
              provider: parsed.provider,
              boardId: parsed.boardId,
              evidenceUrl: parsed.evidenceUrl,
              evidenceType: parsed.evidenceType,
              enrichedAt: now.toISOString(),
            };
            const priorEvidence = Array.isArray(companyProvenance.enrichments)
              ? companyProvenance.enrichments
              : [];
            const recentEvidence = [...priorEvidence, enrichmentEvidence].slice(-50);

            const company = await tx.company.upsert({
              where: { canonicalDomain: parsed.canonicalDomain },
              create: {
                id: `company:${parsed.canonicalDomain}`,
                canonicalDomain: parsed.canonicalDomain,
                displayName: parsed.displayName,
                aliases: [],
                provenance: {
                  source: 'company-enrichment-import',
                  enrichments: [enrichmentEvidence],
                },
              },
              update: {
                ...(existingCompany?.displayName === parsed.canonicalDomain
                  ? { displayName: parsed.displayName }
                  : {}),
                aliases: [...aliases],
                provenance: toInputJsonObject({
                  ...companyProvenance,
                  source:
                    typeof companyProvenance.source === 'string'
                      ? companyProvenance.source
                      : 'company-enrichment-import',
                  enrichments: recentEvidence,
                }),
                updatedAt: now,
              },
            });

            await tx.atsSource.update({
              where: { sourceKey },
              data: {
                companyId: company.id,
                provenance: toInputJsonObject({
                  ...sourceProvenance,
                  companyEnrichment: {
                    canonicalDomain: parsed.canonicalDomain,
                    displayName: parsed.displayName,
                    evidenceUrl: parsed.evidenceUrl,
                    evidenceType: parsed.evidenceType,
                    enrichedAt: now.toISOString(),
                  },
                }),
                updatedAt: now,
              },
            });

            return 'applied';
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      {
        context: {
          name: 'company.enrich_source',
          processRole: this.options.processRole ?? 'application',
          provider: parsed.provider,
          boardId: parsed.boardId,
        },
        ...(this.options.onTransactionDiagnostic === undefined
          ? {}
          : { onDiagnostic: this.options.onTransactionDiagnostic }),
      },
    );
  }

  async listVerificationAttempts(
    provider: ATSProvider,
    boardId: string,
    filter: Pick<SourceCatalogFilter, 'limit' | 'offset'> = {},
  ): Promise<readonly BoardVerificationAttempt[]> {
    const records = await this.prisma.boardVerificationAttempt.findMany({
      where: { provider, boardId },
      orderBy: [{ checkedAt: 'desc' }, { id: 'desc' }],
      ...(filter.offset === undefined ? {} : { skip: filter.offset }),
      ...(filter.limit === undefined ? {} : { take: filter.limit }),
    });

    return records.map((record) =>
      BoardVerificationAttemptSchema.parse({
        id: record.id,
        provider: record.provider,
        boardId: record.boardId,
        status: fromPrismaVerificationStatus(record.status),
        checkedAt: record.checkedAt.toISOString(),
        ...(record.jobCount === null ? {} : { jobCount: record.jobCount }),
        ...(record.failureMessage === null || record.failureMessage.length === 0
          ? {}
          : { failureMessage: record.failureMessage }),
      }),
    );
  }

  async recordVerification(
    provider: ATSProvider,
    boardId: string,
    verification: BoardVerification,
    policy?: VerificationPolicy,
  ): Promise<BoardRecord> {
    const parsedVerification = BoardVerificationSchema.parse(verification);

    // The verification transition, attempt, source updates, job deactivation and outbox
    // event form one invariant; keep them atomic under Serializable isolation.
    return retrySerializableTransaction(
      () =>
        this.prisma.$transaction(
          async (tx) => {
            const where = { provider_boardId: { provider, boardId } };
            const row = await tx.board.findUnique({ where, include: boardInclude });

            if (row === null) {
              throw new Error(`Cannot verify unknown board ${provider}:${boardId}`);
            }

            const existing = toBoardRecord(row);
            const verificationStatus = toPrismaVerificationStatus(parsedVerification.status);

            if (verificationStatus === null) {
              throw new Error('Verification status is required for an attempt record');
            }

            await tx.boardVerificationAttempt.create({
              data: {
                id: randomUUID(),
                provider,
                boardId,
                status: verificationStatus,
                checkedAt: new Date(parsedVerification.checkedAt),
                jobCount: parsedVerification.jobCount ?? null,
                failureMessage:
                  parsedVerification.status === 'verified'
                    ? null
                    : verificationFailureMessage(parsedVerification.status),
              },
            });

            const next = applyBoardVerification(existing, parsedVerification, policy);

            if (next === existing) {
              return existing;
            }

            if (parsedVerification.status === 'verified') {
              const sourceKey = `${provider}:${boardId}`;
              const checkedAt = new Date(parsedVerification.checkedAt);

              // Avoid rewriting already-verified source rows on every verification.
              await tx.atsSource.updateMany({
                where: { sourceKey, status: { notIn: ['rejected', 'verified'] } },
                data: { status: 'verified', updatedAt: checkedAt },
              });
              await tx.atsSource.updateMany({
                where: {
                  sourceKey,
                  status: { not: 'rejected' },
                  OR: [{ lastVerifiedAt: null }, { lastVerifiedAt: { lt: checkedAt } }],
                },
                data: { lastVerifiedAt: checkedAt },
              });
            }

            await tx.board.update({
              where,
              data: {
                status: next.status,
                updatedAt: new Date(next.updatedAt),
                lastCheckedAt: new Date(parsedVerification.checkedAt),
                lastVerificationStatus: toPrismaVerificationStatus(next.lastVerificationStatus),
                lastFailureMessage: next.lastFailureMessage ?? null,
                verificationFailures: next.verificationFailures,
                consecutiveNotFound: next.consecutiveNotFound,
                ...(next.lastVerifiedAt === undefined
                  ? {}
                  : { lastVerifiedAt: new Date(next.lastVerifiedAt) }),
                ...(parsedVerification.status !== 'verified' ||
                parsedVerification.jobCount === undefined
                  ? {}
                  : { jobCount: parsedVerification.jobCount }),
              },
            });

            if (existing.status === 'verified' && next.status !== 'verified') {
              await tx.job.updateMany({
                where: { provider, boardId, isActive: true },
                data: { isActive: false },
              });
            }

            const record = next;
            const eventType =
              existing.status !== 'verified' && record.status === 'verified'
                ? 'board.verified'
                : existing.status !== 'inactive' && record.status === 'inactive'
                  ? 'board.deactivated'
                  : undefined;

            if (eventType !== undefined) {
              const eventId = randomUUID();
              const aggregateId = `${provider}:${boardId}`;
              const metadata = {
                id: eventId,
                occurredAt: parsedVerification.checkedAt,
                aggregateId,
              };
              const event =
                eventType === 'board.verified'
                  ? createBoardVerifiedEvent(metadata, record)
                  : createBoardDeactivatedEvent(metadata, record);
              const outbox = createOutboxWrite({
                event,
                dedupeKey: `board:${aggregateId}:${event.type}:${parsedVerification.checkedAt}`,
                createdAt: parsedVerification.checkedAt,
              });

              await tx.outboxEvent.create({
                data: {
                  id: eventId,
                  eventType: outbox.event.type,
                  version: outbox.event.version,
                  aggregateType: outbox.event.aggregate.type,
                  aggregateId,
                  dedupeKey: outbox.dedupeKey,
                  payload: outbox.event as unknown as Prisma.InputJsonValue,
                  occurredAt: new Date(outbox.createdAt),
                },
              });
            }

            return record;
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      {
        context: {
          name: 'board.record_verification',
          processRole: this.options.processRole ?? 'application',
          provider,
          boardId,
        },
        ...(this.options.onTransactionDiagnostic === undefined
          ? {}
          : { onDiagnostic: this.options.onTransactionDiagnostic }),
      },
    );
  }

  async recordSuccessfulSync(
    provider: ATSProvider,
    boardId: string,
    syncedAt: string,
    jobCount: number,
  ): Promise<BoardRecord> {
    if (!Number.isSafeInteger(jobCount) || jobCount < 0 || Number.isNaN(Date.parse(syncedAt))) {
      throw new RangeError('Successful sync metadata is invalid');
    }

    // The stale-run guard and its metadata write must share one serializable snapshot.
    return retrySerializableTransaction(
      () =>
        this.prisma.$transaction(
          async (tx) => {
            const where = { provider_boardId: { provider, boardId } };
            const row = await tx.board.findUnique({ where, include: boardInclude });

            if (row === null) {
              throw new Error(`Cannot record sync for unknown board ${provider}:${boardId}`);
            }

            const existing = toBoardRecord(row);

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
                Date.parse(syncedAt) >= Date.parse(existing.updatedAt)
                  ? syncedAt
                  : existing.updatedAt,
            });

            // Sync owns only these metadata columns; do not rewrite verification or
            // discovery state from a potentially stale snapshot.
            await tx.board.update({
              where,
              data: {
                lastSuccessfulSyncAt: new Date(syncedAt),
                jobCount,
                updatedAt: new Date(next.updatedAt),
              },
            });

            return next;
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      {
        context: {
          name: 'board.record_successful_sync',
          processRole: this.options.processRole ?? 'application',
          provider,
          boardId,
        },
        ...(this.options.onTransactionDiagnostic === undefined
          ? {}
          : { onDiagnostic: this.options.onTransactionDiagnostic }),
      },
    );
  }
}

function canonicalCompanyDomain(website: string | undefined): string | undefined {
  if (website === undefined) {
    return undefined;
  }

  try {
    const hostname = new URL(website).hostname
      .toLowerCase()
      .replace(/^www\./u, '')
      .replace(/\.$/u, '');

    return hostname.length === 0 ? undefined : hostname;
  } catch {
    return undefined;
  }
}

function latestDiscoveryFingerprint(provenance: Prisma.InputJsonObject): string | undefined {
  const latestDiscovery = provenance.latestDiscovery;

  if (
    latestDiscovery === null ||
    typeof latestDiscovery !== 'object' ||
    Array.isArray(latestDiscovery) ||
    !('evidence' in latestDiscovery)
  ) {
    return undefined;
  }

  const evidence = latestDiscovery.evidence;

  if (
    evidence === null ||
    typeof evidence !== 'object' ||
    Array.isArray(evidence) ||
    !('sourceFingerprint' in evidence)
  ) {
    return undefined;
  }

  const fingerprint = evidence.sourceFingerprint;

  return typeof fingerprint === 'string' ? fingerprint : undefined;
}

function latestDiscoveryTimestamp(provenance: Prisma.InputJsonObject): string | undefined {
  const latestDiscovery = provenance.latestDiscovery;

  if (
    latestDiscovery === null ||
    typeof latestDiscovery !== 'object' ||
    Array.isArray(latestDiscovery) ||
    !('discoveredAt' in latestDiscovery)
  ) {
    return undefined;
  }

  const discoveredAt = latestDiscovery.discoveredAt;

  return typeof discoveredAt === 'string' ? discoveredAt : undefined;
}

function toInputJsonObject(value: Record<string, unknown>): Prisma.InputJsonObject {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonObject;
}

function asJsonObject(value: Prisma.JsonValue | undefined): Prisma.InputJsonObject {
  if (value === undefined || value === null || Array.isArray(value) || typeof value !== 'object') {
    return {};
  }

  return value as Prisma.InputJsonObject;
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

function toBoardRecord(row: BoardWithSources): BoardRecord {
  return BoardRecordSchema.parse({
    provider: row.provider,
    boardId: row.boardId,
    providerBoardId: row.providerBoardId,
    ...(row.careerSiteUrl === null ? {} : { careerSiteUrl: row.careerSiteUrl }),
    ...(row.companyName === null ? {} : { companyName: row.companyName }),
    ...(row.companyWebsite === null ? {} : { companyWebsite: row.companyWebsite }),
    source: row.source,
    sourceUrls: row.sourceUrls.map(({ url }) => url),
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.lastCheckedAt === null ? {} : { lastCheckedAt: row.lastCheckedAt.toISOString() }),
    ...(row.lastVerifiedAt === null ? {} : { lastVerifiedAt: row.lastVerifiedAt.toISOString() }),
    ...(row.lastSuccessfulSyncAt === null
      ? {}
      : { lastSuccessfulSyncAt: row.lastSuccessfulSyncAt.toISOString() }),
    ...(row.lastVerificationStatus === null
      ? {}
      : { lastVerificationStatus: toDomainVerificationStatus(row.lastVerificationStatus) }),
    ...(row.lastFailureMessage === null ? {} : { lastFailureMessage: row.lastFailureMessage }),
    verificationFailures: row.verificationFailures,
    consecutiveNotFound: row.consecutiveNotFound,
    ...(row.jobCount === null ? {} : { jobCount: row.jobCount }),
  });
}

function toDomainVerificationStatus(status: PrismaVerificationStatus): BoardVerificationStatus {
  switch (status) {
    case 'not_found':
      return 'not-found';
    case 'authentication_required':
      return 'authentication-required';
    default:
      return status;
  }
}

function fromPrismaVerificationStatus(status: PrismaVerificationStatus): BoardVerificationStatus {
  switch (status) {
    case 'not_found':
      return 'not-found';
    case 'authentication_required':
      return 'authentication-required';
    default:
      return status;
  }
}

function toPrismaVerificationStatus(
  status: BoardVerificationStatus | undefined,
): PrismaVerificationStatus | null {
  switch (status) {
    case 'not-found':
      return 'not_found';
    case 'authentication-required':
      return 'authentication_required';
    case undefined:
      return null;
    default:
      return status;
  }
}
