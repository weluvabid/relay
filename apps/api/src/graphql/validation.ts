import { GraphQLError } from 'graphql';
import { HttpUrlSchema, NonBlankStringSchema } from '@relay/domain';
import type { ATSProvider } from '@relay/domain';
import type { DiscoveryCandidate, DiscoveryMetadata } from '@relay/discovery';
import { WebhookSubscriptionInputSchema, WebhookSubscriptionUpdateSchema } from '@relay/events';

import { isNullish } from '../shared/index.ts';

export interface DiscoveryMetadataInput {
  readonly companyName?: string | null;
  readonly companyWebsite?: string | null;
}

export interface DiscoveryCandidateInput {
  readonly provider: ATSProvider;
  readonly boardId: string;
  readonly sourceUrl: string;
  readonly careerSiteUrl?: string | null;
  readonly companyName?: string | null;
  readonly companyWebsite?: string | null;
  readonly source: 'manual' | 'seed' | 'crawl' | 'import';
  readonly discoveredAt: string;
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
    sourceUrl: candidate.sourceUrl,
    ...(isNullish(candidate.careerSiteUrl) ? {} : { careerSiteUrl: candidate.careerSiteUrl }),
    ...(isNullish(candidate.companyName) ? {} : { companyName: candidate.companyName }),
    ...(isNullish(candidate.companyWebsite) ? {} : { companyWebsite: candidate.companyWebsite }),
    source: candidate.source,
    discoveredAt: candidate.discoveredAt,
  };
}

export function normalizeLimit(value?: number | null): number {
  if (isNullish(value)) {
    return 50;
  }

  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new GraphQLError('limit must be an integer between 1 and 100', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }

  return value;
}

export function normalizeOffset(value?: number | null): number {
  if (isNullish(value)) {
    return 0;
  }

  if (!Number.isInteger(value) || value < 0 || value > 1_000_000) {
    throw new GraphQLError('offset must be a non-negative integer no greater than 1000000', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }

  return value;
}
