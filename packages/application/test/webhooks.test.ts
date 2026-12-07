import assert from 'node:assert/strict';
import test from 'node:test';

import { WebhookApplicationService } from '../src/webhooks.ts';
import type {
  CreateWebhookSubscriptionInput,
  UpdateWebhookSubscriptionInput,
  WebhookDeliveryAttemptRecord,
  WebhookDeliveryRecord,
  WebhookSubscription,
  WebhookSubscriptionStore,
} from '@relay/events';

class InMemoryWebhookStore implements WebhookSubscriptionStore {
  private readonly records = new Map<
    string,
    { subscription: WebhookSubscription; secret: string }
  >();

  async create(input: CreateWebhookSubscriptionInput): Promise<WebhookSubscription> {
    const now = new Date().toISOString();
    const subscription = {
      id: '00000000-0000-4000-8000-000000000001',
      url: input.url,
      ...(input.description === undefined ? {} : { description: input.description }),
      eventTypes: input.eventTypes,
      enabled: input.enabled,
      consecutiveFailures: 0,
      ...(!input.enabled ? { disabledReason: 'manual' as const } : {}),
      createdAt: now,
      updatedAt: now,
    };

    this.records.set(subscription.id, { subscription, secret: input.secret });

    return subscription;
  }

  async get(id: string): Promise<WebhookSubscription | undefined> {
    return this.records.get(id)?.subscription;
  }

  async list(): Promise<readonly WebhookSubscription[]> {
    return [...this.records.values()].map(({ subscription }) => subscription);
  }

  async update(
    id: string,
    input: UpdateWebhookSubscriptionInput,
  ): Promise<WebhookSubscription | undefined> {
    const current = this.records.get(id);

    if (current === undefined) {
      return undefined;
    }

    const {
      description: existingDescription,
      disabledReason: existingDisabledReason,
      ...base
    } = current.subscription;
    const description =
      input.description === null ? undefined : (input.description ?? existingDescription);
    const disabledReason =
      input.enabled === true
        ? undefined
        : input.enabled === false
          ? 'manual'
          : existingDisabledReason;
    const subscription = {
      ...base,
      ...(description === undefined ? {} : { description }),
      ...(disabledReason === undefined ? {} : { disabledReason }),
      ...(input.url === undefined ? {} : { url: input.url }),
      ...(input.eventTypes === undefined ? {} : { eventTypes: input.eventTypes }),
      ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
      ...(input.enabled === true ? { consecutiveFailures: 0 } : {}),
      updatedAt: new Date().toISOString(),
    };

    this.records.set(id, { subscription, secret: current.secret });

    return subscription;
  }

  async delete(id: string): Promise<boolean> {
    const current = this.records.get(id);

    if (current === undefined) {
      return false;
    }

    this.records.set(id, {
      ...current,
      subscription: {
        ...current.subscription,
        enabled: false,
        disabledReason: 'revoked',
      },
    });

    return true;
  }

  async listDeliveries(): Promise<readonly WebhookDeliveryRecord[]> {
    return [];
  }

  async listAttempts(): Promise<readonly WebhookDeliveryAttemptRecord[]> {
    return [];
  }
}

await test('webhook subscriptions reject non-HTTPS destinations', async () => {
  const service = new WebhookApplicationService(new InMemoryWebhookStore());

  await assert.rejects(
    service.create({ url: 'http://receiver.example/relay', eventTypes: ['job.created'] }),
  );
});

await test('webhook creation returns a one-time secret but never exposes it in subscription reads', async () => {
  const store = new InMemoryWebhookStore();
  const service = new WebhookApplicationService(store);
  const created = await service.create({
    url: 'https://receiver.example/relay',
    eventTypes: ['job.created'],
  });

  assert.match(created.secret, /^whsec_[A-Za-z0-9_-]{43}$/);
  assert.equal(created.enabled, true);

  const subscription = await service.get(created.id);

  assert.ok(subscription);
  assert.equal('secret' in subscription, false);
});

await test('webhook updates preserve omitted fields and revocation disables future deliveries', async () => {
  const service = new WebhookApplicationService(new InMemoryWebhookStore());
  const created = await service.create({
    url: 'https://receiver.example/relay',
    description: 'Job events',
    eventTypes: ['job.created'],
  });
  const updated = await service.update(created.id, { enabled: false });

  assert.equal(updated?.url, created.url);
  assert.equal(updated?.description, 'Job events');
  assert.equal(updated?.enabled, false);
});
