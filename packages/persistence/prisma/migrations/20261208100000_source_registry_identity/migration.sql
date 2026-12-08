-- Preserve the provider-native identifier separately from Relay's canonical identity.
ALTER TABLE "boards" ADD COLUMN "provider_board_id" TEXT;
UPDATE "boards" SET "provider_board_id" = "board_id";

-- Workday site identifiers are only unique within a tenant. Scope the Relay identity
-- by the tenant hostname while retaining the exact, case-sensitive provider site ID.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "boards" AS legacy
    JOIN "boards" AS collision
      ON collision."provider" = legacy."provider"
     AND collision."board_id" =
       'workday~' || lower(substring(lower(legacy."career_site_url") FROM '^https://([^.]+)\.')) || '~' ||
       legacy."provider_board_id"
     AND collision."board_id" <> legacy."board_id"
    WHERE legacy."provider" = 'workday'
      AND lower(legacy."career_site_url") ~ '^https://[^.]+\.wd[0-9]+\.myworkdayjobs\.com(/|$)'
  ) THEN
    RAISE EXCEPTION 'Workday canonical board ID collision; resolve duplicate legacy board records before migrating';
  END IF;
END $$;

-- Keep events that have not been dispatched aligned with the migrated identity.
-- Dispatched events remain immutable historical records.
WITH workday_identity AS (
  SELECT
    "board_id" AS old_board_id,
    'workday:' || "board_id" AS old_aggregate_id,
    'workday~' || lower(substring(lower("career_site_url") FROM '^https://([^.]+)\.')) || '~' ||
      "provider_board_id" AS new_board_id
  FROM "boards"
  WHERE "provider" = 'workday'
    AND lower("career_site_url") ~ '^https://[^.]+\.wd[0-9]+\.myworkdayjobs\.com(/|$)'
), event_rewrites AS (
  SELECT
    event."id",
    event."aggregate_id",
    event."dedupe_key",
    event."payload",
    identity."old_aggregate_id",
    identity."new_board_id",
    CASE
      WHEN event."aggregate_id" = identity."old_aggregate_id"
        THEN 'workday:' || identity."new_board_id"
      WHEN left(event."aggregate_id", length(identity."old_aggregate_id") + 1) =
        identity."old_aggregate_id" || ':'
        THEN 'workday:' || identity."new_board_id" ||
          substring(event."aggregate_id" FROM length(identity."old_aggregate_id") + 1)
      WHEN left(
        event."aggregate_id",
        length('["workday",' || to_json(identity."old_board_id")::TEXT || ',')
      ) = '["workday",' || to_json(identity."old_board_id")::TEXT || ','
        THEN '["workday",' || to_json(identity."new_board_id")::TEXT || ',' ||
          to_json(event."aggregate_id"::JSONB ->> 2)::TEXT || ']'
      ELSE event."aggregate_id"
    END AS new_aggregate_id
  FROM "outbox_events" AS event
  JOIN workday_identity AS identity
    ON event."aggregate_id" = identity."old_aggregate_id"
    OR left(event."aggregate_id", length(identity."old_aggregate_id") + 1) =
      identity."old_aggregate_id" || ':'
    OR left(
      event."aggregate_id",
      length('["workday",' || to_json(identity."old_board_id")::TEXT || ',')
    ) = '["workday",' || to_json(identity."old_board_id")::TEXT || ','
    OR event."payload" -> 'data' -> 'run' ->> 'boardId' = identity."old_board_id"
    OR event."payload" -> 'data' -> 'job' -> 'source' ->> 'boardId' = identity."old_board_id"
    OR event."payload" -> 'data' -> 'board' ->> 'boardId' = identity."old_board_id"
  WHERE event."dispatched_at" IS NULL
    AND event."dead_lettered_at" IS NULL
), pending_events AS (
  SELECT
    rewrite."id",
    rewrite."new_aggregate_id",
    CASE
      WHEN left(rewrite."dedupe_key", length('board:' || rewrite."old_aggregate_id")) =
        'board:' || rewrite."old_aggregate_id"
        THEN 'board:workday:' || rewrite."new_board_id" ||
          substring(rewrite."dedupe_key" FROM length('board:' || rewrite."old_aggregate_id") + 1)
      WHEN left(rewrite."dedupe_key", length('job:' || rewrite."old_aggregate_id")) =
        'job:' || rewrite."old_aggregate_id"
        THEN 'job:workday:' || rewrite."new_board_id" ||
          substring(rewrite."dedupe_key" FROM length('job:' || rewrite."old_aggregate_id") + 1)
      WHEN left(rewrite."dedupe_key", length('job:' || rewrite."aggregate_id")) =
        'job:' || rewrite."aggregate_id"
        THEN 'job:' || rewrite."new_aggregate_id" ||
          substring(rewrite."dedupe_key" FROM length('job:' || rewrite."aggregate_id") + 1)
      ELSE rewrite."dedupe_key"
    END AS new_dedupe_key,
    CASE
      WHEN rewrite."payload" ->> 'type' IN ('board.verified', 'board.deactivated') THEN
        jsonb_set(
          jsonb_set(
            rewrite."payload",
            '{aggregate,id}',
            to_jsonb(rewrite."new_aggregate_id"),
            false
          ),
          '{data,board,boardId}',
          to_jsonb(rewrite."new_board_id"),
          false
        )
      WHEN rewrite."payload" ->> 'type' IN ('job.created', 'job.updated') THEN
        jsonb_set(
          jsonb_set(
            rewrite."payload",
            '{aggregate,id}',
            to_jsonb(rewrite."new_aggregate_id"),
            false
          ),
          '{data,job,source,boardId}',
          to_jsonb(rewrite."new_board_id"),
          false
        )
      WHEN rewrite."payload" ->> 'type' IN ('sync.completed', 'sync.failed', 'sync.cancelled') THEN
        jsonb_set(
          rewrite."payload",
          '{data,run,boardId}',
          to_jsonb(rewrite."new_board_id"),
          false
        )
      ELSE rewrite."payload"
    END AS new_payload
  FROM event_rewrites AS rewrite
)
UPDATE "outbox_events" AS event
SET
  "aggregate_id" = pending."new_aggregate_id",
  "dedupe_key" = pending."new_dedupe_key",
  "payload" = pending."new_payload"
