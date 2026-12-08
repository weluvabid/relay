-- Keep the database enum aligned with the ingestion and Prisma schemas.
ALTER TYPE "sync_failure_code" ADD VALUE 'EMPTY_SYNC_RESULT';
