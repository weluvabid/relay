ALTER TABLE "jobs" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_revision_positive" CHECK ("revision" > 0);