FROM pending_events AS pending
WHERE event."id" = pending."id";

UPDATE "boards"
SET "board_id" =
  'workday~' || lower(substring(lower("career_site_url") FROM '^https://([^.]+)\.')) || '~' ||
  "provider_board_id"
WHERE "provider" = 'workday'
  AND lower("career_site_url") ~ '^https://[^.]+\.wd[0-9]+\.myworkdayjobs\.com(/|$)';

ALTER TABLE "boards" ALTER COLUMN "provider_board_id" SET NOT NULL;

-- Keep every verification observation; the board row remains the current projection.
CREATE TABLE "board_verification_attempts" (
  "id" TEXT NOT NULL,
  "provider" "ats_provider" NOT NULL,
  "board_id" TEXT NOT NULL,
  "status" "board_verification_status" NOT NULL,
  "checked_at" TIMESTAMPTZ(3) NOT NULL,
  "job_count" INTEGER,
  "failure_message" TEXT,
  CONSTRAINT "board_verification_attempts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "board_verification_attempts_provider_board_id_fkey"
    FOREIGN KEY ("provider", "board_id") REFERENCES "boards" ("provider", "board_id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "board_verification_attempts_job_count_nonnegative"
    CHECK ("job_count" IS NULL OR "job_count" >= 0)
);
CREATE INDEX "board_verification_attempts_provider_board_checked_idx"
  ON "board_verification_attempts" ("provider", "board_id", "checked_at" DESC);

-- Canonical company identity is deliberately separate from ATS source identity.
CREATE TABLE "companies" (
  "id" TEXT NOT NULL,
  "canonical_domain" TEXT NOT NULL,
  "display_name" TEXT NOT NULL,
  "aliases" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "provenance" JSONB NOT NULL DEFAULT '{}'::JSONB,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "companies_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "companies_canonical_domain_key" UNIQUE ("canonical_domain")
);

CREATE TABLE "ats_sources" (
  "source_key" TEXT NOT NULL,
  "board_id" TEXT NOT NULL,
  "provider" "ats_provider" NOT NULL,
  "provider_board_id" TEXT NOT NULL,
  "company_id" TEXT,
  "career_site_url" TEXT,
  "status" TEXT NOT NULL DEFAULT 'candidate',
  "discovery_source" "discovery_source" NOT NULL,
  "provenance" JSONB NOT NULL DEFAULT '{}'::JSONB,
  "discovered_at" TIMESTAMPTZ(3) NOT NULL,
  "last_verified_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ats_sources_pkey" PRIMARY KEY ("source_key"),
  CONSTRAINT "ats_sources_company_id_fkey" FOREIGN KEY ("company_id")
    REFERENCES "companies" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "ats_sources_status_check"
    CHECK ("status" IN ('candidate', 'needs_review', 'verified', 'rejected'))
);
CREATE INDEX "ats_sources_provider_status_idx" ON "ats_sources" ("provider", "status");
CREATE INDEX "ats_sources_company_id_idx" ON "ats_sources" ("company_id");

CREATE TABLE "ats_source_urls" (
  "source_key" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ats_source_urls_pkey" PRIMARY KEY ("source_key", "url"),
  CONSTRAINT "ats_source_urls_source_key_fkey" FOREIGN KEY ("source_key")
    REFERENCES "ats_sources" ("source_key") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ats_source_urls_source_key_created_at_idx"
  ON "ats_source_urls" ("source_key", "created_at");

-- Backfill the catalog from the operational registry without conflating company and source IDs.
INSERT INTO "companies" (
  "id", "canonical_domain", "display_name", "aliases", "provenance", "created_at", "updated_at"
)
SELECT
  'company:' || domain,
  domain,
  COALESCE(MAX("company_name"), domain),
  ARRAY[]::TEXT[],
  jsonb_build_object('migration', 'source-registry-backfill'),
  MIN("created_at"),
  MAX("updated_at")
FROM (
  SELECT
    lower(regexp_replace(regexp_replace(regexp_replace(regexp_replace(split_part(regexp_replace(lower("company_website"), '^https?://', ''), '/', 1), '[?#].*$', ''), ':[0-9]+$', ''), '\.$', ''), '^www\.', '')) AS domain,
    "company_name",
    "created_at",
    "updated_at"
  FROM "boards"
  WHERE "company_website" IS NOT NULL
) AS company_candidates
WHERE domain <> ''
GROUP BY domain
ON CONFLICT ("canonical_domain") DO NOTHING;

INSERT INTO "ats_sources" (
  "source_key", "board_id", "provider", "provider_board_id", "company_id", "career_site_url",
  "status", "discovery_source", "provenance", "discovered_at", "last_verified_at",
  "created_at", "updated_at"
)
SELECT
  board."provider"::TEXT || ':' || board."board_id",
  board."board_id",
  board."provider",
  board."provider_board_id",
  company."id",
  board."career_site_url",
  CASE WHEN board."last_verified_at" IS NOT NULL THEN 'verified' ELSE 'candidate' END,
  board."source",
  jsonb_build_object('migration', 'source-registry-backfill'),
  board."created_at",
  board."last_verified_at",
  board."created_at",
  board."updated_at"
FROM "boards" AS board
LEFT JOIN "companies" AS company
  ON company."canonical_domain" = lower(regexp_replace(
    regexp_replace(regexp_replace(regexp_replace(split_part(regexp_replace(lower(board."company_website"), '^https?://', ''), '/', 1), '[?#].*$', ''), ':[0-9]+$', ''), '\.$', ''),
    '^www\.', ''
  ));

INSERT INTO "ats_source_urls" ("source_key", "url", "created_at")
SELECT
  source."provider"::TEXT || ':' || source."board_id",
  source."url",
  source."created_at"
FROM "board_source_urls" AS source
ON CONFLICT ("source_key", "url") DO NOTHING;

INSERT INTO "board_verification_attempts" (
  "id", "provider", "board_id", "status", "checked_at", "job_count", "failure_message"
)
SELECT
  gen_random_uuid()::TEXT,
  "provider",
  "board_id",
  "last_verification_status",
  "last_checked_at",
  CASE WHEN "last_verification_status" = 'verified' THEN "job_count" ELSE NULL END,
  "last_failure_message"
FROM "boards"
WHERE "last_checked_at" IS NOT NULL
  AND "last_verification_status" IS NOT NULL;
