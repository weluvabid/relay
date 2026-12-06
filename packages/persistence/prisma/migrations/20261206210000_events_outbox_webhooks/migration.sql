CREATE TABLE "outbox_events" (
  "id" TEXT NOT NULL,
  "event_type" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "aggregate_type" TEXT NOT NULL,
  "aggregate_id" TEXT NOT NULL,
  "dedupe_key" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "occurred_at" TIMESTAMPTZ(3) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "dispatched_at" TIMESTAMPTZ(3),
  "lease_owner" TEXT,
  "lease_until" TIMESTAMPTZ(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "last_error" TEXT,
  CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "outbox_events_dedupe_key_key" UNIQUE ("dedupe_key"),
  CONSTRAINT "outbox_events_version_positive" CHECK ("version" > 0),
  CONSTRAINT "outbox_events_attempts_nonnegative" CHECK ("attempts" >= 0)
);
CREATE INDEX "outbox_events_dispatch_idx" ON "outbox_events" ("dispatched_at", "lease_until", "created_at");

CREATE TABLE "webhook_subscriptions" (
  "id" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "description" TEXT,
  "secret" TEXT NOT NULL,
  "event_types" TEXT[] NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT TRUE,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "webhook_subscriptions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "webhook_subscriptions_event_types_nonempty" CHECK (cardinality("event_types") > 0)
);
CREATE INDEX "webhook_subscriptions_enabled_created_idx" ON "webhook_subscriptions" ("enabled", "created_at");

CREATE TABLE "webhook_deliveries" (
  "id" TEXT NOT NULL,
  "event_id" TEXT NOT NULL,
  "subscription_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "next_attempt_at" TIMESTAMPTZ(3),
  "lease_owner" TEXT,
  "lease_until" TIMESTAMPTZ(3),
  "delivered_at" TIMESTAMPTZ(3),
  "last_error" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "webhook_deliveries_event_subscription_key" UNIQUE ("event_id", "subscription_id"),
  CONSTRAINT "webhook_deliveries_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "outbox_events" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "webhook_deliveries_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "webhook_subscriptions" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "webhook_deliveries_status_check" CHECK ("status" IN ('pending', 'delivering', 'retry', 'delivered', 'dead')),
  CONSTRAINT "webhook_deliveries_attempts_nonnegative" CHECK ("attempts" >= 0)
);
CREATE INDEX "webhook_deliveries_claim_idx" ON "webhook_deliveries" ("status", "next_attempt_at", "lease_until", "created_at");
CREATE INDEX "webhook_deliveries_subscription_created_idx" ON "webhook_deliveries" ("subscription_id", "created_at" DESC);
