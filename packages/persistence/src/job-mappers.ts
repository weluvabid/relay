import { JobDraftSchema } from '@relay/domain';
import type { JobDraft } from '@relay/domain';

import type { Prisma } from '../generated/prisma/client.ts';

export type JobRow = Prisma.JobGetPayload<{
  select: {
    provider: true;
    boardId: true;
    externalId: true;
    canonicalUrl: true;
    title: true;
    description: true;
    department: true;
    team: true;
    employmentType: true;
    locations: true;
    compensation: true;
    publishedAt: true;
    updatedAt: true;
    applicationUrl: true;
  };
}>;

export function toJobDraft(row: JobRow): JobDraft {
  return JobDraftSchema.parse({
    source: {
      provider: row.provider,
      boardId: row.boardId,
      externalId: row.externalId,
      canonicalUrl: row.canonicalUrl,
    },
    title: row.title,
    ...(row.description === null ? {} : { description: row.description }),
    ...(row.department === null ? {} : { department: row.department }),
    ...(row.team === null ? {} : { team: row.team }),
    employmentType: row.employmentType,
    locations: row.locations,
    ...(row.compensation === null ? {} : { compensation: row.compensation }),
    ...(row.publishedAt === null ? {} : { publishedAt: row.publishedAt.toISOString() }),
    ...(row.updatedAt === null ? {} : { updatedAt: row.updatedAt.toISOString() }),
    applicationUrl: row.applicationUrl,
  });
}
