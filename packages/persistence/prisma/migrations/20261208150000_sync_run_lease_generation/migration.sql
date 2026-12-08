-- Fence workers that continue running after a stale sync is reclaimed.
ALTER TABLE "sync_runs"
  ADD COLUMN "lease_generation" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "sync_runs"
  ADD CONSTRAINT "sync_runs_lease_generation_positive"
  CHECK ("lease_generation" > 0);
