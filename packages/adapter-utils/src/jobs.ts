import { AdapterError, AdapterPageSchema } from '@relay/adapter-sdk';
import type { AdapterPage, BoardConfig } from '@relay/adapter-sdk';
import { JobDraftSchema } from '@relay/domain';
import type {
  ATSProvider,
  Compensation,
  EmploymentType,
  JobDraft,
  JobLocation,
} from '@relay/domain';

import { dedupeLocations } from './normalization.ts';

export function createAdapterPage(
  provider: ATSProvider,
  board: BoardConfig,
  currentCursor: string | undefined,
  page: AdapterPage,
): AdapterPage {
  let parsed: AdapterPage;

  try {
    parsed = AdapterPageSchema.parse(page);
  } catch (cause) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Adapter returned a page outside the canonical adapter contract',
      { cause },
    );
  }

  const externalIds = new Set<string>();

  for (const job of parsed.jobs) {
    if (job.source.provider !== provider || job.source.boardId !== board.boardId) {
      throw new AdapterError(
        provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Adapter returned a job belonging to a different provider or board',
      );
    }

    if (externalIds.has(job.source.externalId)) {
      throw new AdapterError(
        provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        `Adapter returned duplicate external ID ${job.source.externalId} within one page`,
      );
    }

    externalIds.add(job.source.externalId);
  }

  if (parsed.nextCursor !== undefined && parsed.nextCursor === currentCursor) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Adapter pagination cursor did not advance',
    );
  }

  return parsed;
}

export function createJobDraft(
  provider: ATSProvider,
  boardId: string,
  input: {
    readonly externalId: string;
    readonly canonicalUrl: string;
    readonly applicationUrl: string;
    readonly title: string;
    readonly description?: string | undefined;
    readonly department?: string | undefined;
    readonly team?: string | undefined;
    readonly employmentType?: EmploymentType | undefined;
    readonly locations?: readonly JobLocation[] | undefined;
    readonly compensation?: Compensation | undefined;
    readonly publishedAt?: string | undefined;
    readonly updatedAt?: string | undefined;
  },
): JobDraft {
  const candidate: Record<string, unknown> = {
    source: {
      provider,
      boardId,
      externalId: input.externalId.trim(),
      canonicalUrl: input.canonicalUrl,
    },
    title: input.title.trim(),
    employmentType: input.employmentType ?? 'UNKNOWN',
    locations: dedupeLocations(input.locations ?? []),
    applicationUrl: input.applicationUrl,
  };

  if (input.description !== undefined) {
    candidate.description = input.description;
  }

  if (input.department !== undefined) {
    candidate.department = input.department;
  }

  if (input.team !== undefined) {
    candidate.team = input.team;
  }

  if (input.compensation !== undefined) {
    candidate.compensation = input.compensation;
  }

  if (input.publishedAt !== undefined) {
    candidate.publishedAt = input.publishedAt;
  }

  if (input.updatedAt !== undefined) {
    candidate.updatedAt = input.updatedAt;
  }

  const parsed = JobDraftSchema.safeParse(candidate);

  if (!parsed.success) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Provider job could not be normalized to the canonical job contract',
      { cause: parsed.error },
    );
  }

  return parsed.data;
}
