CREATE TABLE "webhook_delivery_attempts" (
  "id" TEXT NOT NULL,
  "delivery_id" TEXT NOT NULL,
  "attempt_number" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completed_at" TIMESTAMPTZ(3),
  "http_status" INTEGER,
  "error" TEXT,
  CONSTRAINT "webhook_delivery_attempts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "webhook_delivery_attempts_delivery_id_fkey"
    FOREIGN KEY ("delivery_id") REFERENCES "webhook_deliveries" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "webhook_delivery_attempts_delivery_attempt_key" UNIQUE ("delivery_id", "attempt_number"),
  CONSTRAINT "webhook_delivery_attempts_attempt_positive" CHECK ("attempt_number" > 0),
  CONSTRAINT "webhook_delivery_attempts_status_check" CHECK ("status" IN ('pending', 'succeeded', 'retry', 'dead', 'abandoned')),
  CONSTRAINT "webhook_delivery_attempts_http_status_check" CHECK ("http_status" IS NULL OR ("http_status" >= 100 AND "http_status" <= 599))
);
CREATE INDEX "webhook_delivery_attempts_delivery_attempt_idx"
  ON "webhook_delivery_attempts" ("delivery_id", "attempt_number" DESC);
