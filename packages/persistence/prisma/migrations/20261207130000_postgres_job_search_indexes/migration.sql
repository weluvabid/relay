-- PostgreSQL-native search foundation. All indexes are maintained atomically
-- with the underlying job/board writes; no application indexing worker needed.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Weighted document: title dominates, department/team provide useful context,
-- and long descriptions contribute at a lower weight.
ALTER TABLE "jobs"
  ADD COLUMN "search_document" tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('simple'::regconfig, coalesce("title", '')), 'A') ||
    setweight(
      to_tsvector(
        'simple'::regconfig,
        coalesce("department", '') || ' ' || coalesce("team", '')
      ),
      'B'
    ) ||
    setweight(to_tsvector('simple'::regconfig, coalesce("description", '')), 'C')
  ) STORED;

CREATE INDEX "jobs_search_document_gin_idx"
  ON "jobs" USING GIN ("search_document");

-- Trigram matching is deliberately limited to short, user-facing identity
-- fields. Descriptions remain full-text only to avoid broad fuzzy scans.
CREATE INDEX "jobs_title_trgm_gin_idx"
  ON "jobs" USING GIN ("title" gin_trgm_ops);

CREATE INDEX "boards_company_name_trgm_gin_idx"
  ON "boards" USING GIN ("company_name" gin_trgm_ops)
  WHERE "company_name" IS NOT NULL;

-- Exact company/source filters and common structured job filters.
CREATE INDEX "boards_company_name_idx"
  ON "boards" ("company_name")
  WHERE "company_name" IS NOT NULL;

CREATE INDEX "boards_source_idx"
  ON "boards" ("source");

CREATE INDEX "jobs_employment_type_idx"
  ON "jobs" ("employment_type");

CREATE INDEX "jobs_published_at_idx"
  ON "jobs" ("published_at" DESC)
  WHERE "published_at" IS NOT NULL;

-- Locations are canonical JSON arrays. GIN supports bounded JSONB containment
-- predicates for country/workplace filters without prematurely normalizing the
-- storage model into a separate relation.
CREATE INDEX "jobs_locations_gin_idx"
  ON "jobs" USING GIN ("locations" jsonb_path_ops);
