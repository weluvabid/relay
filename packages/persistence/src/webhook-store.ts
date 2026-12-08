import { randomUUID } from 'node:crypto';

import { RelayEventSchema } from '@relay/events';
import type {
  ClaimedWebhookDelivery,
  RelayEvent,
  WebhookDeliveryAttemptRecord,
  WebhookDeliveryRecord,
  WebhookDeliveryStore,
  WebhookSubscriptionStore,
} from '@relay/events';

import { Prisma } from '../generated/prisma/client.ts';
import { parseJson, toDelivery, toDeliveryAttempt } from './webhook-mappers.ts';
import type { DeliveryClaimRow, OutboxClaimRow } from './webhook-mappers.ts';
import { PostgresWebhookSubscriptionStore } from './webhook-subscription-store.ts';

const WEBHOOK_FAILURE_DISABLE_THRESHOLD = 8;
const DISABLED_DELIVERY_SWEEP_BATCH_SIZE = 500;

export class PostgresWebhookStore
  extends PostgresWebhookSubscriptionStore
  implements WebhookSubscriptionStore, WebhookDeliveryStore
{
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

  async pruneHistory(input: {
    readonly deliveriesBefore: string;
    readonly eventsBefore: string;
    readonly limit?: number;
  }): Promise<{ readonly deliveriesDeleted: number; readonly eventsDeleted: number }> {
    const limit = input.limit ?? 500;
    const deliveriesBefore = new Date(input.deliveriesBefore);
    const eventsBefore = new Date(input.eventsBefore);

    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 5_000 ||
      Number.isNaN(deliveriesBefore.getTime()) ||
      Number.isNaN(eventsBefore.getTime())
    ) {
      throw new RangeError('Webhook retention bounds are invalid');
    }

    return this.prisma.$transaction(async (tx) => {
      const deletedDeliveries = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        WITH candidates AS (
          SELECT id
          FROM webhook_deliveries
          WHERE status IN ('delivered', 'dead')
            AND created_at < ${deliveriesBefore}
          ORDER BY created_at ASC, id ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM webhook_deliveries AS delivery
        USING candidates
        WHERE delivery.id = candidates.id
        RETURNING delivery.id
      `);

      const deletedEvents = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        WITH candidates AS (
          SELECT event.id
          FROM outbox_events AS event
          WHERE event.created_at < ${eventsBefore}
            AND (event.dispatched_at IS NOT NULL OR event.dead_lettered_at IS NOT NULL)
            AND NOT EXISTS (
              SELECT 1
              FROM webhook_deliveries AS delivery
              WHERE delivery.event_id = event.id
            )
          ORDER BY event.created_at ASC, event.id ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM outbox_events AS event
        USING candidates
        WHERE event.id = candidates.id
        RETURNING event.id
      `);

      return {
        deliveriesDeleted: deletedDeliveries.length,
        eventsDeleted: deletedEvents.length,
      };
    });
  }

  async getQueueDepths(): Promise<{
    readonly outboxPending: number;
    readonly outboxDeadLettered: number;
    readonly deliveriesPending: number;
  }> {
    const [outboxPending, outboxDeadLettered, deliveriesPending] = await Promise.all([
      this.prisma.outboxEvent.count({
        where: { dispatchedAt: null, deadLetteredAt: null },
      }),
      this.prisma.outboxEvent.count({ where: { deadLetteredAt: { not: null } } }),
      this.prisma.webhookDelivery.count({
        where: { status: { in: ['pending', 'retry', 'delivering'] } },
      }),
    ]);

    return { outboxPending, outboxDeadLettered, deliveriesPending };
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
            AND dead_lettered_at IS NULL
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
        RETURNING event.id, event.event_type AS "eventType", event.version,
          event.aggregate_type AS "aggregateType", event.aggregate_id AS "aggregateId",
          event.occurred_at AS "occurredAt", event.payload
      `);

      const events: Array<{ readonly id: string; readonly event: RelayEvent }> = [];
      const invalidEvents: Array<{ readonly id: string; readonly error: string }> = [];

      for (const row of rows) {
        try {
          const event = RelayEventSchema.parse(parseJson(row.payload));

          if (
            row.id !== event.id ||
            row.eventType !== event.type ||
            row.version !== event.version ||
            row.aggregateType !== event.aggregate.type ||
            row.aggregateId !== event.aggregate.id ||
            row.occurredAt.getTime() !== new Date(event.occurredAt).getTime()
          ) {
            throw new Error('Outbox metadata does not match the event payload');
          }

          events.push({ id: row.id, event });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);

          invalidEvents.push({
            id: row.id,
            error: `Invalid outbox event payload: ${message}`.slice(0, 2_000),
          });
        }
      }

      for (const invalidEvent of invalidEvents) {
        const updated = await tx.outboxEvent.updateMany({
          where: {
            id: invalidEvent.id,
            leaseOwner: workerId,
            dispatchedAt: null,
            deadLetteredAt: null,
          },
          data: {
            deadLetteredAt: new Date(),
            leaseOwner: null,
            leaseUntil: null,
            lastError: invalidEvent.error,
          },
        });

        if (updated.count !== 1) {
          throw new Error(`Outbox event lease was lost while dead-lettering: ${invalidEvent.id}`);
        }
      }

      if (events.length > 0) {
        // Filter at the database boundary; the GIN array index supports hasSome.
        const eventTypes = [...new Set(events.map(({ event }) => event.type))];
        const eventTypeSet = new Set<string>(eventTypes);
        const subscriptions = await tx.webhookSubscription.findMany({
          where: { enabled: true, eventTypes: { hasSome: eventTypes } },
          select: { id: true, eventTypes: true },
        });
        const subscriptionsByEventType = new Map<string, typeof subscriptions>();

        for (const subscription of subscriptions) {
          for (const eventType of new Set(subscription.eventTypes)) {
            if (!eventTypeSet.has(eventType)) {
              continue;
            }

            const matching = subscriptionsByEventType.get(eventType) ?? [];

            matching.push(subscription);
            subscriptionsByEventType.set(eventType, matching);
          }
        }

        const deliveries = events.flatMap(({ id, event }) =>
          (subscriptionsByEventType.get(event.type) ?? []).map((subscription) => ({
            id: randomUUID(),
            eventId: id,
            subscriptionId: subscription.id,
            status: 'pending',
          })),
        );

        if (deliveries.length > 0) {
          await tx.webhookDelivery.createMany({ data: deliveries, skipDuplicates: true });
        }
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

      return events.length;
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

      const secretsBySubscription = new Map<string, string>();
      const secretsToRotate = new Map<
        string,
        { readonly stored: string; readonly plaintext: string }
      >();

      for (const row of claimed) {
        if (secretsBySubscription.has(row.subscriptionId)) {
          continue;
        }

        const plaintext = this.secretCipher.decrypt(row.secret);

        secretsBySubscription.set(row.subscriptionId, plaintext);

        if (this.secretCipher.needsRotation(row.secret)) {
          secretsToRotate.set(row.subscriptionId, { stored: row.secret, plaintext });
        }
      }

      for (const [subscriptionId, secret] of secretsToRotate) {
        await tx.webhookSubscription.updateMany({
          where: { id: subscriptionId, secret: secret.stored },
          data: { secret: this.secretCipher.encrypt(secret.plaintext) },
        });
      }

      return claimed.map((row) => ({
        ...row,
        secret:
          secretsBySubscription.get(row.subscriptionId) ?? this.secretCipher.decrypt(row.secret),
      }));
    });

    return rows.map((row) => ({
      id: row.id,
      attempts: row.attempts,
      event: RelayEventSchema.parse(parseJson(row.payload)),
      subscriptionId: row.subscriptionId,
      url: row.url,
      secret: row.secret,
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
      ORDER BY delivery.created_at ASC, delivery.id ASC
      LIMIT ${DISABLED_DELIVERY_SWEEP_BATCH_SIZE}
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

    const expiredDeliveryIds = deliveries
      .filter((delivery) => delivery.status === 'delivering')
      .map((delivery) => delivery.id);

    if (expiredDeliveryIds.length > 0) {
      await tx.webhookDeliveryAttempt.updateMany({
        where: { deliveryId: { in: expiredDeliveryIds }, status: 'pending' },
        data: {
          status: 'abandoned',
          completedAt: new Date(),
          error: 'Subscription was disabled before delivery completed',
        },
      });
    }
  }
}
