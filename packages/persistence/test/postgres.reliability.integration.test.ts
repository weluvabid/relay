import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { createBoardVerifiedEvent } from '@relay/events';
import type { ATSProvider } from '@relay/domain';
import type { Prisma } from '../generated/prisma/client.ts';

import { PostgresIngestionStore, PostgresWebhookStore, createPrismaClient } from '../src/index.ts';

const databaseUrl = process.env.RELAY_TEST_DATABASE_URL;

if (databaseUrl === undefined || databaseUrl.trim() === '') {
  throw new Error(
    'RELAY_TEST_DATABASE_URL is required. Run this test through pnpm test:integration.',
  );
}

const provider: ATSProvider = 'lever';

function createChildSource(clientUrl: string, storeUrl: string, boardId: string): string {
  return `
    import { createPrismaClient } from ${JSON.stringify(clientUrl)};
    import { PostgresIngestionStore } from ${JSON.stringify(storeUrl)};
    const prisma = createPrismaClient(process.env.RELAY_TEST_DATABASE_URL);
    try {
      const store = new PostgresIngestionStore(prisma);
      const run = await store.tryCreateRun({
        provider: 'lever',
        boardId: ${JSON.stringify(boardId)},
        startedAt: new Date().toISOString(),
      });
      process.stdout.write(run === undefined ? 'busy' : 'created');
    } finally {
      await prisma.$disconnect();
    }
  `;
}

function createResumeChildSource(clientUrl: string, storeUrl: string, boardId: string): string {
  return `
    import { createPrismaClient } from ${JSON.stringify(clientUrl)};
    import { PostgresIngestionStore } from ${JSON.stringify(storeUrl)};
    const prisma = createPrismaClient(process.env.RELAY_TEST_DATABASE_URL);
    try {
      const store = new PostgresIngestionStore(prisma);
      const run = await store.resumeStaleRun({
        provider: 'lever',
        boardId: ${JSON.stringify(boardId)},
        staleBefore: new Date(Date.now() - 5 * 60_000).toISOString(),
        claimedAt: new Date().toISOString(),
      });
      process.stdout.write(run === undefined ? 'busy' : 'resumed');
    } finally {
      await prisma.$disconnect();
    }
  `;
}

async function runChild(source: string): Promise<string> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';

  if (child.stdout === null || child.stderr === null) {
    throw new Error('Unable to capture concurrent worker process output');
  }

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000);

  try {
    const [code] = await once(child, 'close');

    if (code !== 0) {
      throw new Error(`Concurrent worker exited with ${code}: ${stderr}`);
    }

    return stdout;
  } finally {
    clearTimeout(timeout);
  }
}

