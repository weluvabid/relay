import * as z from 'zod';

import { HttpUrlSchema, JobDraftSchema } from '@relay/domain';
import { BoardRecordSchema } from '@relay/discovery';
import { SyncRunSchema } from '@relay/ingestion';

export const RelayEventTypeSchema = z.enum([
  'job.created',
  'job.updated',
  'board.verified',
  'board.deactivated',
  'sync.completed',
  'sync.failed',
  'sync.cancelled',
]);
export type RelayEventType = z.infer<typeof RelayEventTypeSchema>;

const EventBaseSchema = z.strictObject({
  id: z.uuid(),
  version: z.literal(1),
  aggregateVersion: z.number().int().positive().optional(),
  occurredAt: z.iso.datetime({ offset: true }),
  correlationId: z.string().min(1).optional(),
});

export const JobEventSchema = z.discriminatedUnion('type', [
  EventBaseSchema.extend({
    type: z.literal('job.created'),
    aggregate: z.strictObject({ type: z.literal('job'), id: z.string().min(1) }),
    data: z.strictObject({ job: JobDraftSchema }),
  }),
  EventBaseSchema.extend({
    type: z.literal('job.updated'),
    aggregate: z.strictObject({ type: z.literal('job'), id: z.string().min(1) }),
    data: z.strictObject({ job: JobDraftSchema }),
  }),
]);

export const BoardEventSchema = z.discriminatedUnion('type', [
  EventBaseSchema.extend({
    type: z.literal('board.verified'),
    aggregate: z.strictObject({ type: z.literal('board'), id: z.string().min(1) }),
    data: z.strictObject({ board: BoardRecordSchema }),
  }),
  EventBaseSchema.extend({
    type: z.literal('board.deactivated'),
    aggregate: z.strictObject({ type: z.literal('board'), id: z.string().min(1) }),
    data: z.strictObject({ board: BoardRecordSchema }),
  }),
]);

export const SyncEventSchema = z.discriminatedUnion('type', [
  EventBaseSchema.extend({
    type: z.literal('sync.completed'),
    aggregate: z.strictObject({ type: z.literal('sync_run'), id: z.string().min(1) }),
    data: z.strictObject({ run: SyncRunSchema }),
  }),
  EventBaseSchema.extend({
    type: z.literal('sync.failed'),
    aggregate: z.strictObject({ type: z.literal('sync_run'), id: z.string().min(1) }),
    data: z.strictObject({ run: SyncRunSchema }),
  }),
  EventBaseSchema.extend({
    type: z.literal('sync.cancelled'),
    aggregate: z.strictObject({ type: z.literal('sync_run'), id: z.string().min(1) }),
    data: z.strictObject({ run: SyncRunSchema }),
  }),
]);

export const RelayEventSchema = z.union([JobEventSchema, BoardEventSchema, SyncEventSchema]);
export type RelayEvent = z.infer<typeof RelayEventSchema>;
export type JobRelayEvent = z.infer<typeof JobEventSchema>;
export type BoardRelayEvent = z.infer<typeof BoardEventSchema>;
export type SyncRelayEvent = z.infer<typeof SyncEventSchema>;

export interface OutboxEventRecord {
  readonly id: string;
  readonly event: RelayEvent;
  readonly dedupeKey: string;
  readonly createdAt: string;
  readonly dispatchedAt?: string;
}

export const WebhookSubscriptionDisabledReasonSchema = z.enum([
  'manual',
  'revoked',
  'failure_threshold',
]);
export type WebhookSubscriptionDisabledReason = z.infer<
  typeof WebhookSubscriptionDisabledReasonSchema
>;

