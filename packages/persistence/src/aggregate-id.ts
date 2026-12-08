import type { ATSProvider } from '@relay/domain';

/**
 * Build an unambiguous outbox aggregate identity for a job.
 * The compact colon-delimited form is retained for ordinary provider IDs;
 * tuple encoding is used whenever a component contains the delimiter.
 */
export function jobAggregateId(provider: ATSProvider, boardId: string, externalId: string): string {
  if (!boardId.includes(':') && !externalId.includes(':')) {
    return `${provider}:${boardId}:${externalId}`;
  }

  return JSON.stringify([provider, boardId, externalId]);
}
