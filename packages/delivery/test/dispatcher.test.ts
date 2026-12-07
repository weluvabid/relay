import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import test from 'node:test';

import { WebhookDispatcher } from '../src/index.ts';
import type { ClaimedWebhookDelivery, WebhookDeliveryStore } from '@relay/events';

const event = {
  id: randomUUID(),
  type: 'job.created' as const,
  version: 1 as const,
  occurredAt: '2026-12-06T12:00:00.000Z',
  aggregate: { type: 'job' as const, id: 'ashby:acme:role-1' },
  data: {
    job: {
      source: {
        provider: 'ashby' as const,
        boardId: 'acme',
        externalId: 'role-1',
        canonicalUrl: 'https://jobs.ashbyhq.com/acme/role-1',
      },
      title: 'Senior Engineer',
      employmentType: 'FULL_TIME' as const,
      locations: [],
      applicationUrl: 'https://jobs.ashbyhq.com/acme/role-1',
    },
  },
};

function createStore(delivery: ClaimedWebhookDelivery) {
  const calls: { delivered: string[]; retries: Array<{ id: string; terminal: boolean }> } = {
    delivered: [],
    retries: [],
  };
  const store: WebhookDeliveryStore = {
    async dispatchOutbox() {
      return 0;
    },
    async claimDeliveries() {
      return [delivery];
    },
    async markDelivered(id) {
      calls.delivered.push(id);
    },
    async scheduleRetry(id, _workerId, _attemptNumber, _nextAttemptAt, _error, terminal) {
      calls.retries.push({ id, terminal });
    },
  };

  return { store, calls };
}

await test('webhook delivery signs the exact payload and records success', async () => {
  const delivery: ClaimedWebhookDelivery = {
    id: randomUUID(),
    event,
    subscriptionId: randomUUID(),
    url: 'https://receiver.example/webhooks',
    secret: 'test-secret',
    attempts: 1,
  };
  const { store, calls } = createStore(delivery);
  const now = new Date('2026-12-06T12:00:00.000Z');
  const observed: Array<{ outcome: string; durationMilliseconds: number }> = [];
  const dispatcher = new WebhookDispatcher(store, {
    workerId: 'worker-1',
    now: () => now,
    onDeliveryResult: (result) => {
      observed.push(result);
      throw new Error('metrics unavailable');
    },
    fetch: async (_url, init) => {
      const body = String(init?.body);
      const timestamp = String(new Headers(init?.headers).get('x-relay-timestamp'));
      const expected = createHmac('sha256', delivery.secret)
        .update(`${timestamp}.${body}`)
        .digest('hex');

      assert.equal(new Headers(init?.headers).get('x-relay-signature'), `sha256=${expected}`);
      assert.equal(new Headers(init?.headers).get('x-relay-event-id'), event.id);
      assert.equal(init?.redirect, 'manual');

      return new Response(null, { status: 204 });
    },
  });

  const result = await dispatcher.runOnce();

  assert.equal(result.delivered, 1);
  assert.deepEqual(calls.delivered, [delivery.id]);
  assert.deepEqual(calls.retries, []);
  assert.equal(observed.length, 1);
  assert.equal(observed[0]?.outcome, 'delivered');
  assert.ok((observed[0]?.durationMilliseconds ?? -1) >= 0);
});

await test('permanent webhook responses are dead-lettered without retry', async () => {
  const delivery: ClaimedWebhookDelivery = {
    id: randomUUID(),
    event,
    subscriptionId: randomUUID(),
    url: 'https://receiver.example/webhooks',
    secret: 'test-secret',
    attempts: 1,
  };
  const { store, calls } = createStore(delivery);
  const dispatcher = new WebhookDispatcher(store, {
    workerId: 'worker-1',
    fetch: async () => new Response(null, { status: 400 }),
  });

  const result = await dispatcher.runOnce();

  assert.equal(result.dead, 1);
  assert.deepEqual(calls.retries, [{ id: delivery.id, terminal: true }]);
});

await test('retryable webhook responses schedule another attempt', async () => {
  const delivery: ClaimedWebhookDelivery = {
    id: randomUUID(),
    event,
    subscriptionId: randomUUID(),
    url: 'https://receiver.example/webhooks',
    secret: 'test-secret',
    attempts: 1,
  };
  const { store, calls } = createStore(delivery);
  const dispatcher = new WebhookDispatcher(store, {
    workerId: 'worker-1',
    random: () => 0.5,
    fetch: async () => new Response(null, { status: 503 }),
  });

  const result = await dispatcher.runOnce();

  assert.equal(result.retried, 1);
  assert.deepEqual(calls.retries, [{ id: delivery.id, terminal: false }]);
});

