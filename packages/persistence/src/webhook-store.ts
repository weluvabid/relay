import { randomUUID } from 'node:crypto';

import * as z from 'zod';

import {
  RelayEventSchema,
  RelayEventTypeSchema,
  WebhookDeliveryAttemptStatusSchema,
  WebhookDeliveryStatusSchema,
  WebhookSubscriptionDisabledReasonSchema,
} from '@relay/events';
import type {
  ClaimedWebhookDelivery,
  CreateWebhookSubscriptionInput,
  UpdateWebhookSubscriptionInput,
  WebhookDeliveryAttemptRecord,
  WebhookDeliveryRecord,
  WebhookDeliveryStore,
  WebhookSubscription,
  WebhookSubscriptionStore,
} from '@relay/events';

import { Prisma } from '../generated/prisma/client.ts';
import type { PrismaClient } from '../generated/prisma/client.ts';
import { createWebhookSecretCipher } from './webhook-secret.ts';

type SubscriptionRow = {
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

type DeliveryRow = {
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

type DeliveryAttemptRow = {
  id: string;
  deliveryId: string;
  attemptNumber: number;
  status: string;
  startedAt: Date;
  completedAt: Date | null;
  httpStatus: number | null;
  error: string | null;
};

const WEBHOOK_FAILURE_DISABLE_THRESHOLD = 8;

type OutboxClaimRow = { id: string; payload: unknown };
type DeliveryClaimRow = {
  id: string;
  attempts: number;
  payload: unknown;
  subscriptionId: string;
  url: string;
  secret: string;
};

export class PostgresWebhookStore implements WebhookSubscriptionStore, WebhookDeliveryStore {
  private readonly prisma: PrismaClient;
  private readonly secretCipher: ReturnType<typeof createWebhookSecretCipher>;

  constructor(prisma: PrismaClient, secretEncryptionKey: string) {
    this.prisma = prisma;
    this.secretCipher = createWebhookSecretCipher(secretEncryptionKey);
  }

  async create(input: CreateWebhookSubscriptionInput): Promise<WebhookSubscription> {
    const row = await this.prisma.webhookSubscription.create({
      data: {
        id: randomUUID(),
        url: input.url,
        description: input.description ?? null,
        secret: this.secretCipher.encrypt(input.secret),
        eventTypes: [...input.eventTypes],
        enabled: input.enabled,
        consecutiveFailures: 0,
        disabledReason: input.enabled ? null : 'manual',
      },
    });

    return toSubscription(row);
  }

  async get(id: string): Promise<WebhookSubscription | undefined> {
    const row = await this.prisma.webhookSubscription.findUnique({ where: { id } });

    return row === null ? undefined : toSubscription(row);
  }

  async list(limit: number, offset: number): Promise<readonly WebhookSubscription[]> {
    const rows = await this.prisma.webhookSubscription.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: limit,
      skip: offset,
    });

    return rows.map(toSubscription);
  }

  async update(
    id: string,
    input: UpdateWebhookSubscriptionInput,
  ): Promise<WebhookSubscription | undefined> {
    return this.prisma.$transaction(async (tx) => {
      const result = await tx.webhookSubscription.updateMany({
        where: { id },
        data: {
          ...(input.url === undefined ? {} : { url: input.url }),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(input.eventTypes === undefined ? {} : { eventTypes: [...input.eventTypes] }),
          ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
          ...(input.enabled === true
            ? { consecutiveFailures: 0, lastFailureAt: null, disabledReason: null }
            : input.enabled === false
              ? { disabledReason: 'manual' }
              : {}),
        },
      });

      if (result.count === 0) {
        return undefined;
      }

      if (input.enabled === false) {
        await this.cancelUndelivered(tx, id);
      }

      const row = await tx.webhookSubscription.findUnique({ where: { id } });

      return row === null ? undefined : toSubscription(row);
    });
  }

  async delete(id: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const result = await tx.webhookSubscription.updateMany({
        where: { id },
        data: { enabled: false, disabledReason: 'revoked' },
      });

      if (result.count === 0) {
        return false;
      }

      await this.cancelUndelivered(tx, id);

      return true;
    });
  }

  async listDeliveries(
    subscriptionId: string,
    limit: number,
    offset: number,
  ): Promise<readonly WebhookDeliveryRecord[]> {
    const rows = await this.prisma.webhookDelivery.findMany({
      where: { subscriptionId },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: limit,
      skip: offset,
    });

    return rows.map(toDelivery);
  }

  async listAttempts(
    subscriptionId: string,
    deliveryId: string,
    limit: number,
    offset: number,
  ): Promise<readonly WebhookDeliveryAttemptRecord[]> {
    const rows = await this.prisma.webhookDeliveryAttempt.findMany({
      where: { deliveryId, delivery: { is: { subscriptionId } } },
      orderBy: [{ attemptNumber: 'desc' }, { id: 'asc' }],
      take: limit,
      skip: offset,
    });

    return rows.map(toDeliveryAttempt);
  }

  async getQueueDepths(): Promise<{
    readonly outboxPending: number;
    readonly deliveriesPending: number;
  }> {
    const [outboxPending, deliveriesPending] = await Promise.all([
      this.prisma.outboxEvent.count({ where: { dispatchedAt: null } }),
      this.prisma.webhookDelivery.count({ where: { status: 'pending' } }),
    ]);

    return { outboxPending, deliveriesPending };
  }

  async dispatchOutbox(
    workerId: string,
    limit: number,
    leaseMilliseconds: number,
  ): Promise<number> {
    const claimed = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<OutboxClaimRow[]>(Prisma.sql`
        WITH candidates AS (
          SELECT id
          FROM outbox_events
          WHERE dispatched_at IS NULL
            AND (lease_until IS NULL OR lease_until < clock_timestamp())
          ORDER BY created_at ASC, id ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE outbox_events AS event
        SET lease_owner = ${workerId},
            lease_until = clock_timestamp() + (${leaseMilliseconds} * INTERVAL '1 millisecond'),
            attempts = event.attempts + 1
        FROM candidates
        WHERE event.id = candidates.id
        RETURNING event.id, event.payload
      `);

      const events = rows.map((row) => ({
        id: row.id,
        event: RelayEventSchema.parse(parseJson(row.payload)),
      }));
      const subscriptions = await tx.webhookSubscription.findMany({
        where: { enabled: true },
        select: { id: true, eventTypes: true },
      });
      const deliveries = events.flatMap(({ id, event }) =>
        subscriptions
          .filter((subscription) => subscription.eventTypes.includes(event.type))
          .map((subscription) => ({
            id: randomUUID(),
            eventId: id,
            subscriptionId: subscription.id,
            status: 'pending',
          })),
      );

      if (deliveries.length > 0) {
        await tx.webhookDelivery.createMany({ data: deliveries, skipDuplicates: true });
      }

      if (events.length > 0) {
        await tx.outboxEvent.updateMany({
          where: {
            id: { in: events.map(({ id }) => id) },
            leaseOwner: workerId,
            dispatchedAt: null,
          },
          data: { dispatchedAt: new Date(), leaseOwner: null, leaseUntil: null, lastError: null },
        });
      }

      return rows.length;
    });

    return claimed;
  }

  async claimDeliveries(
    workerId: string,
    limit: number,
    leaseMilliseconds: number,
  ): Promise<readonly ClaimedWebhookDelivery[]> {
    const rows = await this.prisma.$transaction(async (tx) => {
      await this.sweepDisabledDeliveries(tx);

      const claimed = await tx.$queryRaw<DeliveryClaimRow[]>(Prisma.sql`
        WITH candidates AS (
          SELECT delivery.id
          FROM webhook_deliveries AS delivery
          WHERE (
            delivery.status IN ('pending', 'retry')
            AND (delivery.next_attempt_at IS NULL OR delivery.next_attempt_at <= clock_timestamp())
          ) OR (
            delivery.status = 'delivering'
            AND (delivery.lease_until IS NULL OR delivery.lease_until < clock_timestamp())
          )
          ORDER BY delivery.created_at ASC, delivery.id ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE webhook_deliveries AS delivery
        SET status = 'delivering',
            lease_owner = ${workerId},
            lease_until = clock_timestamp() + (${leaseMilliseconds} * INTERVAL '1 millisecond'),
            attempts = delivery.attempts + 1
        FROM candidates, outbox_events AS event, webhook_subscriptions AS subscription
        WHERE delivery.id = candidates.id
          AND event.id = delivery.event_id
          AND subscription.id = delivery.subscription_id
          AND subscription.enabled = TRUE
        RETURNING delivery.id, delivery.attempts, event.payload,
          subscription.id AS "subscriptionId", subscription.url, subscription.secret
      `);

      for (const row of claimed) {
        await tx.webhookDeliveryAttempt.updateMany({
          where: {
            deliveryId: row.id,
            attemptNumber: { lt: row.attempts },
            status: 'pending',
          },
          data: {
            status: 'abandoned',
            completedAt: new Date(),
            error: 'Worker lease expired before the attempt completed',
          },
        });
      }

      if (claimed.length > 0) {
        await tx.webhookDeliveryAttempt.createMany({
          data: claimed.map((row) => ({
            id: randomUUID(),
            deliveryId: row.id,
            attemptNumber: row.attempts,
            status: 'pending',
          })),
          skipDuplicates: true,
        });
      }

      const legacySecrets = new Map<string, string>();

      for (const row of claimed) {
        if (!this.secretCipher.isEncrypted(row.secret)) {
          legacySecrets.set(row.subscriptionId, row.secret);
        }
      }

      for (const [subscriptionId, secret] of legacySecrets) {
        await tx.webhookSubscription.updateMany({
          where: { id: subscriptionId, secret },
          data: { secret: this.secretCipher.encrypt(secret) },
        });
      }

      return claimed;
    });

    return rows.map((row) => ({
      id: row.id,
      attempts: row.attempts,
      event: RelayEventSchema.parse(parseJson(row.payload)),
      subscriptionId: row.subscriptionId,
      url: row.url,
      secret: this.secretCipher.decrypt(row.secret),
    }));
  }

  async markDelivered(
    id: string,
    workerId: string,
    attemptNumber: number,
    deliveredAt: string,
    httpStatus: number,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.$executeRaw(Prisma.sql`
        UPDATE webhook_deliveries
        SET status = 'delivered',
            delivered_at = ${new Date(deliveredAt)},
            lease_owner = NULL,
            lease_until = NULL,
            next_attempt_at = NULL,
            last_error = NULL
        WHERE id = ${id}
          AND status = 'delivering'
          AND lease_owner = ${workerId}
          AND attempts = ${attemptNumber}
          AND lease_until > clock_timestamp()
      `);

      if (updated !== 1) {
        throw new Error(`Webhook delivery lease was lost: ${id}`);
      }

      const delivery = await tx.webhookDelivery.findUnique({
        where: { id },
        select: { subscriptionId: true },
      });

      if (delivery !== null) {
        await tx.webhookSubscription.updateMany({
          where: { id: delivery.subscriptionId, enabled: true },
          data: { consecutiveFailures: 0, lastFailureAt: null },
        });
      }

      const attempt = await tx.webhookDeliveryAttempt.updateMany({
        where: { deliveryId: id, attemptNumber, status: 'pending' },
        data: { status: 'succeeded', completedAt: new Date(deliveredAt), httpStatus },
      });

      if (attempt.count !== 1) {
        throw new Error(`Webhook delivery attempt was not pending: ${id}/${attemptNumber}`);
      }
    });
  }

  async scheduleRetry(
    id: string,
    workerId: string,
    attemptNumber: number,
    nextAttemptAt: string,
    error: string,
    terminal: boolean,
    httpStatus?: number,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.webhookDelivery.findUnique({
        where: { id },
        select: { subscription: { select: { id: true, enabled: true } } },
      });

      if (current === null) {
        throw new Error(`Unknown webhook delivery: ${id}`);
      }

      let subscriptionEnabled = current.subscription.enabled;
      let disabledByThreshold = false;

      if (subscriptionEnabled) {
        await tx.webhookSubscription.updateMany({
          where: { id: current.subscription.id, enabled: true },
          data: {
            consecutiveFailures: { increment: 1 },
            lastFailureAt: new Date(),
          },
        });
        const subscription = await tx.webhookSubscription.findUnique({
          where: { id: current.subscription.id },
          select: { enabled: true, consecutiveFailures: true },
        });

        if (subscription === null) {
          throw new Error(`Webhook subscription disappeared: ${current.subscription.id}`);
        }

        subscriptionEnabled = subscription.enabled;

        if (
          subscription.enabled &&
          subscription.consecutiveFailures >= WEBHOOK_FAILURE_DISABLE_THRESHOLD
        ) {
          await tx.webhookSubscription.updateMany({
            where: { id: current.subscription.id, enabled: true },
            data: { enabled: false, disabledReason: 'failure_threshold' },
          });
          subscriptionEnabled = false;
          disabledByThreshold = true;
        }
      }

      const deliveryTerminal = terminal || !subscriptionEnabled;
      const updated = await tx.$executeRaw(Prisma.sql`
        UPDATE webhook_deliveries
        SET status = ${deliveryTerminal ? 'dead' : 'retry'},
            next_attempt_at = ${deliveryTerminal ? null : new Date(nextAttemptAt)},
            lease_owner = NULL,
            lease_until = NULL,
            last_error = ${error.slice(0, 2_000)}
        WHERE id = ${id}
          AND status = 'delivering'
          AND lease_owner = ${workerId}
          AND attempts = ${attemptNumber}
          AND lease_until > clock_timestamp()
      `);

      if (updated !== 1) {
        throw new Error(`Webhook delivery lease was lost: ${id}`);
      }

      const attempt = await tx.webhookDeliveryAttempt.updateMany({
        where: { deliveryId: id, attemptNumber, status: 'pending' },
        data: {
          status: terminal ? 'dead' : 'retry',
          completedAt: new Date(),
          error: error.slice(0, 2_000),
          ...(httpStatus === undefined ? {} : { httpStatus }),
        },
      });

      if (attempt.count !== 1) {
        throw new Error(`Webhook delivery attempt was not pending: ${id}/${attemptNumber}`);
      }

      if (disabledByThreshold) {
        await this.cancelUndelivered(tx, current.subscription.id);
      }
    });
  }

  private async sweepDisabledDeliveries(tx: Prisma.TransactionClient): Promise<void> {
    const deliveries = await tx.$queryRaw<
      Array<{ id: string; attempts: number; status: string }>
    >(Prisma.sql`
      SELECT delivery.id, delivery.attempts, delivery.status
      FROM webhook_deliveries AS delivery
      INNER JOIN webhook_subscriptions AS subscription
        ON subscription.id = delivery.subscription_id
      WHERE subscription.enabled = FALSE
        AND (
          delivery.status IN ('pending', 'retry')
          OR (
            delivery.status = 'delivering'
            AND (delivery.lease_until IS NULL OR delivery.lease_until < clock_timestamp())
          )
        )
      FOR UPDATE OF delivery SKIP LOCKED
    `);
    const deliveryIds = deliveries.map(({ id }) => id);

    if (deliveryIds.length === 0) {
      return;
    }

    await tx.webhookDelivery.updateMany({
      where: { id: { in: deliveryIds } },
      data: {
        status: 'dead',
        nextAttemptAt: null,
        leaseOwner: null,
        leaseUntil: null,
        lastError: 'Subscription was disabled before delivery',
      },
    });

    for (const delivery of deliveries) {
      if (delivery.status === 'delivering') {
        await tx.webhookDeliveryAttempt.updateMany({
          where: {
            deliveryId: delivery.id,
            attemptNumber: delivery.attempts,
            status: 'pending',
          },
          data: {
            status: 'abandoned',
            completedAt: new Date(),
            error: 'Subscription was disabled before delivery completed',
          },
        });
      }
    }
  }

  private async cancelUndelivered(
    tx: Prisma.TransactionClient,
    subscriptionId: string,
  ): Promise<void> {
    const deliveries = await tx.$queryRaw<
      Array<{ id: string; attempts: number; status: string }>
    >(Prisma.sql`
      SELECT id, attempts, status
      FROM webhook_deliveries
      WHERE subscription_id = ${subscriptionId}
        AND (
          status IN ('pending', 'retry')
          OR (
            status = 'delivering'
            AND (lease_until IS NULL OR lease_until < clock_timestamp())
          )
        )
      FOR UPDATE
    `);
    const deliveryIds = deliveries.map(({ id }) => id);

    if (deliveryIds.length === 0) {
      return;
    }

    await tx.webhookDelivery.updateMany({
      where: { id: { in: deliveryIds } },
      data: {
        status: 'dead',
        nextAttemptAt: null,
        leaseOwner: null,
        leaseUntil: null,
        lastError: 'Subscription was disabled before delivery',
      },
    });

    for (const delivery of deliveries) {
      if (delivery.status === 'delivering') {
        await tx.webhookDeliveryAttempt.updateMany({
          where: {
            deliveryId: delivery.id,
            attemptNumber: delivery.attempts,
            status: 'pending',
          },
          data: {
            status: 'abandoned',
            completedAt: new Date(),
            error: 'Subscription was disabled before delivery completed',
          },
        });
      }
    }
  }
}

function toSubscription(row: SubscriptionRow): WebhookSubscription {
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

function toDelivery(row: DeliveryRow): WebhookDeliveryRecord {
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

function toDeliveryAttempt(row: DeliveryAttemptRow): WebhookDeliveryAttemptRecord {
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

function parseJson(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}