await test(
  'PostgreSQL resumes stale sync runs from their checkpoint and prunes terminal sync history',
  { timeout: 30_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const store = new PostgresIngestionStore(prisma);
    const boardId = `recovery-${randomUUID()}`;
    const now = new Date();
    const staleAt = new Date(now.getTime() - 60 * 60_000);
    const expiredAt = new Date(now.getTime() - 45 * 86_400_000);
    const runIds: string[] = [];

    try {
      await prisma.board.create({
        data: {
          provider,
          boardId,
          providerBoardId: boardId,
          source: 'manual',
          status: 'verified',
          createdAt: expiredAt,
          updatedAt: expiredAt,
        },
      });

      const staleRun = await store.createRun({
        provider,
        boardId,
        startedAt: staleAt.toISOString(),
      });

      runIds.push(staleRun.id);
      await store.commitPage(staleRun.id, {
        leaseGeneration: staleRun.leaseGeneration,
        jobs: [],
        nextCursor: 'persisted-next-page',
        committedAt: staleAt.toISOString(),
      });
      // Page commits renew leases using PostgreSQL time. Explicitly expire this
      // fixture after checkpointing so the recovery test exercises a stale run.
      await prisma.syncRun.update({
        where: { id: staleRun.id },
        data: { updatedAt: staleAt },
      });
      const resumed = await store.resumeStaleRun({
        provider,
        boardId,
        staleBefore: new Date(now.getTime() - 5 * 60_000).toISOString(),
        claimedAt: now.toISOString(),
      });

      assert.equal(resumed?.id, staleRun.id);
      assert.equal(resumed?.nextCursor, 'persisted-next-page');
      assert.equal(resumed?.leaseGeneration, staleRun.leaseGeneration + 1);
      await assert.rejects(
        store.commitPage(staleRun.id, {
          leaseGeneration: staleRun.leaseGeneration,
          jobs: [],
          committedAt: now.toISOString(),
        }),
        /lease was lost/u,
      );
      await assert.rejects(
        store.finishRun(staleRun.id, {
          leaseGeneration: staleRun.leaseGeneration,
          status: 'succeeded',
          completedAt: now.toISOString(),
        }),
        /lease was lost/u,
      );
      const recoveredRun = await store.getRun(staleRun.id);

      assert.equal(recoveredRun?.status, 'running');
      assert.ok(recoveredRun !== undefined);
      const [databaseClock] = await prisma.$queryRaw<{ now: Date }[]>`
        SELECT clock_timestamp() AS now
      `;

      assert.ok(databaseClock !== undefined);
      assert.ok(Date.parse(recoveredRun.updatedAt) <= databaseClock.now.getTime());
      assert.ok(Date.parse(recoveredRun.updatedAt) > databaseClock.now.getTime() - 60_000);

      // A board can have only one running sync. Complete the recovered run
      // before creating the separate retention fixtures for this same board.
      await store.finishRun(staleRun.id, {
        leaseGeneration: resumed.leaseGeneration,
        status: 'succeeded',
        completedAt: now.toISOString(),
      });
      // A terminal run must still report lost ownership to the reclaimed worker,
      // rather than masking the fencing failure with its terminal status.
      await assert.rejects(
        store.commitPage(staleRun.id, {
          leaseGeneration: staleRun.leaseGeneration,
          jobs: [],
          committedAt: now.toISOString(),
        }),
        /lease was lost/u,
      );
      await assert.rejects(
        store.finishRun(staleRun.id, {
          leaseGeneration: staleRun.leaseGeneration,
          status: 'succeeded',
          completedAt: now.toISOString(),
        }),
        /lease was lost/u,
      );

      const expiredRun = await store.createRun({
        provider,
        boardId,
        startedAt: expiredAt.toISOString(),
      });

      runIds.push(expiredRun.id);
      await store.finishRun(expiredRun.id, {
        leaseGeneration: expiredRun.leaseGeneration,
        status: 'succeeded',
        completedAt: new Date(expiredAt.getTime() + 1_000).toISOString(),
      });

      const abandonedRun = await store.createRun({
        provider,
        boardId,
        startedAt: expiredAt.toISOString(),
      });

      runIds.push(abandonedRun.id);
      // New runs receive their lease timestamp from PostgreSQL's clock,
      // independently of the historical startedAt supplied by this fixture.
      // Age the row explicitly so retention exercises the stale-running branch.
      await prisma.syncRun.update({
        where: { id: abandonedRun.id },
        data: { updatedAt: expiredAt },
      });

      const deletedRuns = await store.pruneRuns({
        olderThan: new Date(now.getTime() - 30 * 86_400_000).toISOString(),
      });

      assert.ok(deletedRuns >= 2);
      assert.equal(await store.getRun(expiredRun.id), undefined);
      assert.equal(await store.getRun(abandonedRun.id), undefined);
      assert.equal((await store.getRun(staleRun.id)) !== undefined, true);
    } finally {
      await prisma.outboxEvent.deleteMany({ where: { aggregateId: { in: runIds } } });
      await prisma.syncRun.deleteMany({ where: { provider, boardId } });
      await prisma.board.deleteMany({ where: { provider, boardId } });
      await prisma.$disconnect();
    }
  },
);

