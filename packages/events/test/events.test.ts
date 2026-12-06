import assert from 'node:assert/strict';
import test from 'node:test';

import { RelayEventSchema, WebhookSubscriptionInputSchema } from '../src/index.ts';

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
  assert.equal(event.data.job.source.externalId, 'role-1');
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
