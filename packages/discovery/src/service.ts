import { AdapterError } from '@relay/adapter-sdk';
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
import { DiscoveryCandidateSchema } from './schemas.ts';
import type { BoardRecord } from './schemas.ts';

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
    const records = new Map<string, BoardRecord>();

    for (const rawUrl of urls) {
      const candidate = parseCareerBoardUrl(rawUrl, metadata);

      if (candidate === undefined) {
        continue;
      }

      const record = await this.registry.upsertCandidate(candidate);

      records.set(createBoardKey(record.provider, record.boardId), record);
    }

    return [...records.values()];
  }

  async importCandidates(candidates: readonly unknown[]): Promise<readonly BoardRecord[]> {
    const records = new Map<string, BoardRecord>();

    for (const candidate of candidates) {
      const parsedCandidate = DiscoveryCandidateSchema.parse(candidate);
      const record = await this.registry.upsertCandidate(parsedCandidate);

      records.set(createBoardKey(record.provider, record.boardId), record);
    }

    return [...records.values()];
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
      boardId: record.boardId,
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
        boardId,
        status: verificationStatusFromError(error),
        checkedAt: new Date().toISOString(),
      };
    }

    return this.registry.recordVerification(
      provider,
      boardId,
      verification,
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
