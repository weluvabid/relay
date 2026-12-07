-- Enforce one active sync per board across API, CLI and worker processes.
-- Preserve the newest active run if older deployments contain duplicates.
WITH ranked_active_runs AS (
  SELECT
    id,
    row_number() OVER (
      PARTITION BY provider, board_id
      ORDER BY updated_at DESC, started_at DESC, id DESC
    ) AS position
  FROM sync_runs
  WHERE status = 'running'
)
UPDATE sync_runs AS run
SET
  status = 'failed',
  updated_at = CURRENT_TIMESTAMP,
  completed_at = CURRENT_TIMESTAMP,
  failure_code = 'UNEXPECTED',
  failure_message = 'Superseded by a newer active sync run during migration',
  failure_retryable = TRUE
FROM ranked_active_runs AS ranked
WHERE run.id = ranked.id
  AND ranked.position > 1;

CREATE UNIQUE INDEX "sync_runs_one_running_per_board_idx"
  ON "sync_runs" ("provider", "board_id")
  WHERE "status" = 'running';

-- Track successful observations independently of provider update timestamps.
ALTER TABLE "jobs"
  ADD COLUMN "is_active" BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

UPDATE "jobs"
SET "last_seen_at" = "persisted_at";

UPDATE "jobs" AS job
SET "is_active" = FALSE
WHERE NOT EXISTS (
  SELECT 1
  FROM "boards" AS board
  WHERE board."provider" = job."provider"
    AND board."board_id" = job."board_id"
    AND board."status" = 'verified'
);

CREATE INDEX "jobs_active_provider_board_idx"
  ON "jobs" ("provider", "board_id", "external_id")
  WHERE "is_active" = TRUE;
