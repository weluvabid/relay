import * as z from 'zod';

import { RELAY_EVENT_VERSION } from './event-types.ts';

const EventBaseSchema = z.strictObject({
  id: z.uuid(),
  version: z.literal(RELAY_EVENT_VERSION),
  aggregateVersion: z.number().int().positive().optional(),
  occurredAt: z.iso.datetime({ offset: true }),
  correlationId: z.string().min(1).optional(),
});

// Payload ownership stays with discovery/ingestion. The event package validates the
// transport envelope and requires a JSON object without importing application schemas.
const JobEventDataSchema = z.strictObject({ job: z.record(z.string(), z.unknown()) });
const BoardEventDataSchema = z.strictObject({ board: z.record(z.string(), z.unknown()) });
const SyncEventDataSchema = z.strictObject({ run: z.record(z.string(), z.unknown()) });

export const JobEventSchema = z.discriminatedUnion('type', [
  EventBaseSchema.extend({
    type: z.literal('job.created'),
    aggregate: z.strictObject({ type: z.literal('job'), id: z.string().min(1) }),
    data: JobEventDataSchema,
  }),
  EventBaseSchema.extend({
    type: z.literal('job.updated'),
    aggregate: z.strictObject({ type: z.literal('job'), id: z.string().min(1) }),
    data: JobEventDataSchema,
  }),
]);

export const BoardEventSchema = z.discriminatedUnion('type', [
  EventBaseSchema.extend({
    type: z.literal('board.verified'),
    aggregate: z.strictObject({ type: z.literal('board'), id: z.string().min(1) }),
    data: BoardEventDataSchema,
  }),
  EventBaseSchema.extend({
    type: z.literal('board.deactivated'),
    aggregate: z.strictObject({ type: z.literal('board'), id: z.string().min(1) }),
    data: BoardEventDataSchema,
  }),
]);

export const SyncEventSchema = z.discriminatedUnion('type', [
  EventBaseSchema.extend({
    type: z.literal('sync.completed'),
    aggregate: z.strictObject({ type: z.literal('sync_run'), id: z.string().min(1) }),
    data: SyncEventDataSchema,
  }),
  EventBaseSchema.extend({
    type: z.literal('sync.failed'),
    aggregate: z.strictObject({ type: z.literal('sync_run'), id: z.string().min(1) }),
    data: SyncEventDataSchema,
  }),
  EventBaseSchema.extend({
    type: z.literal('sync.cancelled'),
    aggregate: z.strictObject({ type: z.literal('sync_run'), id: z.string().min(1) }),
    data: SyncEventDataSchema,
  }),
]);

export const RelayEventSchema = z.union([JobEventSchema, BoardEventSchema, SyncEventSchema]);
export type RelayEvent = z.infer<typeof RelayEventSchema>;
export type JobRelayEvent = z.infer<typeof JobEventSchema>;
export type BoardRelayEvent = z.infer<typeof BoardEventSchema>;
export type SyncRelayEvent = z.infer<typeof SyncEventSchema>;