await test(
  'PostgreSQL uses its own clock for sync lease creation, renewal and stale reclamation',
  { timeout: 30_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const store = new PostgresIngestionStore(prisma);
    const boardId = `lease-clock-${randomUUID()}`;
    let runId: string | undefined;

    try {
      const [databaseClock] = await prisma.$queryRaw<{ now: Date }[]>`
        SELECT clock_timestamp() AS now
      `;

      assert.ok(databaseClock !== undefined);
      const now = databaseClock.now;
      const appClockBehind = new Date(now.getTime() - 10 * 60_000);

      await prisma.board.create({
        data: {
          provider,
          boardId,
          providerBoardId: boardId,
          source: 'manual',
          status: 'verified',
          createdAt: now,
          updatedAt: now,
        },
      });

      const run = await store.createRun({
        provider,
        boardId,
        startedAt: appClockBehind.toISOString(),
      });

      runId = run.id;

      // A caller clock ten minutes behind must not create an immediately stale lease.
      assert.ok(Date.parse(run.updatedAt) > now.getTime() - 60_000);
      const notStaleAtCreation = await store.resumeStaleRun({
        provider,
        boardId,
        staleBefore: new Date(now.getTime() - 5 * 60_000).toISOString(),
        claimedAt: now.toISOString(),
      });

      assert.equal(notStaleAtCreation, undefined);

      // Page event timestamps remain caller-supplied, but lease heartbeats use DB time.
      await store.commitPage(run.id, {
        leaseGeneration: run.leaseGeneration,
        jobs: [],
        committedAt: appClockBehind.toISOString(),
      });
      const afterPage = await store.getRun(run.id);

      assert.ok(afterPage !== undefined);
      assert.ok(Date.parse(afterPage.updatedAt) > now.getTime() - 60_000);

      // Simulate a genuinely expired lease, then reclaim it from a caller whose
      // clock is still ten minutes behind. The renewed lease must use DB time.
      await prisma.syncRun.update({
        where: { id: run.id },
        data: { updatedAt: appClockBehind },
      });
      const staleCallerNow = appClockBehind;
      const resumed = await store.resumeStaleRun({
        provider,
        boardId,
        staleBefore: new Date(staleCallerNow.getTime() - 5 * 60_000).toISOString(),
        claimedAt: staleCallerNow.toISOString(),
      });

      assert.equal(resumed?.id, run.id);
      assert.ok(resumed !== undefined);
      assert.equal(resumed.leaseGeneration, run.leaseGeneration + 1);
      assert.ok(Date.parse(resumed.updatedAt) > now.getTime() - 60_000);

      const notStaleAfterReclaim = await store.resumeStaleRun({
        provider,
        boardId,
        staleBefore: new Date(now.getTime() - 5 * 60_000).toISOString(),
        claimedAt: now.toISOString(),
      });

      assert.equal(notStaleAfterReclaim, undefined);
    } finally {
      if (runId !== undefined) {
        await prisma.outboxEvent.deleteMany({ where: { aggregateId: runId } });
        await prisma.syncRun.deleteMany({ where: { id: runId } });
      }

      await prisma.board.deleteMany({ where: { provider, boardId } });
      await prisma.$disconnect();
    }
  },
);

