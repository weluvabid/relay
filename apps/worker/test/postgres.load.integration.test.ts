import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { WebhookDispatcher } from '@relay/delivery';
import {
  PostgresIngestionStore,
  PostgresWebhookStore,
  createPrismaClient,
} from '@relay/persistence';

const enabled = process.env.RELAY_LOAD_TEST === '1';
const databaseUrl = process.env.RELAY_TEST_DATABASE_URL;

await test(
  'PostgreSQL ingestion and webhook queue sustain bounded 1000-job batches',
  { skip: !enabled, timeout: 180_000 },
  async () => {
    if (databaseUrl === undefined || databaseUrl.trim() === '') {
      throw new Error('RELAY_TEST_DATABASE_URL is required.');
    }

    const prisma = createPrismaClient(databaseUrl);
    const ingestion = new PostgresIngestionStore(prisma);
    const key = Buffer.alloc(32, 41).toString('base64');
    const webhooks = new PostgresWebhookStore(prisma, key);
    const provider = 'lever' as const;
    const boardId = `load-${randomUUID()}`;
    let subscriptionId: string | undefined;
    const workerId = `load-worker-${randomUUID()}`;
    const startedAt = new Date().toISOString();
    const jobsPerPage = 250;
    const totalJobs = 1_000;
    let runId: string | undefined;

    const makeJob = (index: number) => {
      const externalId = `job-${String(index).padStart(5, '0')}`;
      const url = `https://${boardId}.example/jobs/${externalId}`;

      return {
        source: { provider, boardId, externalId, canonicalUrl: url },
        title: `Load test job ${index}`,
        employmentType: 'FULL_TIME' as const,
        locations: [],
        applicationUrl: url,
      };
    };

    try {
      await prisma.board.create({
        data: {
          provider,
          boardId,
          providerBoardId: boardId,
          source: 'manual',
          status: 'verified',
          createdAt: new Date(startedAt),
          updatedAt: new Date(startedAt),
        },
      });
      const subscription = await webhooks.create({
        url: 'https://load-receiver.example/hooks',
        eventTypes: ['job.created'],
        enabled: true,
        secret: 'load-test-signing-secret',
      });

      subscriptionId = subscription.id;
      const run = await ingestion.createRun({ provider, boardId, startedAt });

      runId = run.id;
      const ingestionStarted = performance.now();

      for (let offset = 0; offset < totalJobs; offset += jobsPerPage) {
        const page = Array.from({ length: jobsPerPage }, (_, index) => makeJob(offset + index));
        const pageNumber = offset / jobsPerPage + 1;

        await ingestion.commitPage(run.id, {
          leaseGeneration: run.leaseGeneration,
          ...(offset === 0 ? {} : { cursor: `page-${pageNumber}` }),
          jobs: page,
          ...(offset + jobsPerPage < totalJobs ? { nextCursor: `page-${pageNumber + 1}` } : {}),
          committedAt: new Date().toISOString(),
        });
      }

      await ingestion.finishRun(run.id, {
        leaseGeneration: run.leaseGeneration,
        status: 'succeeded',
        completedAt: new Date().toISOString(),
      });

      const ingestionElapsedMilliseconds = performance.now() - ingestionStarted;
      const deliveryConcurrency = 32;
      let activeFetches = 0;
      let peakConcurrentFetches = 0;
      const dispatcher = new WebhookDispatcher(webhooks, {
        workerId,
        batchSize: 250,
        concurrency: deliveryConcurrency,
        leaseMilliseconds: 60_000,
        fetch: async () => {
          activeFetches += 1;
          peakConcurrentFetches = Math.max(peakConcurrentFetches, activeFetches);

          try {
            // Keep requests in flight long enough to exercise the configured worker pool.
            await delay(5);

            return new Response(null, { status: 204 });
          } finally {
            activeFetches -= 1;
          }
        },
      });
      let dispatched = 0;
      let delivered = 0;
      const deliveryStarted = performance.now();

      while (true) {
        const result = await dispatcher.runOnce();

        dispatched += result.eventsDispatched;
        delivered += result.delivered;

        if (result.eventsDispatched === 0 && result.deliveriesClaimed === 0) {
          break;
        }
      }

      const deliveryElapsedMilliseconds = performance.now() - deliveryStarted;
      const jobOutboxEvents = await prisma.outboxEvent.count({
        where: { aggregateType: 'job', aggregateId: { contains: boardId } },
      });
      const deliveredRows = await prisma.webhookDelivery.count({
        where: { subscriptionId, status: 'delivered' },
      });

      assert.equal(await prisma.job.count({ where: { provider, boardId } }), totalJobs);
      assert.equal(jobOutboxEvents, totalJobs);
      assert.equal(delivered, totalJobs);
      assert.equal(deliveredRows, totalJobs);
      assert.equal(activeFetches, 0);
      assert.equal(peakConcurrentFetches, deliveryConcurrency);
      assert.equal(
        await prisma.webhookDelivery.count({
          where: { subscriptionId, status: { in: ['pending', 'retry', 'delivering'] } },
        }),
        0,
      );
      assert.ok(dispatched >= totalJobs);
      process.stdout.write(
        `\nRelay load sample: ${totalJobs} jobs ingested in ` +
          `${ingestionElapsedMilliseconds.toFixed(0)}ms ` +
          `(${(totalJobs / (ingestionElapsedMilliseconds / 1_000)).toFixed(0)} jobs/s); ` +
          `${dispatched} outbox events dispatched; ${delivered} webhook deliveries completed in ` +
          `${deliveryElapsedMilliseconds.toFixed(0)}ms; ` +
          `peak webhook concurrency ${peakConcurrentFetches}/${deliveryConcurrency}\n`,
      );
    } finally {
      if (subscriptionId !== undefined) {
        await prisma.webhookSubscription.deleteMany({ where: { id: subscriptionId } });
      }

      await prisma.outboxEvent.deleteMany({ where: { aggregateId: { contains: boardId } } });

      if (runId !== undefined) {
        await prisma.outboxEvent.deleteMany({ where: { aggregateId: runId } });
        await prisma.syncRun.deleteMany({ where: { id: runId } });
      }

      await prisma.job.deleteMany({ where: { provider, boardId } });
      await prisma.board.deleteMany({ where: { provider, boardId } });
      await prisma.$disconnect();
    }
  },
);
