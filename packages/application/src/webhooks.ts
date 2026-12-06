import { randomBytes } from 'node:crypto';

import { WebhookSubscriptionInputSchema, WebhookSubscriptionUpdateSchema } from '@relay/events';
import type {
  WebhookDeliveryAttemptRecord,
  WebhookDeliveryRecord,
  WebhookSubscription,
  WebhookSubscriptionStore,
} from '@relay/events';

export interface CreatedWebhookSubscription extends WebhookSubscription {
  readonly secret: string;
}

export class WebhookApplicationService {
  private readonly store: WebhookSubscriptionStore;

  constructor(store: WebhookSubscriptionStore) {
    this.store = store;
  }

  async create(input: unknown): Promise<CreatedWebhookSubscription> {
    const parsed = WebhookSubscriptionInputSchema.parse(input);
    const secret = `whsec_${randomBytes(32).toString('base64url')}`;
    const subscription = await this.store.create({
      url: parsed.url,
      ...(parsed.description === undefined ? {} : { description: parsed.description }),
      eventTypes: parsed.eventTypes,
      enabled: parsed.enabled,
      secret,
    });

    return { ...subscription, secret };
  }

  get(id: string): Promise<WebhookSubscription | undefined> {
    return this.store.get(id);
  }

  list(limit: number, offset: number): Promise<readonly WebhookSubscription[]> {
    return this.store.list(limit, offset);
  }

  update(id: string, input: unknown): Promise<WebhookSubscription | undefined> {
    return this.store.update(id, WebhookSubscriptionUpdateSchema.parse(input));
  }

  revoke(id: string): Promise<boolean> {
    return this.store.delete(id);
  }

  listAttempts(
    subscriptionId: string,
    deliveryId: string,
    limit: number,
    offset: number,
  ): Promise<readonly WebhookDeliveryAttemptRecord[]> {
    return this.store.listAttempts(subscriptionId, deliveryId, limit, offset);
  }

  listDeliveries(
    id: string,
    limit: number,
    offset: number,
  ): Promise<readonly WebhookDeliveryRecord[]> {
    return this.store.listDeliveries(id, limit, offset);
  }
}
