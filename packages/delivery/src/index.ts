import { createHmac, randomUUID } from 'node:crypto';

import type { ClaimedWebhookDelivery, WebhookDeliveryStore } from '@relay/events';
import { createSafeWebhookFetch, WebhookDestinationError } from './safe-fetch.ts';

export {
  createSafeWebhookFetch,
  isPublicWebhookAddress,
  WebhookDestinationError,
} from './safe-fetch.ts';

export interface WebhookDispatcherOptions {
  readonly workerId: string;
  readonly batchSize?: number;
  readonly concurrency?: number;
  readonly leaseMilliseconds?: number;
  readonly requestTimeoutMilliseconds?: number;
  readonly leaseSafetyMarginMilliseconds?: number;
  readonly maxAttempts?: number;
  readonly baseRetryMilliseconds?: number;
  readonly maxRetryMilliseconds?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
  readonly random?: () => number;
  readonly onDeliveryResult?: (result: {
    readonly outcome: 'delivered' | 'retry' | 'dead';
    readonly deliveryId: string;
    readonly eventId: string;
    readonly subscriptionId: string;
    readonly durationMilliseconds: number;
  }) => void;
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
  leaseSafetyMarginMilliseconds: 5_000,
  maxAttempts: 8,
  baseRetryMilliseconds: 1_000,
  maxRetryMilliseconds: 3_600_000,
} as const;

export class WebhookDispatcher {
  private readonly store: WebhookDeliveryStore;
  private running = false;
  private readonly options: Required<
    Omit<WebhookDispatcherOptions, 'fetch' | 'now' | 'random' | 'onDeliveryResult'>
  > & {
    fetch: typeof fetch;
    now: () => Date;
    random: () => number;
    onDeliveryResult?: WebhookDispatcherOptions['onDeliveryResult'];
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
      leaseSafetyMarginMilliseconds:
        options.leaseSafetyMarginMilliseconds ?? DEFAULTS.leaseSafetyMarginMilliseconds,
      maxAttempts: options.maxAttempts ?? DEFAULTS.maxAttempts,
      baseRetryMilliseconds: options.baseRetryMilliseconds ?? DEFAULTS.baseRetryMilliseconds,
      maxRetryMilliseconds: options.maxRetryMilliseconds ?? DEFAULTS.maxRetryMilliseconds,
      fetch: options.fetch ?? createSafeWebhookFetch(),
      now: options.now ?? (() => new Date()),
      random: options.random ?? Math.random,
      ...(options.onDeliveryResult === undefined
        ? {}
        : { onDeliveryResult: options.onDeliveryResult }),
    };

    for (const [name, value] of Object.entries(this.options)) {
      if (typeof value === 'number' && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new RangeError(`${name} must be a positive safe integer`);
      }
    }

    if (
      this.options.requestTimeoutMilliseconds + this.options.leaseSafetyMarginMilliseconds >=
      this.options.leaseMilliseconds
    ) {
      throw new RangeError(
        'requestTimeoutMilliseconds plus leaseSafetyMarginMilliseconds must be less than leaseMilliseconds',
      );
    }
  }

  async runOnce(signal?: AbortSignal): Promise<WebhookDispatchResult> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Webhook dispatch aborted', 'AbortError');
    }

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

      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Webhook dispatch aborted', 'AbortError');
      }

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

            const outcome = await this.deliver(delivery, signal);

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

      const settled = await Promise.allSettled(workers);
      const failures = settled.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );

      if (failures.length > 0) {
        throw new AggregateError(failures, 'One or more webhook delivery tasks failed');
      }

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

  private async deliver(
    delivery: ClaimedWebhookDelivery,
    shutdownSignal?: AbortSignal,
  ): Promise<'delivered' | 'retry' | 'dead'> {
    const startedAt = performance.now();
    let outcome: 'delivered' | 'retry' | 'dead' | undefined;
    const body = JSON.stringify(delivery.event);
    const timestamp = Math.floor(this.options.now().getTime() / 1_000).toString();
    const signature = createHmac('sha256', delivery.secret)
      .update(`${timestamp}.${body}`)
      .digest('hex');

    try {
      let response: Response;

      // Only transport failures are converted into retry outcomes. Persistence
      // failures below must escape so the dispatcher can report them accurately.
      try {
        response = await this.options.fetch(delivery.url, {
          method: 'POST',
          redirect: 'manual',
          signal:
            shutdownSignal === undefined
              ? AbortSignal.timeout(this.options.requestTimeoutMilliseconds)
              : AbortSignal.any([
                  shutdownSignal,
                  AbortSignal.timeout(this.options.requestTimeoutMilliseconds),
                ]),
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
      } catch (error) {
        outcome = await this.fail(
          delivery,
          errorMessage(error),
          !(error instanceof WebhookDestinationError),
        );

        return outcome;
      }

      if (response.body !== null) {
        await response.body.cancel().catch(() => undefined);
      }

      if (response.status >= 200 && response.status < 300) {
        // A failed state transition is a persistence failure, not a webhook
        // transport failure. Let it reject so runOnce can aggregate it after
        // all concurrent delivery workers have settled.
        await this.store.markDelivered(
          delivery.id,
          this.options.workerId,
          delivery.attempts,
          this.options.now().toISOString(),
          response.status,
        );

        outcome = 'delivered';

        return outcome;
      }

      const retryable =
        response.status === 408 ||
        response.status === 425 ||
        response.status === 429 ||
        response.status >= 500;
      const retryAfter = parseRetryAfter(response.headers.get('retry-after'), this.options.now());

      outcome = await this.fail(
        delivery,
        `Webhook endpoint returned HTTP ${response.status}`,
        retryable,
        retryAfter,
        response.status,
      );

      return outcome;
    } finally {
      if (outcome !== undefined) {
        try {
          this.options.onDeliveryResult?.({
            outcome,
            deliveryId: delivery.id,
            eventId: delivery.event.id,
            subscriptionId: delivery.subscriptionId,
            durationMilliseconds: performance.now() - startedAt,
          });
        } catch {
          // Observability callbacks must never change webhook delivery outcomes.
        }
      }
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
