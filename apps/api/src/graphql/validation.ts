import { GraphQLError } from 'graphql';
import { HttpUrlSchema, NonBlankStringSchema } from '@relay/domain';
import type { ATSProvider } from '@relay/domain';
import type { DiscoveryCandidate, DiscoveryMetadata } from '@relay/discovery';
import { WebhookSubscriptionInputSchema, WebhookSubscriptionUpdateSchema } from '@relay/events';

import { JobSearchQuerySchema } from '../schemas.ts';

import {
  isNullish,
  MAX_PAGE_OFFSET,
  MAX_PAGE_SIZE,
  normalizePageLimit,
  normalizePageOffset,
} from '../shared/index.ts';

export interface DiscoveryMetadataInput {
  readonly companyName?: string | null;
  readonly companyWebsite?: string | null;
}

export interface DiscoveryCandidateInput {
  readonly provider: ATSProvider;
  readonly boardId: string;
  readonly providerBoardId?: string | null;
  readonly sourceUrl: string;
  readonly careerSiteUrl?: string | null;
  readonly companyName?: string | null;
  readonly companyWebsite?: string | null;
  readonly source: 'manual' | 'seed' | 'crawl' | 'import';
  readonly discoveredAt: string;
}

export function validateJobSearchInput(input: unknown) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new GraphQLError('Search input must be an object', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }

  const normalizedInput = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== null),
  );
  const result = JobSearchQuerySchema.safeParse(normalizedInput);

  if (!result.success) {
    throw new GraphQLError('Search input is invalid', {
      extensions: {
        code: 'BAD_USER_INPUT',
        issues: result.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
    });
  }

  return result.data;
}

export function validateWebhookInput(input: unknown) {
  const result = WebhookSubscriptionInputSchema.safeParse(input);

  if (!result.success) {
    throw new GraphQLError('Webhook subscription input is invalid', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }

  return result.data;
}

export function validateWebhookUpdate(input: unknown) {
  const result = WebhookSubscriptionUpdateSchema.safeParse(input);

  if (!result.success) {
    throw new GraphQLError('Webhook subscription update is invalid', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }

  return result.data;
}

export function assertBatchSize(size: number, field: string): void {
  if (size < 1 || size > 250) {
    throw new GraphQLError(`${field} must contain between 1 and 250 items`, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
}

export function normalizeLimit(value?: number | null): number {
  try {
    return normalizePageLimit(value);
  } catch {
    throw new GraphQLError(`limit must be an integer between 1 and ${MAX_PAGE_SIZE}`, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
}

export function normalizeOffset(value?: number | null): number {
  try {
    return normalizePageOffset(value);
  } catch {
    throw new GraphQLError(`offset must be an integer between 0 and ${MAX_PAGE_OFFSET}`, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
}

export function normalizeMetadata(metadata?: DiscoveryMetadataInput | null): DiscoveryMetadata {
  if (isNullish(metadata)) {
    return {};
  }

  return {
    ...(isNullish(metadata.companyName)
      ? {}
      : { companyName: validateNonBlankString(metadata.companyName, 'companyName') }),
    ...(isNullish(metadata.companyWebsite)
      ? {}
      : { companyWebsite: validateHttpUrl(metadata.companyWebsite) }),
  };
}

export function validateHttpUrl(value: string): string {
  const result = HttpUrlSchema.safeParse(value);

  if (!result.success) {
    throw new GraphQLError('A valid HTTP URL is required', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }

  return result.data;
}

export function validateNonBlankString(value: string, field: string): string {
  const result = NonBlankStringSchema.safeParse(value);

  if (!result.success) {
    throw new GraphQLError(`${field} must not be blank`, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }

  return result.data;
}

export function normalizeCandidate(candidate: DiscoveryCandidateInput): DiscoveryCandidate {
  return {
    provider: candidate.provider,
    boardId: candidate.boardId,
    ...(isNullish(candidate.providerBoardId) ? {} : { providerBoardId: candidate.providerBoardId }),
    sourceUrl: candidate.sourceUrl,
    ...(isNullish(candidate.careerSiteUrl) ? {} : { careerSiteUrl: candidate.careerSiteUrl }),
    ...(isNullish(candidate.companyName) ? {} : { companyName: candidate.companyName }),
    ...(isNullish(candidate.companyWebsite) ? {} : { companyWebsite: candidate.companyWebsite }),
    source: candidate.source,
    discoveredAt: candidate.discoveredAt,
  };
}
