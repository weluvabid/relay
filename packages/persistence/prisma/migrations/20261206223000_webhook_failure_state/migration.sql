ALTER TABLE "webhook_subscriptions"
  ADD COLUMN "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "last_failure_at" TIMESTAMPTZ(3),
  ADD COLUMN "disabled_reason" TEXT;
ALTER TABLE "webhook_subscriptions"
  ADD CONSTRAINT "webhook_subscriptions_consecutive_failures_nonnegative"
  CHECK ("consecutive_failures" >= 0);
ALTER TABLE "webhook_subscriptions"
  ADD CONSTRAINT "webhook_subscriptions_disabled_reason_check"
  CHECK ("disabled_reason" IS NULL OR "disabled_reason" IN ('manual', 'revoked', 'failure_threshold'));
