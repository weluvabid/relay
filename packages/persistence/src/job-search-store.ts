import {
  CountryCodeSchema,
  ISODateTimeSchema,
  normalizeSearchLimit,
  normalizeSearchQuery,
} from '@relay/domain';
import type { JobDraft } from '@relay/domain';
import type { JobSearchFilter, JobSearchPage, StoredJobFilter } from '@relay/ingestion';

import { Prisma } from '../generated/prisma/client.ts';
import type { PrismaClient } from '../generated/prisma/client.ts';
import { toJobDraft } from './job-mappers.ts';
import type { JobRow } from './job-mappers.ts';
import { createSearchCursorCodec, fingerprintSearchInput } from './search-cursor.ts';
import type { SearchCursorCodec, SearchCursorPosition } from './search-cursor.ts';

const SEARCH_TRANSACTION_MAX_WAIT_MS = 5_000;
const SEARCH_TRANSACTION_TIMEOUT_MS = 20_000;

/**
 * Owns read-only job listing and ranked search independently from sync writes.
 * Search transactions remain local to each query so pooled connections cannot
 * leak the transaction-scoped pg_trgm similarity threshold.
 */
export class PostgresJobSearchStore {
  private readonly prisma: PrismaClient;
  private readonly searchCursorSecret: string | undefined;
  private searchCursorCodec: SearchCursorCodec | undefined;

  constructor(prisma: PrismaClient, options: { readonly searchCursorSecret?: string } = {}) {
    this.prisma = prisma;
    this.searchCursorSecret = options.searchCursorSecret ?? process.env.RELAY_SEARCH_CURSOR_SECRET;
  }

  async searchJobs(filter: JobSearchFilter): Promise<readonly JobDraft[]> {
    const page = await this.runSearchJobsPage(filter, false);

    return page.jobs;
  }

  searchJobsPage(filter: JobSearchFilter): Promise<JobSearchPage> {
    return this.runSearchJobsPage(filter, true);
  }