await test('shutdown aborts in-flight webhook requests and schedules a retry', async () => {
  const delivery: ClaimedWebhookDelivery = {
    id: randomUUID(),
    event,
    subscriptionId: randomUUID(),
    url: 'https://receiver.example/webhooks',
    secret: 'test-secret',
    attempts: 1,
  };
  const { store, calls } = createStore(delivery);
  const controller = new AbortController();
  let markFetchStarted: (() => void) | undefined;
  const fetchStarted = new Promise<void>((resolve) => {
    markFetchStarted = resolve;
  });
  const abortAwareDispatcher = new WebhookDispatcher(store, {
    workerId: 'worker-shutdown',
    fetch: async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;

        markFetchStarted?.();

        if (signal?.aborted) {
          reject(signal.reason);

          return;
        }

        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  });
  const dispatch = abortAwareDispatcher.runOnce(controller.signal);

  await fetchStarted;
  controller.abort(new DOMException('Worker shutting down', 'AbortError'));

  const result = await dispatch;

  assert.equal(result.retried, 1);
  assert.deepEqual(calls.retries, [{ id: delivery.id, terminal: false }]);
});

await test('dispatcher waits for all concurrent deliveries before surfacing persistence errors', async () => {
  const first: ClaimedWebhookDelivery = {
    id: randomUUID(),
    event,
    subscriptionId: randomUUID(),
    url: 'https://receiver.example/first',
    secret: 'test-secret',
    attempts: 1,
  };
  const second: ClaimedWebhookDelivery = {
    ...first,
    id: randomUUID(),
    url: 'https://receiver.example/second',
  };
  const delivered: string[] = [];
  const store: WebhookDeliveryStore = {
    async dispatchOutbox() {
      return 0;
    },
    async claimDeliveries() {
      return [first, second];
    },
    async markDelivered(id) {
      if (id === first.id) {
        throw new Error('database write failed');
      }

      delivered.push(id);
    },
    async scheduleRetry() {},
  };
  const dispatcher = new WebhookDispatcher(store, {
    workerId: 'worker-concurrency',
    concurrency: 2,
    fetch: async () => new Response(null, { status: 204 }),
  });

  await assert.rejects(dispatcher.runOnce(), AggregateError);
  assert.deepEqual(delivered, [second.id]);
});

await test('dispatcher rejects request budgets that can outlive the delivery lease', () => {
  const delivery: ClaimedWebhookDelivery = {
    id: randomUUID(),
    event,
    subscriptionId: randomUUID(),
    url: 'https://receiver.example/webhooks',
    secret: 'test-secret',
    attempts: 1,
  };
  const { store } = createStore(delivery);

  assert.throws(
    () =>
      new WebhookDispatcher(store, {
        workerId: 'worker-lease-budget',
        leaseMilliseconds: 15_000,
        requestTimeoutMilliseconds: 10_000,
        leaseSafetyMarginMilliseconds: 5_000,
      }),
    /must be less than leaseMilliseconds/,
  );
});

await test('dispatcher stops before claiming work when shutdown is already requested', async () => {
  const delivery: ClaimedWebhookDelivery = {
    id: randomUUID(),
    event,
    subscriptionId: randomUUID(),
    url: 'https://receiver.example/webhooks',
    secret: 'test-secret',
    attempts: 1,
  };
  const { store } = createStore(delivery);
  const controller = new AbortController();

  controller.abort(new DOMException('Worker shutting down', 'AbortError'));
  const dispatcher = new WebhookDispatcher(store, {
    workerId: 'worker-already-stopping',
    fetch: async () => {
      assert.fail('no delivery request should be started after shutdown');
    },
  });

  await assert.rejects(dispatcher.runOnce(controller.signal), { name: 'AbortError' });
});

await test('shutdown reports retry-persistence failures when the database is unavailable', async () => {
  const delivery: ClaimedWebhookDelivery = {
    id: randomUUID(),
    event,
    subscriptionId: randomUUID(),
    url: 'https://receiver.example/webhooks',
    secret: 'test-secret',
    attempts: 1,
  };
  const store: WebhookDeliveryStore = {
    async dispatchOutbox() {
      return 0;
    },
    async claimDeliveries() {
      return [delivery];
    },
    async markDelivered() {},
    async scheduleRetry() {
      throw new Error('database unavailable');
    },
  };
  const controller = new AbortController();
  let markFetchStarted: (() => void) | undefined;
  const fetchStarted = new Promise<void>((resolve) => {
    markFetchStarted = resolve;
  });
  const dispatcher = new WebhookDispatcher(store, {
    workerId: 'worker-shutdown-db-outage',
    fetch: async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;

        markFetchStarted?.();

        if (signal === null || signal === undefined) {
          reject(new Error('Expected an abort signal'));

          return;
        }

        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  });
  const dispatch = dispatcher.runOnce(controller.signal);

  await fetchStarted;
  controller.abort(new DOMException('Worker shutting down', 'AbortError'));

  await assert.rejects(dispatch, AggregateError);
});

await test('unsafe webhook destinations are dead-lettered without network retries', async () => {
  const delivery: ClaimedWebhookDelivery = {
    id: randomUUID(),
    event,
    subscriptionId: randomUUID(),
    url: 'https://127.0.0.1/internal',
    secret: 'test-secret',
    attempts: 1,
  };
  const { store, calls } = createStore(delivery);
  const dispatcher = new WebhookDispatcher(store, { workerId: 'worker-ssrf' });

  const result = await dispatcher.runOnce();

  assert.equal(result.dead, 1);
  assert.deepEqual(calls.retries, [{ id: delivery.id, terminal: true }]);
});
