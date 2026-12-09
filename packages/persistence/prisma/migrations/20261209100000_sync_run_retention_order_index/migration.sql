-- Match the bounded retention query's ordering expression.
-- The previous completed_at-only index could not satisfy
-- ORDER BY COALESCE(completed_at, updated_at), id.
DROP INDEX IF EXISTS "sync_runs_completed_at_idx";

CREATE INDEX "sync_runs_retention_order_idx"
ON "sync_runs" ((COALESCE("completed_at", "updated_at")), "id");
