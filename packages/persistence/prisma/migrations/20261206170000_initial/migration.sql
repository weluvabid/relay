CREATE TYPE "ats_provider" AS ENUM (
  'ashby', 'greenhouse', 'lever', 'workday', 'smartrecruiters',
  'workable', 'recruitee', 'teamtailor', 'pinpoint'
);

CREATE TYPE "discovery_source" AS ENUM ('manual', 'seed', 'crawl', 'import');
CREATE TYPE "board_status" AS ENUM ('candidate', 'verified', 'inactive', 'quarantined');
CREATE TYPE "board_verification_status" AS ENUM (
  'verified', 'not-found', 'authentication-required', 'unsupported', 'unavailable'
);
CREATE TYPE "sync_run_status" AS ENUM ('running', 'succeeded', 'failed', 'cancelled');
CREATE TYPE "sync_failure_code" AS ENUM (
  'ABORTED', 'AUTH_REQUIRED', 'BOARD_NOT_FOUND', 'INVALID_PAGE', 'INVALID_RESPONSE',
  'PAGE_LIMIT_EXCEEDED', 'RATE_LIMITED', 'SYNC_ALREADY_RUNNING', 'SYNC_NOT_ALLOWED',
  'UNEXPECTED', 'UNSUPPORTED_OPERATION', 'UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE'
);
CREATE TYPE "employment_type" AS ENUM (
  'FULL_TIME', 'PART_TIME', 'CONTRACT', 'TEMPORARY', 'INTERNSHIP', 'OTHER', 'UNKNOWN'
);

CREATE TABLE "boards" (
  "provider" "ats_provider" NOT NULL,
  "board_id" TEXT NOT NULL,
  "career_site_url" TEXT,
  "company_name" TEXT,
  "company_website" TEXT,
  "source" "discovery_source" NOT NULL,
  "status" "board_status" NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  "last_checked_at" TIMESTAMPTZ(3),
  "last_verified_at" TIMESTAMPTZ(3),
  "last_successful_sync_at" TIMESTAMPTZ(3),
  "last_verification_status" "board_verification_status",
  "last_failure_message" TEXT,
  "verification_failures" INTEGER NOT NULL DEFAULT 0,
  "consecutive_not_found" INTEGER NOT NULL DEFAULT 0,
  "job_count" INTEGER,
  CONSTRAINT "boards_pkey" PRIMARY KEY ("provider", "board_id"),
  CONSTRAINT "boards_verification_failures_nonnegative" CHECK ("verification_failures" >= 0),
  CONSTRAINT "boards_consecutive_not_found_nonnegative" CHECK ("consecutive_not_found" >= 0),
  CONSTRAINT "boards_job_count_nonnegative" CHECK ("job_count" IS NULL OR "job_count" >= 0)
);

CREATE INDEX "boards_status_updated_at_idx" ON "boards" ("status", "updated_at" DESC);

CREATE TABLE "board_source_urls" (
  "provider" "ats_provider" NOT NULL,
  "board_id" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "board_source_urls_pkey" PRIMARY KEY ("provider", "board_id", "url"),
  CONSTRAINT "board_source_urls_provider_board_id_fkey"
    FOREIGN KEY ("provider", "board_id") REFERENCES "boards" ("provider", "board_id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "board_source_urls_provider_board_id_created_at_idx"
  ON "board_source_urls" ("provider", "board_id", "created_at");

CREATE TABLE "sync_runs" (
  "id" TEXT NOT NULL,
  "provider" "ats_provider" NOT NULL,
  "board_id" TEXT NOT NULL,
  "status" "sync_run_status" NOT NULL,
  "started_at" TIMESTAMPTZ(3) NOT NULL,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  "completed_at" TIMESTAMPTZ(3),
  "pages_fetched" INTEGER NOT NULL DEFAULT 0,
  "jobs_fetched" INTEGER NOT NULL DEFAULT 0,
  "unique_jobs_fetched" INTEGER NOT NULL DEFAULT 0,
  "next_cursor" TEXT,
  "failure_code" "sync_failure_code",
  "failure_message" TEXT,
  "failure_retryable" BOOLEAN,
  CONSTRAINT "sync_runs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "sync_runs_provider_board_id_fkey"
    FOREIGN KEY ("provider", "board_id") REFERENCES "boards" ("provider", "board_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "sync_runs_counters_nonnegative" CHECK (
    "pages_fetched" >= 0 AND "jobs_fetched" >= 0 AND "unique_jobs_fetched" >= 0
  ),
  CONSTRAINT "sync_runs_failure_consistent" CHECK (
    ("failure_code" IS NULL AND "failure_message" IS NULL AND "failure_retryable" IS NULL)
    OR
    ("failure_code" IS NOT NULL AND "failure_message" IS NOT NULL AND "failure_retryable" IS NOT NULL)
  )
);

CREATE INDEX "sync_runs_provider_board_id_started_at_idx"
  ON "sync_runs" ("provider", "board_id", "started_at" DESC);
CREATE INDEX "sync_runs_status_updated_at_idx" ON "sync_runs" ("status", "updated_at");

CREATE TABLE "jobs" (
  "id" TEXT NOT NULL,
  "provider" "ats_provider" NOT NULL,
  "board_id" TEXT NOT NULL,
  "external_id" TEXT NOT NULL,
  "canonical_url" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "department" TEXT,
  "team" TEXT,
  "employment_type" "employment_type" NOT NULL,
  "locations" JSONB NOT NULL,
  "compensation" JSONB,
  "published_at" TIMESTAMPTZ(3),
  "provider_updated_at" TIMESTAMPTZ(3),
  "application_url" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "persisted_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "jobs_provider_board_id_external_id_key" UNIQUE ("provider", "board_id", "external_id"),
  CONSTRAINT "jobs_provider_board_id_fkey"
    FOREIGN KEY ("provider", "board_id") REFERENCES "boards" ("provider", "board_id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "jobs_provider_board_id_published_at_idx"
  ON "jobs" ("provider", "board_id", "published_at" DESC);
CREATE INDEX "jobs_title_idx" ON "jobs" ("title");

CREATE TABLE "sync_run_jobs" (
  "run_id" TEXT NOT NULL,
  "provider" "ats_provider" NOT NULL,
  "board_id" TEXT NOT NULL,
  "external_id" TEXT NOT NULL,
  CONSTRAINT "sync_run_jobs_pkey" PRIMARY KEY ("run_id", "provider", "board_id", "external_id"),
  CONSTRAINT "sync_run_jobs_run_id_fkey"
    FOREIGN KEY ("run_id") REFERENCES "sync_runs" ("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "sync_run_jobs_provider_board_id_external_id_fkey"
    FOREIGN KEY ("provider", "board_id", "external_id")
    REFERENCES "jobs" ("provider", "board_id", "external_id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "sync_run_jobs_provider_board_id_external_id_idx"
  ON "sync_run_jobs" ("provider", "board_id", "external_id");

CREATE TABLE "sync_pages" (
  "run_id" TEXT NOT NULL,
  "cursor_key" TEXT NOT NULL,
  "next_cursor" TEXT,
  "committed_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "sync_pages_pkey" PRIMARY KEY ("run_id", "cursor_key"),
  CONSTRAINT "sync_pages_run_id_fkey"
    FOREIGN KEY ("run_id") REFERENCES "sync_runs" ("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