  private async runSearchJobsPage(
    filter: JobSearchFilter,
    includeNextCursor: boolean,
  ): Promise<JobSearchPage> {
    const query = normalizeSearchQuery(filter.query);
    const limit = normalizeSearchLimit(filter.limit);
    const fingerprint = fingerprintSearchInput({
      query,
      provider: filter.provider,
      boardId: filter.boardId,
      employmentTypes:
        filter.employmentTypes === undefined ? undefined : [...filter.employmentTypes].sort(),
      countryCodes: normalizeCountryCodes(filter.countryCodes)?.slice().sort(),
      workplaceTypes:
        filter.workplaceTypes === undefined ? undefined : [...filter.workplaceTypes].sort(),
      publishedAfter:
        filter.publishedAfter === undefined
          ? undefined
          : parseSearchDate(filter.publishedAfter, 'publishedAfter').toISOString(),
      publishedBefore:
        filter.publishedBefore === undefined
          ? undefined
          : parseSearchDate(filter.publishedBefore, 'publishedBefore').toISOString(),
      limit,
    });
    const cursorPosition =
      filter.cursor === undefined
        ? undefined
        : this.getSearchCursorCodec().decode(filter.cursor, fingerprint);
    const countryCodes = normalizeCountryCodes(filter.countryCodes);
    const predicates: Prisma.Sql[] = [];

    if (filter.provider !== undefined) {
      predicates.push(Prisma.sql`j.provider = ${filter.provider}::ats_provider`);
    }

    if (filter.boardId !== undefined) {
      predicates.push(Prisma.sql`j.board_id = ${filter.boardId}`);
    }

    if (filter.employmentTypes !== undefined) {
      if (filter.employmentTypes.length === 0) {
        return { jobs: [] };
      }

      predicates.push(
        Prisma.sql`j.employment_type IN (${Prisma.join(
          filter.employmentTypes.map((value) => Prisma.sql`${value}::employment_type`),
        )})`,
      );
    }

    if (countryCodes !== undefined) {
      if (countryCodes.length === 0) {
        return { jobs: [] };
      }

      predicates.push(
        Prisma.sql`(${Prisma.join(
          countryCodes.map(
            (countryCode) => Prisma.sql`j.locations @> ${JSON.stringify([{ countryCode }])}::jsonb`,
          ),
          ' OR ',
        )})`,
      );
    }

    if (filter.workplaceTypes !== undefined) {
      if (filter.workplaceTypes.length === 0) {
        return { jobs: [] };
      }

      predicates.push(
        Prisma.sql`(${Prisma.join(
          filter.workplaceTypes.map(
            (workplaceType) =>
              Prisma.sql`j.locations @> ${JSON.stringify([{ workplaceType }])}::jsonb`,
          ),
          ' OR ',
        )})`,
      );
    }

    if (filter.publishedAfter !== undefined) {
      const publishedAfter = parseSearchDate(filter.publishedAfter, 'publishedAfter');

      predicates.push(Prisma.sql`j.published_at >= ${publishedAfter}`);
    }

    if (filter.publishedBefore !== undefined) {
      const publishedBefore = parseSearchDate(filter.publishedBefore, 'publishedBefore');

      predicates.push(Prisma.sql`j.published_at <= ${publishedBefore}`);
    }

    const structuredFilters =
      predicates.length === 0 ? Prisma.empty : Prisma.sql`AND ${Prisma.join(predicates, ' AND ')}`;
    const cursorPredicate =
      cursorPosition === undefined ? Prisma.empty : buildSearchCursorPredicate(cursorPosition);

    const rows = await this.prisma.$transaction(
      async (tx) => {
        // The trigram threshold is transaction-local so concurrent searches on
        // pooled connections cannot leak ranking behaviour into other requests.
        await tx.$queryRaw`SELECT set_config('pg_trgm.similarity_threshold', '0.25', true)`;

        return tx.$queryRaw<(JobRow & { readonly score: number })[]>(Prisma.sql`
        WITH search_query AS MATERIALIZED (
          SELECT websearch_to_tsquery('simple'::regconfig, ${query}) AS tsquery
        ),
        -- Keep candidates inline so PostgreSQL can apply the outer keyset
        -- predicate without materializing every ranked match on each page.
        candidates AS (
          SELECT
            j.provider,
            j.board_id AS "boardId",
            j.external_id AS "externalId",
            j.canonical_url AS "canonicalUrl",
            j.title,
            j.description,
            j.department,
            j.team,
            j.employment_type AS "employmentType",
            j.locations,
            j.compensation,
            j.published_at AS "publishedAt",
            j.provider_updated_at AS "updatedAt",
            j.application_url AS "applicationUrl",
            (
              CASE
                WHEN lower(j.title) = lower(${query}) THEN 16.0
                WHEN strpos(lower(j.title), lower(${query})) > 0 THEN 12.0
                WHEN to_tsvector('simple'::regconfig, coalesce(j.title, ''))
                  @@ search_query.tsquery THEN 8.0
                ELSE 0.0
              END
              -- Rank title evidence independently so repeated description terms
              -- cannot outweigh a direct title match.
              + ts_rank_cd(
                  setweight(
                    to_tsvector('simple'::regconfig, coalesce(j.title, '')),
                    'A'
                  ),
                  search_query.tsquery,
                  32
                ) * 4.0
              -- Keep description/department/team discovery useful, but distinctly
              -- below a title match even when the description repeats query terms.
              + ts_rank_cd(j.search_document, search_query.tsquery, 32) * 0.25
              + CASE
                  -- Whole-string trigram matching is too permissive for multi-word
                  -- titles (e.g. "software engineer" matching "hardware engineer").
                  WHEN numnode(search_query.tsquery) = 1 AND j.title % ${query}
                    THEN similarity(j.title, ${query}) * 1.0
                  ELSE 0.0
                END
              + CASE
                  WHEN b.company_name IS NOT NULL AND b.company_name % ${query}
                    THEN similarity(b.company_name, ${query}) * 0.5
                  ELSE 0.0
                END
            )::double precision AS score
          FROM jobs j
          INNER JOIN boards b
            ON b.provider = j.provider AND b.board_id = j.board_id
          CROSS JOIN search_query
          WHERE j.is_active = TRUE
            AND b.status = 'verified'::board_status
            AND (
              j.search_document @@ search_query.tsquery
              OR (
                numnode(search_query.tsquery) = 1
                AND j.title % ${query}
              )
              OR (b.company_name IS NOT NULL AND b.company_name % ${query})
            )
          ${structuredFilters}
        )
        SELECT
          "provider",
          "boardId",
          "externalId",
          "canonicalUrl",
          "title",
          "description",
          "department",
          "team",
          "employmentType",
          "locations",
          "compensation",
          "publishedAt",
          "updatedAt",
          "applicationUrl",
          score
        FROM candidates
        ${cursorPosition === undefined ? Prisma.empty : Prisma.sql`WHERE ${cursorPredicate}`}
        ORDER BY
          score DESC,
          "publishedAt" DESC NULLS LAST,
          "provider" ASC,
          "boardId" ASC,
          "externalId" ASC
        LIMIT ${limit + 1}
      `);
      },
      {
        maxWait: SEARCH_TRANSACTION_MAX_WAIT_MS,
        timeout: SEARCH_TRANSACTION_TIMEOUT_MS,
      },
    );

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const jobs = pageRows.map(toJobDraft);

    if (!hasMore || !includeNextCursor) {
      return { jobs };
    }

    const last = pageRows.at(-1);

    if (last === undefined) {
      return { jobs };
    }

    const position: SearchCursorPosition = {
      score: last.score,
      publishedAt: last.publishedAt?.toISOString() ?? null,
      provider: last.provider,
      boardId: last.boardId,
      externalId: last.externalId,
    };

    return {
      jobs,
      nextCursor: this.getSearchCursorCodec().encode(fingerprint, position),
    };
  }

