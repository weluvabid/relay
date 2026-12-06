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
  const dispatcher = new WebhookDispatcher(store, {
    workerId: 'worker-1',
    now: () => now,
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