export interface WebhookSubscription {
  readonly id: string;
  readonly url: string;
  readonly description?: string;
  readonly eventTypes: readonly RelayEventType[];
  readonly enabled: boolean;
  readonly consecutiveFailures: number;
  readonly lastFailureAt?: string;
  readonly disabledReason?: WebhookSubscriptionDisabledReason;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const WebhookDestinationUrlSchema = HttpUrlSchema.refine(
  (value) => new URL(value).protocol === 'https:',
  { error: 'Webhook destination must use HTTPS' },
);

export const WebhookSubscriptionInputSchema = z.strictObject({
  url: WebhookDestinationUrlSchema,
  description: z.string().trim().min(1).max(200).optional(),
  eventTypes: z.array(RelayEventTypeSchema).min(1).max(7),
  enabled: z.boolean().default(true),
});
export type WebhookSubscriptionInput = z.input<typeof WebhookSubscriptionInputSchema>;

export const WebhookDeliveryStatusSchema = z.enum([
  'pending',
  'delivering',
  'retry',
  'delivered',
  'dead',
]);
export type WebhookDeliveryStatus = z.infer<typeof WebhookDeliveryStatusSchema>;

export const WebhookDeliveryAttemptStatusSchema = z.enum([
  'pending',
  'succeeded',
  'retry',
  'dead',
  'abandoned',
]);
export type WebhookDeliveryAttemptStatus = z.infer<typeof WebhookDeliveryAttemptStatusSchema>;

export interface WebhookDeliveryAttemptRecord {
  readonly id: string;
  readonly deliveryId: string;
  readonly attemptNumber: number;
  readonly status: WebhookDeliveryAttemptStatus;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly httpStatus?: number;
  readonly error?: string;
}

export interface WebhookDeliveryRecord {
  readonly id: string;
  readonly eventId: string;
  readonly subscriptionId: string;
  readonly status: WebhookDeliveryStatus;
  readonly attempts: number;
  readonly nextAttemptAt?: string;
  readonly deliveredAt?: string;
  readonly lastError?: string;
  readonly createdAt: string;
}

export interface CreateWebhookSubscriptionInput {
  readonly url: string;
  readonly description?: string;
  readonly eventTypes: readonly RelayEventType[];
  readonly enabled: boolean;
  readonly secret: string;
}

export const WebhookSubscriptionUpdateSchema = z
  .strictObject({
    url: WebhookDestinationUrlSchema.optional(),
    description: z.string().trim().min(1).max(200).nullable().optional(),
    eventTypes: z.array(RelayEventTypeSchema).min(1).max(7).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((input) => Object.keys(input).length > 0, {
    error: 'At least one webhook subscription field must be provided',
  });
export type UpdateWebhookSubscriptionInput = z.infer<typeof WebhookSubscriptionUpdateSchema>;

export interface WebhookSubscriptionStore {
  create(input: CreateWebhookSubscriptionInput): Promise<WebhookSubscription>;
  get(id: string): Promise<WebhookSubscription | undefined>;
  list(limit: number, offset: number): Promise<readonly WebhookSubscription[]>;
  update(
    id: string,
    input: UpdateWebhookSubscriptionInput,
  ): Promise<WebhookSubscription | undefined>;
  delete(id: string): Promise<boolean>;
  listDeliveries(
    subscriptionId: string,
    limit: number,
    offset: number,
  ): Promise<readonly WebhookDeliveryRecord[]>;
  listAttempts(
    subscriptionId: string,
    deliveryId: string,
    limit: number,
    offset: number,
  ): Promise<readonly WebhookDeliveryAttemptRecord[]>;
}

export interface ClaimedWebhookDelivery {
  readonly id: string;
  readonly event: RelayEvent;
  readonly subscriptionId: string;
  readonly url: string;
  readonly secret: string;
  readonly attempts: number;
}

export interface WebhookDeliveryStore {
  dispatchOutbox(workerId: string, limit: number, leaseMilliseconds: number): Promise<number>;
  claimDeliveries(
    workerId: string,
    limit: number,
    leaseMilliseconds: number,
  ): Promise<readonly ClaimedWebhookDelivery[]>;
  markDelivered(
    id: string,
    workerId: string,
    attemptNumber: number,
    deliveredAt: string,
    httpStatus: number,
  ): Promise<void>;
  scheduleRetry(
    id: string,
    workerId: string,
    attemptNumber: number,
    nextAttemptAt: string,
    error: string,
    terminal: boolean,
    httpStatus?: number,
  ): Promise<void>;
}
