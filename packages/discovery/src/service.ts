import { AdapterError } from '@relay/adapter-sdk';
import { mapWithConcurrency } from '@relay/async';
import type {
  ATSAdapter,
  AdapterExecutionContext,
  BoardInput,
  BoardVerification,
} from '@relay/adapter-sdk';
import type { ATSProvider } from '@relay/domain';

import { DEFAULT_VERIFICATION_POLICY, createBoardKey } from './registry.ts';
import type { BoardRegistry, VerificationPolicy } from './registry.ts';
import { parseCareerBoardUrl } from './url-parser.ts';
import type { DiscoveryMetadata } from './url-parser.ts';
import { normalizeDiscoveryCandidate } from './schemas.ts';
import type { BoardRecord, DiscoveryCandidate } from './schemas.ts';

export class BoardDiscoveryService {
  private readonly registry: BoardRegistry;
  private readonly verificationPolicy: VerificationPolicy;

  constructor(
    registry: BoardRegistry,
    verificationPolicy: VerificationPolicy = DEFAULT_VERIFICATION_POLICY,
  ) {
    this.registry = registry;
    this.verificationPolicy = verificationPolicy;
  }

  async discoverUrl(
    rawUrl: string,
    metadata: DiscoveryMetadata = {},
  ): Promise<BoardRecord | undefined> {
    const candidate = parseCareerBoardUrl(rawUrl, metadata);

    if (candidate === undefined) {
      return undefined;
    }

    return this.registry.upsertCandidate(candidate);
  }

  async discoverMany(
    urls: readonly string[],
    metadata: DiscoveryMetadata = {},
  ): Promise<readonly BoardRecord[]> {
    const candidates = urls.flatMap((rawUrl) => {
      const candidate = parseCareerBoardUrl(rawUrl, metadata);

      return candidate === undefined ? [] : [candidate];
    });

    return this.persistCandidates(candidates);
  }

  async importCandidates(candidates: readonly unknown[]): Promise<readonly BoardRecord[]> {
    const parsedCandidates = candidates.map(normalizeDiscoveryCandidate);

    return this.persistCandidates(parsedCandidates);
  }

  private async persistCandidates(
    candidates: readonly DiscoveryCandidate[],
  ): Promise<readonly BoardRecord[]> {
    const grouped = new Map<string, DiscoveryCandidate[]>();

    for (const candidate of candidates) {
      const key = createBoardKey(candidate.provider, candidate.boardId);
      const group = grouped.get(key) ?? [];

      group.push(candidate);
      grouped.set(key, group);
    }

    return mapWithConcurrency([...grouped.values()], 8, async (group) => {
      let record: BoardRecord | undefined;

      // Keep same-source writes ordered so concurrent discoveries cannot lose URLs
      // or race their source-catalog upserts.
      for (const candidate of group) {
        record = await this.registry.upsertCandidate(candidate);
      }

      if (record === undefined) {
        throw new Error('Discovery candidate group unexpectedly contained no records');
      }

      return record;
    });
  }

  async verifyBoard(
    provider: ATSProvider,
    boardId: string,
    adapter: ATSAdapter,
    context: AdapterExecutionContext,
  ): Promise<BoardRecord> {
    if (adapter.provider !== provider) {
      throw new AdapterError(
        provider,
        'verify-board',
        'UNSUPPORTED_OPERATION',
        'The supplied adapter does not match the requested provider',
      );
    }

    const record = await this.registry.get(provider, boardId);

    if (record === undefined) {
      throw new Error(`Unknown board ${createBoardKey(provider, boardId)}`);
    }

    const input: BoardInput = {
      boardId: record.providerBoardId,
      ...(record.companyName === undefined ? {} : { companyName: record.companyName }),
      ...(record.careerSiteUrl === undefined ? {} : { careerSiteUrl: record.careerSiteUrl }),
    };

    let verification: BoardVerification;

    try {
      verification = await adapter.verifyBoard(input, context);
    } catch (error) {
      if (
        !(error instanceof AdapterError) ||
        error.code === 'ABORTED' ||
        error.provider !== provider
      ) {
        throw error;
      }

      verification = {
        provider,
        boardId: record.providerBoardId,
        status: verificationStatusFromError(error),
        checkedAt: new Date().toISOString(),
      };
    }

    if (verification.provider !== provider || verification.boardId !== record.providerBoardId) {
      throw new AdapterError(
        provider,
        'verify-board',
        'INVALID_RESPONSE',
        'Adapter verification result does not match the provider-native board identity',
      );
    }

    return this.registry.recordVerification(
      provider,
      boardId,
      { ...verification, boardId: record.boardId },
      this.verificationPolicy,
    );
  }
}

function verificationStatusFromError(error: AdapterError): BoardVerification['status'] {
  switch (error.code) {
    case 'BOARD_NOT_FOUND':
      return 'not-found';
    case 'AUTH_REQUIRED':
      return 'authentication-required';
    case 'UNSUPPORTED_OPERATION':
      return 'unsupported';
    default:
      return 'unavailable';
  }
}
