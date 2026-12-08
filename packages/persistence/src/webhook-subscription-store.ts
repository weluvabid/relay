import { randomUUID } from 'node:crypto';

import type {
  CreateWebhookSubscriptionInput,
  UpdateWebhookSubscriptionInput,
  WebhookSubscription,
  WebhookSubscriptionStore,
} from '@relay/events';

import { Prisma } from '../generated/prisma/client.ts';
import type { PrismaClient } from '../generated/prisma/client.ts';
import { createWebhookSecretCipher } from './webhook-secret.ts';
import type { WebhookSecretCipherOptions } from './webhook-secret.ts';
import { toSubscription } from './webhook-mappers.ts';

export class PostgresWebhookSubscriptionStore implements Omit<
  WebhookSubscriptionStore,
  'listDeliveries' | 'listAttempts'
> {
  protected readonly prisma: PrismaClient;
  protected readonly secretCipher: ReturnType<typeof createWebhookSecretCipher>;

  constructor(
    prisma: PrismaClient,
    secretEncryptionKey: string,
    secretCipherOptions: WebhookSecretCipherOptions = {},
  ) {
    this.prisma = prisma;
    this.secretCipher = createWebhookSecretCipher(secretEncryptionKey, secretCipherOptions);
  }

  async rotateStoredSecrets(limit = 500): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5_000) {
      throw new RangeError('Webhook secret rotation batch size must be between 1 and 5000');
    }

    const activePrefix = `enc:v2:${this.secretCipher.activeKeyId}:`;

    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string; secret: string }>>(Prisma.sql`
        SELECT id, secret
        FROM webhook_subscriptions
        WHERE left(secret, char_length(${activePrefix})) <> ${activePrefix}
        ORDER BY created_at ASC, id ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      `);

      for (const row of rows) {
        const plaintext = this.secretCipher.decrypt(row.secret);

        await tx.webhookSubscription.updateMany({
          where: { id: row.id, secret: row.secret },
          data: { secret: this.secretCipher.encrypt(plaintext) },
        });
      }

      return rows.length;
    });
  }

  async countSecretsNeedingRotation(): Promise<number> {
    const activePrefix = `enc:v2:${this.secretCipher.activeKeyId}:`;
    const rows = await this.prisma.$queryRaw<Array<{ count: number }>>(Prisma.sql`
      SELECT COUNT(*)::int AS count
      FROM webhook_subscriptions
      WHERE left(secret, char_length(${activePrefix})) <> ${activePrefix}
    `);

    return rows[0]?.count ?? 0;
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

  protected async cancelUndelivered(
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
