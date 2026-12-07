-- Accelerate subscription fan-out for event batches using PostgreSQL array overlap.
CREATE INDEX "webhook_subscriptions_event_types_gin_idx"
  ON "webhook_subscriptions" USING GIN ("event_types");
