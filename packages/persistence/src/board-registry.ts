import { randomUUID } from 'node:crypto';

import { BoardVerificationSchema } from '@relay/adapter-sdk';
import type { BoardVerification, BoardVerificationStatus } from '@relay/adapter-sdk';
import {
  BoardRecordSchema,
  DiscoveryCandidateSchema,
  applyBoardVerification,
} from '@relay/discovery';
import type {
  BoardRecord,
  BoardRegistry,
  BoardRegistryFilter,
  BoardStatus,
  DiscoveryCandidate,
  VerificationPolicy,
} from '@relay/discovery';
import type { ATSProvider } from '@relay/domain';
import {
  createBoardDeactivatedEvent,
  createBoardVerifiedEvent,
  createOutboxWrite,
} from '@relay/events';

import { Prisma } from '../generated/prisma/client.ts';
import type { PrismaClient } from '../generated/prisma/client.ts';

const boardInclude = {
  sourceUrls: {
    orderBy: [{ createdAt: 'asc' as const }, { url: 'asc' as const }],
  },
} satisfies Prisma.BoardInclude;

type BoardWithSources = Prisma.BoardGetPayload<{ include: typeof boardInclude }>;
type PrismaVerificationStatus =
  'verified' | 'not_found' | 'authentication_required' | 'unsupported' | 'unavailable';

export class PostgresBoardRegistry implements BoardRegistry {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async upsertCandidate(candidate: DiscoveryCandidate): Promise<BoardRecord> {
    const parsed = DiscoveryCandidateSchema.parse(candidate);
    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      const where = {
        provider_boardId: { provider: parsed.provider, boardId: parsed.boardId },
      };
      const existing = await tx.board.findUnique({ where });
      const status: BoardStatus =
        existing?.status === 'inactive' ? 'candidate' : (existing?.status ?? 'candidate');

      await tx.board.upsert({
        where,
        create: {
          provider: parsed.provider,
          boardId: parsed.boardId,
          careerSiteUrl: parsed.careerSiteUrl ?? null,
          companyName: parsed.companyName ?? null,
          companyWebsite: parsed.companyWebsite ?? null,
          source: parsed.source,
          status,
          createdAt: new Date(parsed.discoveredAt),
          updatedAt: now,
          verificationFailures: existing?.verificationFailures ?? 0,
          consecutiveNotFound:
            existing?.status === 'inactive' ? 0 : (existing?.consecutiveNotFound ?? 0),
        },
        update: {
          careerSiteUrl: parsed.careerSiteUrl ?? existing?.careerSiteUrl ?? null,
          companyName: parsed.companyName ?? existing?.companyName ?? null,
          companyWebsite: parsed.companyWebsite ?? existing?.companyWebsite ?? null,
          status,
          consecutiveNotFound:
            existing?.status === 'inactive' ? 0 : (existing?.consecutiveNotFound ?? 0),
          updatedAt: now,
        },
      });

      await tx.boardSourceUrl.createMany({
        data: [{ provider: parsed.provider, boardId: parsed.boardId, url: parsed.sourceUrl }],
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
      orderBy: [{ updatedAt: 'desc' }, { provider: 'asc' }, { boardId: 'asc' }],
      ...(filter.offset === undefined ? {} : { skip: filter.offset }),
      ...(filter.limit === undefined ? {} : { take: filter.limit }),
    });

    return records.map(toBoardRecord);
  }

  async recordVerification(
    provider: ATSProvider,
    boardId: string,
    verification: BoardVerification,
    policy?: VerificationPolicy,
  ): Promise<BoardRecord> {
    const parsedVerification = BoardVerificationSchema.parse(verification);

    return this.prisma.$transaction(
      async (tx) => {
        const where = { provider_boardId: { provider, boardId } };
        const row = await tx.board.findUnique({ where, include: boardInclude });

        if (row === null) {
          throw new Error(`Cannot verify unknown board ${provider}:${boardId}`);
        }

        const existing = toBoardRecord(row);
        const next = applyBoardVerification(existing, parsedVerification, policy);

        if (next === existing) {
          return existing;
        }

        await tx.board.update({ where, data: boardRecordUpdate(next) });

        if (existing.status === 'verified' && next.status !== 'verified') {
          await tx.job.updateMany({
            where: { provider, boardId, isActive: true },
            data: { isActive: false },
          });
        }

        const updated = await tx.board.findUnique({ where, include: boardInclude });

        if (updated === null) {
          throw new Error(`Board disappeared during verification: ${provider}:${boardId}`);
        }

        const record = toBoardRecord(updated);
        const eventType =
          existing.status !== 'verified' && record.status === 'verified'
            ? 'board.verified'
            : existing.status !== 'inactive' && record.status === 'inactive'
              ? 'board.deactivated'
              : undefined;

        if (eventType !== undefined) {
          const eventId = randomUUID();
          const aggregateId = `${provider}:${boardId}`;
          const metadata = { id: eventId, occurredAt: parsedVerification.checkedAt, aggregateId };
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

    return this.prisma.$transaction(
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
            Date.parse(syncedAt) >= Date.parse(existing.updatedAt) ? syncedAt : existing.updatedAt,
        });

        await tx.board.update({ where, data: boardRecordUpdate(next) });
        const updated = await tx.board.findUnique({ where, include: boardInclude });

        if (updated === null) {
          throw new Error(`Board disappeared while recording sync: ${provider}:${boardId}`);
        }

        return toBoardRecord(updated);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }
}

function boardRecordUpdate(record: BoardRecord): Prisma.BoardUpdateInput {
  return {
    careerSiteUrl: record.careerSiteUrl ?? null,
    companyName: record.companyName ?? null,
    companyWebsite: record.companyWebsite ?? null,
    source: record.source,
    status: record.status,
    updatedAt: new Date(record.updatedAt),
    lastCheckedAt: record.lastCheckedAt === undefined ? null : new Date(record.lastCheckedAt),
    lastVerifiedAt: record.lastVerifiedAt === undefined ? null : new Date(record.lastVerifiedAt),
    lastSuccessfulSyncAt:
      record.lastSuccessfulSyncAt === undefined ? null : new Date(record.lastSuccessfulSyncAt),
    lastVerificationStatus: toPrismaVerificationStatus(record.lastVerificationStatus),
    lastFailureMessage: record.lastFailureMessage ?? null,
    verificationFailures: record.verificationFailures,
    consecutiveNotFound: record.consecutiveNotFound,
    jobCount: record.jobCount ?? null,
  };
}

function toBoardRecord(row: BoardWithSources): BoardRecord {
  return BoardRecordSchema.parse({
    provider: row.provider,
    boardId: row.boardId,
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
