ALTER TABLE "outbox_events"
  ADD COLUMN "dead_lettered_at" TIMESTAMPTZ(3),
  ADD CONSTRAINT "outbox_events_terminal_state_check"
    CHECK (NOT ("dispatched_at" IS NOT NULL AND "dead_lettered_at" IS NOT NULL));

CREATE INDEX "outbox_events_dead_lettered_at_idx" ON "outbox_events" ("dead_lettered_at");
