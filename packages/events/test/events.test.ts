import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RELAY_EVENT_LABELS,
  RELAY_EVENT_TYPES,
  RELAY_INTENTS,
  RelayEventSchema,
  WebhookDestinationUrlSchema,
  WebhookSubscriptionInputSchema,
  createJobCreatedEvent,
  createOutboxWrite,
} from '../src/index.ts';

const job = {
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
};

await test('versioned job events validate canonical payloads', () => {
  const event = RelayEventSchema.parse({
    id: '6f51ed7b-3e88-4d16-8c42-97eec0b1e8b1',
    type: 'job.created',
    version: 1,
    occurredAt: '2026-12-06T12:00:00.000Z',
    aggregate: { type: 'job', id: 'ashby:acme:role-1' },
    data: { job },
  });

  assert.equal(event.type, 'job.created');
  assert.equal((event.data.job.source as { externalId: string }).externalId, 'role-1');
});

await test('webhook subscription input rejects non-HTTP URLs and empty event filters', () => {
  assert.equal(
    WebhookSubscriptionInputSchema.safeParse({
      url: 'file:///etc/passwd',
      eventTypes: ['job.created'],
    }).success,
    false,
  );
  assert.equal(
    WebhookSubscriptionInputSchema.safeParse({
      url: 'https://receiver.example/hooks',
      eventTypes: [],
    }).success,
    false,
  );
});

await test('webhook destination URL validation never throws for malformed input', () => {
  for (const value of ['not a url', 'https://', 'http://[::1', '']) {
    assert.equal(WebhookDestinationUrlSchema.safeParse(value).success, false);
  }
});

await test('event factories create validated envelopes with caller-supplied identity and time', () => {
  const event = createJobCreatedEvent(
    {
      id: '6f51ed7b-3e88-4d16-8c42-97eec0b1e8b1',
      occurredAt: '2026-12-06T12:00:00.000Z',
      correlationId: 'sync-1',
      aggregateId: 'ashby:acme:role-1',
      aggregateVersion: 1,
    },
    job,
  );

  assert.equal(event.type, 'job.created');
  assert.equal(event.aggregate.id, 'ashby:acme:role-1');
  assert.equal(event.aggregateVersion, 1);
  assert.equal(event.correlationId, 'sync-1');
});

await test('outbox contract rejects invalid dedupe keys and malformed event envelopes', () => {
  const event = createJobCreatedEvent(
    {
      id: '6f51ed7b-3e88-4d16-8c42-97eec0b1e8b1',
      occurredAt: '2026-12-06T12:00:00.000Z',
      aggregateId: 'ashby:acme:role-1',
      aggregateVersion: 1,
    },
    job,
  );

  assert.throws(() => createOutboxWrite({ event, dedupeKey: '  ', createdAt: event.occurredAt }));
  assert.throws(() =>
    createOutboxWrite({
      event,
      dedupeKey: 'job:revision:1',
      createdAt: '2026-12-06T12:01:00.000Z',
    }),
  );
  assert.throws(() => RelayEventSchema.parse({ ...event, type: 'unknown.event' }));
});

await test('event registry keeps machine identifiers, labels and intents separate', () => {
  assert.equal(RELAY_EVENT_TYPES.length, 7);
  assert.equal(RELAY_EVENT_LABELS['job.created'], 'Job created');
  assert.equal(RELAY_INTENTS.COMMIT_SYNC_PAGE, 'commit_sync_page');
});