await test(
  'PostgreSQL snapshot reconciliation cannot reactivate jobs across a concurrent board quarantine',
  { timeout: 30_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const store = new PostgresIngestionStore(prisma);
    const boardId = `verification-race-${randomUUID()}`;
    const runIds: string[] = [];
    const externalId = 'observed-job';
    const timestamp = new Date().toISOString();
    let releaseBlocker: () => void = () => undefined;
    let signalLock: () => void = () => undefined;
    let releasePageBlocker: () => void = () => undefined;
    let pageBlocker: Promise<void> | undefined;
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    const lockAcquired = new Promise<void>((resolve) => {
      signalLock = resolve;
    });
    let blocker: Promise<void> | undefined;

    try {
      await prisma.board.create({
        data: {
          provider,
          boardId,
          providerBoardId: boardId,
          source: 'manual',
          status: 'verified',
          createdAt: new Date(timestamp),
          updatedAt: new Date(timestamp),
        },
      });

      const run = await store.createRun({
        provider,
        boardId,
        startedAt: timestamp,
      });

      runIds.push(run.id);
      await store.commitPage(run.id, {
        leaseGeneration: run.leaseGeneration,
        jobs: [
          {
            source: {
              provider,
              boardId,
              externalId,
              canonicalUrl: `https://${boardId}.example/jobs/${externalId}`,
            },
            title: 'Observed job',
            employmentType: 'UNKNOWN',
            locations: [],
            applicationUrl: `https://${boardId}.example/jobs/${externalId}`,
          },
        ],
        committedAt: timestamp,
      });

      // Hold the board row while applying the same state transition performed
      // by verification: quarantine the board and deactivate its jobs.
      blocker = prisma.$transaction(async (tx) => {
        await tx.board.update({
          where: { provider_boardId: { provider, boardId } },
          data: { status: 'quarantined' },
        });
        await tx.job.updateMany({
          where: { provider, boardId },
          data: { isActive: false },
        });
        signalLock();
        await blockerGate;
      });
      await lockAcquired;

      const completion = store.finishRun(run.id, {
        leaseGeneration: run.leaseGeneration,
        status: 'succeeded',
        completedAt: new Date(Date.now() + 1).toISOString(),
      });

      // Give the completion transaction time to reach its board-row lock.
      await new Promise((resolve) => setTimeout(resolve, 50));
      releaseBlocker();
      await blocker;
      await completion;

      const persistedJob = await prisma.job.findUnique({
        where: {
          provider_boardId_externalId: { provider, boardId, externalId },
        },
        select: { isActive: true },
      });

      assert.equal(persistedJob?.isActive, false);

      // A page that passed its run-ownership check must also wait for a board
      // verification transition before checking eligibility and writing jobs.
      await prisma.board.update({
        where: { provider_boardId: { provider, boardId } },
        data: { status: 'verified' },
      });
      const pageRun = await store.createRun({
        provider,
        boardId,
        startedAt: new Date(Date.now() + 2).toISOString(),
      });

      runIds.push(pageRun.id);

      let signalPageLock: () => void = () => undefined;
      const pageBlockerGate = new Promise<void>((resolve) => {
        releasePageBlocker = resolve;
      });
      const pageLockAcquired = new Promise<void>((resolve) => {
        signalPageLock = resolve;
      });

      pageBlocker = prisma.$transaction(async (tx) => {
        await tx.board.update({
          where: { provider_boardId: { provider, boardId } },
          data: { status: 'quarantined' },
        });
        signalPageLock();
        await pageBlockerGate;
      });
      await pageLockAcquired;

      const latePage = store.commitPage(pageRun.id, {
        leaseGeneration: pageRun.leaseGeneration,
        jobs: [
          {
            source: {
              provider,
              boardId,
              externalId: 'late-observation',
              canonicalUrl: `https://${boardId}.example/jobs/late-observation`,
            },
            title: 'Late observation',
            employmentType: 'UNKNOWN',
            locations: [],
            applicationUrl: `https://${boardId}.example/jobs/late-observation`,
          },
        ],
        committedAt: new Date(Date.now() + 3).toISOString(),
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      releasePageBlocker();
      await pageBlocker;
      await assert.rejects(latePage, /unverified board/u);
      assert.equal(
        await prisma.job.count({
          where: { provider, boardId, externalId: 'late-observation' },
        }),
        0,
      );
    } finally {
      releaseBlocker();
      releasePageBlocker();
      await blocker?.catch(() => undefined);
      await pageBlocker?.catch(() => undefined);
      await prisma.outboxEvent.deleteMany({
        where: {
          OR: [{ aggregateId: { contains: boardId } }, { aggregateId: { in: runIds } }],
        },
      });
      await prisma.syncRun.deleteMany({ where: { provider, boardId } });
      await prisma.job.deleteMany({ where: { provider, boardId } });
      await prisma.board.deleteMany({ where: { provider, boardId } });
      await prisma.$disconnect();
    }
  },
);

await test(
  'PostgreSQL webhook retention deletes terminal history but preserves pending deliveries',
  { timeout: 30_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const key = Buffer.alloc(32, 31).toString('base64');
    const store = new PostgresWebhookStore(prisma, key);
    const subscriptionId = randomUUID();
    const oldEventId = randomUUID();
    const pendingEventId = randomUUID();
    const recentDeliveryEventId = randomUUID();
    const oldAt = new Date('2020-01-01T00:00:00.000Z');
    const timestamp = oldAt.toISOString();

    const createEvent = (id: string) =>
      createBoardVerifiedEvent(
        { id, occurredAt: timestamp, aggregateId: `retention:${id}` },
        { provider, boardId: id, status: 'verified' },
      );
    const createOutbox = async (eventId: string) => {
      const event = createEvent(eventId);

      await prisma.outboxEvent.create({
        data: {
          id: event.id,
          eventType: event.type,
          version: event.version,
          aggregateType: event.aggregate.type,
          aggregateId: event.aggregate.id,
          dedupeKey: `retention:${event.id}`,
          payload: event as unknown as Prisma.InputJsonValue,
          occurredAt: oldAt,
          createdAt: oldAt,
          dispatchedAt: oldAt,
        },
      });
    };

    try {
      await prisma.webhookSubscription.create({
        data: {
          id: subscriptionId,
          url: 'https://receiver.example/hooks',
          secret: 'enc:v2:fixture:invalid',
          eventTypes: ['board.verified'],
          enabled: true,
          createdAt: oldAt,
          updatedAt: oldAt,
        },
      });
      await createOutbox(oldEventId);
      await createOutbox(pendingEventId);
      await createOutbox(recentDeliveryEventId);
      await prisma.webhookDelivery.createMany({
        data: [
          {
            id: randomUUID(),
            eventId: oldEventId,
            subscriptionId,
            status: 'delivered',
            createdAt: oldAt,
            deliveredAt: oldAt,
          },
          {
            id: randomUUID(),
            eventId: pendingEventId,
            subscriptionId,
            status: 'pending',
            createdAt: oldAt,
          },
          {
            id: randomUUID(),
            eventId: recentDeliveryEventId,
            subscriptionId,
            status: 'delivered',
            createdAt: new Date('2022-01-01T00:00:00.000Z'),
            deliveredAt: new Date('2022-01-01T00:00:00.000Z'),
          },
        ],
      });

      const result = await store.pruneHistory({
        deliveriesBefore: '2021-01-01T00:00:00.000Z',
        eventsBefore: '2021-01-01T00:00:00.000Z',
      });

      assert.equal(result.deliveriesDeleted, 1);
      assert.equal(result.eventsDeleted, 1);
      assert.equal(await prisma.outboxEvent.findUnique({ where: { id: oldEventId } }), null);
      assert.notEqual(await prisma.outboxEvent.findUnique({ where: { id: pendingEventId } }), null);
      assert.equal(await prisma.webhookDelivery.count({ where: { eventId: pendingEventId } }), 1);
      assert.notEqual(
        await prisma.outboxEvent.findUnique({ where: { id: recentDeliveryEventId } }),
        null,
      );
      assert.equal(
        await prisma.webhookDelivery.count({ where: { eventId: recentDeliveryEventId } }),
        1,
      );
    } finally {
      await prisma.webhookSubscription.deleteMany({ where: { id: subscriptionId } });
      await prisma.outboxEvent.deleteMany({
        where: { id: { in: [oldEventId, pendingEventId, recentDeliveryEventId] } },
      });
      await prisma.$disconnect();
    }
  },
);

await test(
  'PostgreSQL admits only one sync run across independent Node processes',
  { timeout: 60_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const boardId = `multiprocess-${randomUUID()}`;
    const clientUrl = new URL('../src/client.ts', import.meta.url).href;
    const storeUrl = new URL('../src/ingestion-store.ts', import.meta.url).href;

    try {
      await prisma.board.create({
        data: {
          provider,
          boardId,
          providerBoardId: boardId,
          source: 'manual',
          status: 'verified',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });

      const source = createChildSource(clientUrl, storeUrl, boardId);
      const results = await Promise.all(Array.from({ length: 4 }, () => runChild(source)));

      assert.equal(results.filter((result) => result === 'created').length, 1);
      assert.equal(results.filter((result) => result === 'busy').length, 3);
      assert.equal(
        await prisma.syncRun.count({ where: { provider, boardId, status: 'running' } }),
        1,
      );

      await prisma.syncRun.deleteMany({ where: { provider, boardId } });
      await prisma.syncRun.create({
        data: {
          id: randomUUID(),
          provider,
          boardId,
          status: 'running',
          startedAt: new Date(Date.now() - 60 * 60_000),
          updatedAt: new Date(Date.now() - 60 * 60_000),
        },
      });
      const resumeSource = createResumeChildSource(clientUrl, storeUrl, boardId);
      const resumeResults = await Promise.all(
        Array.from({ length: 4 }, () => runChild(resumeSource)),
      );

      assert.equal(resumeResults.filter((result) => result === 'resumed').length, 1);
      assert.equal(resumeResults.filter((result) => result === 'busy').length, 3);
      assert.equal(
        await prisma.syncRun.count({ where: { provider, boardId, status: 'running' } }),
        1,
      );
    } finally {
      await prisma.syncRun.deleteMany({ where: { provider, boardId } });
      await prisma.board.deleteMany({ where: { provider, boardId } });
      await prisma.$disconnect();
    }
  },
);

await test(
  'PostgreSQL webhook secret rotation re-encrypts stored subscriptions in bounded batches',
  { timeout: 30_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const oldKey = Buffer.alloc(32, 51).toString('base64');
    const newKey = Buffer.alloc(32, 52).toString('base64');
    const oldStore = new PostgresWebhookStore(prisma, oldKey, { activeKeyId: 'previous' });
    const newStore = new PostgresWebhookStore(prisma, newKey, {
      activeKeyId: 'current',
      previousKeys: { previous: oldKey },
    });
    let subscriptionId: string | undefined;

    try {
      const subscription = await oldStore.create({
        url: 'https://rotation-receiver.example/hooks',
        eventTypes: ['board.verified'],
        enabled: true,
        secret: 'whsec_rotate-me',
      });

      subscriptionId = subscription.id;

      assert.equal(await newStore.rotateStoredSecrets(10), 1);
      const stored = await prisma.webhookSubscription.findUnique({
        where: { id: subscription.id },
        select: { secret: true },
      });

      assert.ok(stored?.secret.startsWith('enc:v2:current:'));
      assert.equal(await newStore.rotateStoredSecrets(10), 0);
      assert.equal(await newStore.countSecretsNeedingRotation(), 0);
    } finally {
      if (subscriptionId !== undefined) {
        await prisma.webhookSubscription.deleteMany({ where: { id: subscriptionId } });
      }

      await prisma.$disconnect();
    }
  },
);

await test(
  'PostgreSQL outbox dispatch and webhook delivery leases are exclusive across processes',
  { timeout: 60_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const key = Buffer.alloc(32, 61).toString('base64');
    const store = new PostgresWebhookStore(prisma, key);
    let subscriptionId: string | undefined;
    const eventId = randomUUID();
    const occurredAt = '2000-01-01T00:00:00.000Z';
    const event = createBoardVerifiedEvent(
      { id: eventId, occurredAt, aggregateId: `multi-process:${eventId}` },
      { provider, boardId: eventId, status: 'verified' },
    );
    const clientUrl = new URL('../src/client.ts', import.meta.url).href;
    const storeUrl = new URL('../src/webhook-store.ts', import.meta.url).href;

    const createWorkerSource = (action: 'dispatch' | 'claim', workerId: string): string => `
      import { createPrismaClient } from ${JSON.stringify(clientUrl)};
      import { PostgresWebhookStore } from ${JSON.stringify(storeUrl)};
      const prisma = createPrismaClient(process.env.RELAY_TEST_DATABASE_URL);
      try {
        const store = new PostgresWebhookStore(prisma, ${JSON.stringify(key)});
        const result = ${
          action === 'dispatch'
            ? `await store.dispatchOutbox(${JSON.stringify(workerId)}, 1, 60_000);`
            : `await store.claimDeliveries(${JSON.stringify(workerId)}, 1, 60_000);`
        }
        process.stdout.write(String(${action === 'dispatch' ? 'result' : 'result.length'}));
      } finally {
        await prisma.$disconnect();
      }
    `;

    try {
      const subscription = await store.create({
        url: 'https://multi-process-receiver.example/hooks',
        secret: 'multi-process-secret',
        eventTypes: ['board.verified'],
        enabled: true,
      });

      subscriptionId = subscription.id;
      await prisma.outboxEvent.create({
        data: {
          id: event.id,
          eventType: event.type,
          version: event.version,
          aggregateType: event.aggregate.type,
          aggregateId: event.aggregate.id,
          dedupeKey: `multi-process:${event.id}`,
          payload: event as unknown as Prisma.InputJsonValue,
          occurredAt: new Date(event.occurredAt),
          createdAt: new Date(event.occurredAt),
        },
      });

      const dispatchResults = await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          runChild(createWorkerSource('dispatch', `dispatch-${index}-${event.id}`)),
        ),
      );

      assert.equal(
        dispatchResults.reduce((total, value) => total + Number(value), 0),
        1,
      );

      const claimResults = await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          runChild(createWorkerSource('claim', `claim-${index}-${event.id}`)),
        ),
      );

      assert.equal(
        claimResults.reduce((total, value) => total + Number(value), 0),
        1,
      );
      assert.equal(
        await prisma.webhookDelivery.count({ where: { eventId, status: 'delivering' } }),
        1,
      );
      assert.equal(
        await prisma.webhookDeliveryAttempt.count({ where: { delivery: { is: { eventId } } } }),
        1,
      );
    } finally {
      if (subscriptionId !== undefined) {
        await prisma.webhookSubscription.deleteMany({ where: { id: subscriptionId } });
      }

      await prisma.outboxEvent.deleteMany({ where: { id: eventId } });
      await prisma.$disconnect();
    }
  },
);
