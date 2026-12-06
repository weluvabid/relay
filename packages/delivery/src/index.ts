import { createHmac, randomUUID } from 'node:crypto';

import type { ClaimedWebhookDelivery, WebhookDeliveryStore } from '@relay/events';

export interface WebhookDispatcherOptions {
  readonly workerId: string;
  readonly batchSize?: number;
  readonly concurrency?: number;
  readonly leaseMilliseconds?: number;
  readonly requestTimeoutMilliseconds?: number;
  readonly maxAttempts?: number;
  readonly baseRetryMilliseconds?: number;
  readonly maxRetryMilliseconds?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
  readonly random?: () => number;
}

export interface WebhookDispatchResult {
  readonly eventsDispatched: number;
  readonly deliveriesClaimed: number;
  readonly delivered: number;
  readonly retried: number;
  readonly dead: number;
}

const DEFAULTS = {
  batchSize: 50,
  concurrency: 8,
  leaseMilliseconds: 30_000,
  requestTimeoutMilliseconds: 10_000,
  maxAttempts: 8,
  baseRetryMilliseconds: 1_000,
  maxRetryMilliseconds: 3_600_000,
} as const;

export class WebhookDispatcher {
  private readonly store: WebhookDeliveryStore;
  private running = false;
  private readonly options: Required<Omit<WebhookDispatcherOptions, 'fetch' | 'now' | 'random'>> & {
    fetch: typeof fetch;
    now: () => Date;
    random: () => number;
  };

  constructor(store: WebhookDeliveryStore, options: WebhookDispatcherOptions) {
    if (options.workerId.trim().length === 0) {
      throw new TypeError('Webhook dispatcher workerId must not be empty');
    }

    this.store = store;
    this.options = {
      workerId: `${options.workerId}:${randomUUID()}`,
      batchSize: options.batchSize ?? DEFAULTS.batchSize,
      concurrency: options.concurrency ?? DEFAULTS.concurrency,
      leaseMilliseconds: options.leaseMilliseconds ?? DEFAULTS.leaseMilliseconds,
      requestTimeoutMilliseconds:
        options.requestTimeoutMilliseconds ?? DEFAULTS.requestTimeoutMilliseconds,
      maxAttempts: options.maxAttempts ?? DEFAULTS.maxAttempts,
      baseRetryMilliseconds: options.baseRetryMilliseconds ?? DEFAULTS.baseRetryMilliseconds,
      maxRetryMilliseconds: options.maxRetryMilliseconds ?? DEFAULTS.maxRetryMilliseconds,
      fetch: options.fetch ?? globalThis.fetch,
      now: options.now ?? (() => new Date()),
      random: options.random ?? Math.random,
    };

    for (const [name, value] of Object.entries(this.options)) {
      if (typeof value === 'number' && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new RangeError(`${name} must be a positive safe integer`);
      }
    }
  }

  async runOnce(): Promise<WebhookDispatchResult> {
    if (this.running) {
      throw new Error('Webhook dispatcher runOnce is already active');
    }

    this.running = true;

    try {
      const eventsDispatched = await this.store.dispatchOutbox(
        this.options.workerId,
        this.options.batchSize,
        this.options.leaseMilliseconds,
      );
      const deliveries = await this.store.claimDeliveries(
        this.options.workerId,
        Math.min(this.options.batchSize, this.options.concurrency),
        this.options.leaseMilliseconds,
      );
      let delivered = 0;
      let retried = 0;
      let dead = 0;
      let nextIndex = 0;

      const workers = Array.from(
        { length: Math.min(this.options.concurrency, deliveries.length) },
        async () => {
          while (nextIndex < deliveries.length) {
            const index = nextIndex;

            nextIndex += 1;
            const delivery = deliveries[index];

            if (delivery === undefined) {
              continue;
            }

            const outcome = await this.deliver(delivery);

            if (outcome === 'delivered') {
              delivered += 1;
            } else if (outcome === 'retry') {
              retried += 1;
            } else {
              dead += 1;
            }
          }
        },
      );

      await Promise.all(workers);

      return {
        eventsDispatched,
        deliveriesClaimed: deliveries.length,
        delivered,
        retried,
        dead,
      };
    } finally {
      this.running = false;
    }
  }

  private async deliver(delivery: ClaimedWebhookDelivery): Promise<'delivered' | 'retry' | 'dead'> {
    const body = JSON.stringify(delivery.event);
    const timestamp = Math.floor(this.options.now().getTime() / 1_000).toString();
    const signature = createHmac('sha256', delivery.secret)
      .update(`${timestamp}.${body}`)
      .digest('hex');

    try {
      const response = await this.options.fetch(delivery.url, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(this.options.requestTimeoutMilliseconds),
        headers: {
          'content-type': 'application/json',
          'user-agent': 'Relay-Webhooks/1.0',
          'x-relay-event-id': delivery.event.id,
          'x-relay-delivery-id': delivery.id,
          'x-relay-timestamp': timestamp,
          'x-relay-signature': `sha256=${signature}`,
        },
        body,
      });

      if (response.body !== null) {
        await response.body.cancel();
      }

      if (response.status >= 200 && response.status < 300) {
        await this.store.markDelivered(
          delivery.id,
          this.options.workerId,
          delivery.attempts,
          this.options.now().toISOString(),
          response.status,
        );

        return 'delivered';
      }

      const retryable =
        response.status === 408 ||
        response.status === 425 ||
        response.status === 429 ||
        response.status >= 500;
      const retryAfter = parseRetryAfter(response.headers.get('retry-after'), this.options.now());

      return this.fail(
        delivery,
        `Webhook endpoint returned HTTP ${response.status}`,
        retryable,
        retryAfter,
        response.status,
      );
    } catch (error) {
      return this.fail(delivery, errorMessage(error), true);
    }
  }

  private async fail(
    delivery: ClaimedWebhookDelivery,
    message: string,
    retryable: boolean,
    retryAfter?: number,
    httpStatus?: number,
  ): Promise<'retry' | 'dead'> {
    const terminal = !retryable || delivery.attempts >= this.options.maxAttempts;
    const exponential = Math.min(
      this.options.maxRetryMilliseconds,
      this.options.baseRetryMilliseconds * 2 ** Math.min(delivery.attempts - 1, 20),
    );
    const jittered = Math.floor(exponential * (0.5 + this.options.random() * 0.5));
    const delay = Math.min(this.options.maxRetryMilliseconds, Math.max(retryAfter ?? 0, jittered));
    const nextAttemptAt = new Date(this.options.now().getTime() + delay).toISOString();

    await this.store.scheduleRetry(
      delivery.id,
      this.options.workerId,
      delivery.attempts,
      nextAttemptAt,
      message,
      terminal,
      httpStatus,
    );

    return terminal ? 'dead' : 'retry';
  }
}

function parseRetryAfter(value: string | null, now: Date): number | undefined {
  if (value === null) {
    return undefined;
  }

  const seconds = Number(value);

  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.floor(seconds * 1_000);
  }

  const date = Date.parse(value);

  return Number.isNaN(date) ? undefined : Math.max(0, date - now.getTime());
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Webhook delivery failed with an unknown error';
}
