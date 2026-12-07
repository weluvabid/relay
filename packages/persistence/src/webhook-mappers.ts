import * as z from 'zod';

import {
  RelayEventTypeSchema,
  WebhookDeliveryAttemptStatusSchema,
  WebhookDeliveryStatusSchema,
  WebhookSubscriptionDisabledReasonSchema,
} from '@relay/events';
import type {
  WebhookDeliveryAttemptRecord,
  WebhookDeliveryRecord,
  WebhookSubscription,
} from '@relay/events';

export type SubscriptionRow = {
  id: string;
  url: string;
  description: string | null;
  eventTypes: string[];
  enabled: boolean;
  consecutiveFailures: number;
  lastFailureAt: Date | null;
  disabledReason: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type DeliveryRow = {
  id: string;
  eventId: string;
  subscriptionId: string;
  status: string;
  attempts: number;
  nextAttemptAt: Date | null;
  deliveredAt: Date | null;
  lastError: string | null;
  createdAt: Date;
};

export type DeliveryAttemptRow = {
  id: string;
  deliveryId: string;
  attemptNumber: number;
  status: string;
  startedAt: Date;
  completedAt: Date | null;
  httpStatus: number | null;
  error: string | null;
};

export type OutboxClaimRow = {
  id: string;
  eventType: string;
  version: number;
  aggregateType: string;
  aggregateId: string;
  occurredAt: Date;
  payload: unknown;
};
export type DeliveryClaimRow = {
  id: string;
  attempts: number;
  payload: unknown;
  subscriptionId: string;
  url: string;
  secret: string;
};

export function toSubscription(row: SubscriptionRow): WebhookSubscription {
  return {
    id: row.id,
    url: row.url,
    ...(row.description === null ? {} : { description: row.description }),
    eventTypes: z.array(RelayEventTypeSchema).parse(row.eventTypes),
    enabled: row.enabled,
    consecutiveFailures: row.consecutiveFailures,
    ...(row.lastFailureAt === null ? {} : { lastFailureAt: row.lastFailureAt.toISOString() }),
    ...(row.disabledReason === null
      ? {}
      : { disabledReason: WebhookSubscriptionDisabledReasonSchema.parse(row.disabledReason) }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toDelivery(row: DeliveryRow): WebhookDeliveryRecord {
  return {
    id: row.id,
    eventId: row.eventId,
    subscriptionId: row.subscriptionId,
    status: WebhookDeliveryStatusSchema.parse(row.status),
    attempts: row.attempts,
    ...(row.nextAttemptAt === null ? {} : { nextAttemptAt: row.nextAttemptAt.toISOString() }),
    ...(row.deliveredAt === null ? {} : { deliveredAt: row.deliveredAt.toISOString() }),
    ...(row.lastError === null ? {} : { lastError: row.lastError }),
    createdAt: row.createdAt.toISOString(),
  };
}

export function toDeliveryAttempt(row: DeliveryAttemptRow): WebhookDeliveryAttemptRecord {
  return {
    id: row.id,
    deliveryId: row.deliveryId,
    attemptNumber: row.attemptNumber,
    status: WebhookDeliveryAttemptStatusSchema.parse(row.status),
    startedAt: row.startedAt.toISOString(),
    ...(row.completedAt === null ? {} : { completedAt: row.completedAt.toISOString() }),
    ...(row.httpStatus === null ? {} : { httpStatus: row.httpStatus }),
    ...(row.error === null ? {} : { error: row.error }),
  };
}

export function parseJson(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}