  private getSearchCursorCodec(): SearchCursorCodec {
    if (this.searchCursorCodec !== undefined) {
      return this.searchCursorCodec;
    }

    if (this.searchCursorSecret === undefined || this.searchCursorSecret.trim().length === 0) {
      throw new Error('RELAY_SEARCH_CURSOR_SECRET must be configured for paginated job search');
    }

    this.searchCursorCodec = createSearchCursorCodec(this.searchCursorSecret);

    return this.searchCursorCodec;
  }

  async listJobs(filter: StoredJobFilter = {}): Promise<readonly JobDraft[]> {
    const jobs = await this.prisma.job.findMany({
      where: {
        isActive: true,
        board: { is: { status: 'verified' } },
        ...(filter.provider === undefined ? {} : { provider: filter.provider }),
        ...(filter.boardId === undefined ? {} : { boardId: filter.boardId }),
      },
      orderBy: [{ provider: 'asc' }, { boardId: 'asc' }, { externalId: 'asc' }],
      ...(filter.offset === undefined ? {} : { skip: filter.offset }),
      ...(filter.limit === undefined ? {} : { take: filter.limit }),
    });

    return jobs.map(toJobDraft);
  }
}

function buildSearchCursorPredicate(position: SearchCursorPosition): Prisma.Sql {
  const score = position.score;
  const provider = position.provider;
  const boardId = position.boardId;
  const externalId = position.externalId;
  const identityAfter = Prisma.sql`
    (
      "provider" > ${provider}::ats_provider
      OR (
        "provider" = ${provider}::ats_provider
        AND (
          "boardId" > ${boardId}
          OR ("boardId" = ${boardId} AND "externalId" > ${externalId})
        )
      )
    )
  `;

  if (position.publishedAt === null) {
    return Prisma.sql`
      score < ${score}
      OR (
        score = ${score}
        AND "publishedAt" IS NULL
        AND ${identityAfter}
      )
    `;
  }

  const publishedAt = new Date(position.publishedAt);

  return Prisma.sql`
    score < ${score}
    OR (
      score = ${score}
      AND (
        "publishedAt" < ${publishedAt}
        OR "publishedAt" IS NULL
        OR ("publishedAt" = ${publishedAt} AND ${identityAfter})
      )
    )
  `;
}

function parseSearchDate(value: string, field: string): Date {
  const parsedValue = ISODateTimeSchema.safeParse(value);

  if (!parsedValue.success) {
    throw new RangeError(`${field} must be a valid ISO timestamp with an explicit offset`);
  }

  return new Date(parsedValue.data);
}

function normalizeCountryCodes(values: readonly string[] | undefined): string[] | undefined {
  if (values === undefined) {
    return undefined;
  }

  return values.map((value) => {
    const parsed = CountryCodeSchema.safeParse(value);

    if (!parsed.success) {
      throw new RangeError('Country codes must be valid ISO 3166-1 Alpha-2 values');
    }

    return parsed.data;
  });
}
