import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { ATS_PROVIDERS } from '@relay/domain';
import type { ATSProvider, JobDraft } from '@relay/domain';
import { parseCareerBoardUrl } from '@relay/discovery';
import { jobAggregateId } from '../src/aggregate-id.ts';
import type { Prisma } from '../generated/prisma/client.ts';

import {
  PostgresBoardRegistry,
  PostgresIngestionStore,
  PostgresWebhookStore,
  createPrismaClient,
} from '../src/index.ts';

const databaseUrl = process.env.RELAY_TEST_DATABASE_URL;

if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
  throw new Error(
    'RELAY_TEST_DATABASE_URL is required. Run this test through pnpm test:integration.',
  );
}

await test(
  'PostgreSQL workspace statistics use aggregate queries and board pages support stable ordering',
  { timeout: 30_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const registry = new PostgresBoardRegistry(prisma);

    try {
      const [totalBoards, verifiedBoards, jobs, page] = await Promise.all([
        prisma.board.count(),
        prisma.board.count({ where: { status: 'verified' } }),
        prisma.board.aggregate({ _sum: { jobCount: true } }),
        registry.list({ limit: 25, order: 'provider' }),
      ]);
      const stats = await registry.getStats();

      assert.deepEqual(stats, {
        totalBoards,
        verifiedBoards,
        indexedJobs: jobs._sum.jobCount ?? 0,
      });
      assert.ok(
        page.every((board, index) => {
          const previous = page[index - 1];

          return (
            previous === undefined ||
            ATS_PROVIDERS.indexOf(previous.provider) <= ATS_PROVIDERS.indexOf(board.provider)
          );
        }),
      );
    } finally {
      await prisma.$disconnect();
    }
  },
);

await test(
  'PostgreSQL catalog candidate replay is a persistence no-op for the same source revision',
  { timeout: 30_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const registry = new PostgresBoardRegistry(prisma);
    const provider: ATSProvider = 'lever';
    const boardId = `relay-catalog-replay-${randomUUID()}`;
    const sourceKey = `${provider}:${boardId}`;
    const sourceUrl = `https://jobs.lever.co/${boardId}`;
    const sourceUpdatedAt = '2026-12-04T05:28:38.000Z';
    const sourceFingerprint = 'a'.repeat(64);

    try {
      const parsed = parseCareerBoardUrl(sourceUrl, {
        source: 'import',
        companyName: 'Relay Catalog Replay',
        companyWebsite: `https://${boardId}.example`,
        provenance: {
          sourcingEngine: 'relay-sourcing-engine',
          sourceFingerprint,
          sourceCheckedAt: '2026-12-09T05:00:00.000Z',
        },
      });

      assert.ok(parsed);
      const candidate = { ...parsed, discoveredAt: sourceUpdatedAt };

      await registry.upsertCandidate(candidate);

      const [boardBefore, sourceBefore, companyBefore] = await Promise.all([
        prisma.board.findUnique({
          where: { provider_boardId: { provider, boardId } },
        }),
        prisma.atsSource.findUnique({ where: { sourceKey } }),
        prisma.company.findUnique({ where: { canonicalDomain: `${boardId}.example` } }),
      ]);

      assert.ok(boardBefore);
      assert.ok(sourceBefore);
      assert.ok(companyBefore);

      await registry.upsertCandidate({
        ...candidate,
        discoveredAt: new Date(Date.parse(candidate.discoveredAt) + 60_000).toISOString(),
        provenance: {
          ...(candidate.provenance ?? {}),
          sourceCheckedAt: '2026-12-10T05:00:00.000Z',
        },
      });

      const [boardAfter, sourceAfter, companyAfter, boardUrlCount, sourceUrlCount] =
        await Promise.all([
          prisma.board.findUnique({
            where: { provider_boardId: { provider, boardId } },
          }),
          prisma.atsSource.findUnique({ where: { sourceKey } }),
          prisma.company.findUnique({ where: { canonicalDomain: `${boardId}.example` } }),
          prisma.boardSourceUrl.count({ where: { provider, boardId } }),
          prisma.atsSourceUrl.count({ where: { sourceKey } }),
        ]);

      assert.ok(boardAfter);
      assert.ok(sourceAfter);
      assert.ok(companyAfter);
      assert.equal(boardAfter.updatedAt.toISOString(), boardBefore.updatedAt.toISOString());
      assert.equal(sourceAfter.updatedAt.toISOString(), sourceBefore.updatedAt.toISOString());
      assert.equal(companyAfter.updatedAt.toISOString(), companyBefore.updatedAt.toISOString());
      assert.deepEqual(sourceAfter.provenance, sourceBefore.provenance);
      assert.equal(boardUrlCount, 1);
      assert.equal(sourceUrlCount, 1);
    } finally {
      await prisma.atsSource.deleteMany({ where: { sourceKey } });
      await prisma.company.deleteMany({ where: { canonicalDomain: `${boardId}.example` } });
      await prisma.board.deleteMany({ where: { provider, boardId } });
      await prisma.$disconnect();
    }
  },
);

await test(
  'PostgreSQL persistence preserves page idempotency and partial-sync data',
  { timeout: 120_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const registry = new PostgresBoardRegistry(prisma);
    const store = new PostgresIngestionStore(prisma);
    const provider: ATSProvider = 'lever';
    const boardId = `relay-test-${randomUUID()}`;
    const collisionBase = `relay-collision-${randomUUID()}`;
    const collisionBoardA = `${collisionBase}-team`;
    const collisionBoardB = collisionBase;
    const cleanupBoardIds = [boardId, collisionBoardA, collisionBoardB];
    const workdayBoardIds = [
      'workday~tenant-a~SharedCareerSite',
      'workday~tenant-b~SharedCareerSite',
    ];
    const timestamp = new Date().toISOString();
    let webhookSubscriptionId: string | undefined;

    const makeJob = (externalId: string): JobDraft => {
      const url = `https://${boardId}.example/jobs/${externalId}`;

      return {
        source: { provider, boardId, externalId, canonicalUrl: url },
        title: `Job ${externalId}`,
        employmentType: 'UNKNOWN',
        locations: [],
        applicationUrl: url,
      };
    };

    try {
      await registry.upsertCandidate({
        provider,
        boardId,
        sourceUrl: `https://${boardId}.example/careers`,
        source: 'manual',
        companyName: 'Relay Search Systems',
        companyWebsite: `https://${boardId}.example`,
        discoveredAt: timestamp,
      });

      await registry.recordVerification(provider, boardId, {
        provider,
        boardId,
        status: 'verified',
        checkedAt: timestamp,
      });
      const enrichment = {
        provider,
        boardId,
        canonicalDomain: `${boardId}.example`,
        displayName: 'Relay Search Systems',
        evidenceUrl: `https://${boardId}.example/about`,
        evidenceType: 'official_site' as const,
      };

      assert.equal(await registry.enrichCompany(enrichment), 'applied');
      assert.equal(await registry.enrichCompany(enrichment), 'already_applied');
      await assert.rejects(
        registry.enrichCompany({
          ...enrichment,
          canonicalDomain: `other-${boardId}.example`,
          evidenceUrl: `https://other-${boardId}.example/about`,
        }),
        /refusing reassignment/u,
      );
      const boardEvents = await prisma.outboxEvent.findMany({
        where: { aggregateId: `${provider}:${boardId}` },
      });

      assert.equal(boardEvents.length, 1);
      assert.equal(boardEvents[0]?.eventType, 'board.verified');

      const sourceCatalog = await registry.listSources({ provider, limit: 500 });
      const sourceRecord = sourceCatalog.find(
        (source) => source.sourceKey === `${provider}:${boardId}`,
      );

      assert.ok(sourceRecord);
      assert.equal(sourceRecord.schemaVersion, 1);
      assert.equal(sourceRecord.company?.canonicalDomain, `${boardId}.example`);
      assert.equal(sourceRecord.company?.displayName, 'Relay Search Systems');
      assert.equal(sourceRecord.status, 'verified');
      assert.equal(sourceRecord.provenance.companyEnrichment !== undefined, true);
      assert.deepEqual(sourceRecord.sourceUrls, [`https://${boardId}.example/careers`]);
      assert.equal(
        await prisma.boardVerificationAttempt.count({ where: { provider, boardId } }),
        1,
      );
      const verificationHistory = await registry.listVerificationAttempts(provider, boardId);

      assert.equal(verificationHistory.length, 1);
      assert.equal(verificationHistory[0]?.status, 'verified');

      const workdayCandidateA = parseCareerBoardUrl(
        'https://tenant-a.wd5.myworkdayjobs.com/en-US/SharedCareerSite',
      );
      const workdayCandidateB = parseCareerBoardUrl(
        'https://tenant-b.wd5.myworkdayjobs.com/en-US/SharedCareerSite',
      );

      assert.ok(workdayCandidateA);
      assert.ok(workdayCandidateB);

      const workdayRecords = await Promise.all([
        registry.upsertCandidate(workdayCandidateA),
        registry.upsertCandidate(workdayCandidateB),
      ]);

      assert.deepEqual(
        workdayRecords.map(({ boardId: canonicalId }) => canonicalId).sort(),
        [...workdayBoardIds].sort(),
      );
      assert.deepEqual(
        workdayRecords.map(({ providerBoardId }) => providerBoardId),
        ['SharedCareerSite', 'SharedCareerSite'],
      );

      const run = await store.createRun({ provider, boardId, startedAt: timestamp });
      const firstJob = makeJob('one');
      const secondJob = makeJob('two');

      const firstPage = await store.commitPage(run.id, {
        leaseGeneration: run.leaseGeneration,
        jobs: [firstJob],
        nextCursor: 'page-2',
        committedAt: timestamp,
      });
      const replayedPage = await store.commitPage(run.id, {
        leaseGeneration: run.leaseGeneration,
        jobs: [firstJob],
        nextCursor: 'page-2',
        committedAt: timestamp,
      });

      assert.equal(replayedPage.pagesFetched, firstPage.pagesFetched);
      assert.equal(replayedPage.jobsFetched, firstPage.jobsFetched);
      await assert.rejects(
        store.commitPage(run.id, {
          leaseGeneration: run.leaseGeneration,
          jobs: [{ ...firstJob, title: 'Conflicting replay payload' }],
          nextCursor: 'page-2',
          committedAt: timestamp,
        }),
        /Conflicting replay for sync page/u,
      );

      await assert.rejects(
        store.commitPage(run.id, {
          leaseGeneration: run.leaseGeneration,
          cursor: 'page-3',
          jobs: [secondJob],
          committedAt: timestamp,
        }),
        /Unexpected sync cursor/,
      );

      const completedPage = await store.commitPage(run.id, {
        leaseGeneration: run.leaseGeneration,
        cursor: 'page-2',
        jobs: [firstJob, secondJob],
        committedAt: timestamp,
      });

      assert.equal(completedPage.pagesFetched, 2);
      assert.equal(completedPage.jobsFetched, 3);
      assert.equal(completedPage.uniqueJobsFetched, 2);

      const succeeded = await store.finishRun(run.id, {
        leaseGeneration: run.leaseGeneration,
        status: 'succeeded',
        completedAt: timestamp,
      });

      assert.equal(succeeded.status, 'succeeded');
      await assert.rejects(
        store.commitPage(run.id, {
          leaseGeneration: run.leaseGeneration,
          cursor: 'page-2',
          jobs: [makeJob('late-page')],
          committedAt: timestamp,
        }),
        /Cannot append a page to succeeded sync run/,
      );
      assert.equal((await store.listJobs({ provider, boardId })).length, 2);
      const completedEvents = await prisma.outboxEvent.findMany({
        where: {
          aggregateId: {
            in: [`${provider}:${boardId}:one`, `${provider}:${boardId}:two`, run.id],
          },
        },
      });

      assert.deepEqual(completedEvents.map(({ eventType }) => eventType).sort(), [
        'job.created',
        'job.created',
        'sync.completed',
      ]);

      const failedRun = await store.createRun({ provider, boardId, startedAt: timestamp });

      await store.commitPage(failedRun.id, {
        leaseGeneration: failedRun.leaseGeneration,
        jobs: [makeJob('partial')],
        committedAt: timestamp,
      });

      await store.finishRun(failedRun.id, {
        leaseGeneration: failedRun.leaseGeneration,
        status: 'failed',
        completedAt: timestamp,
        failure: { code: 'UPSTREAM_UNAVAILABLE', message: 'Provider unavailable', retryable: true },
      });

      assert.equal((await store.listJobs({ provider, boardId })).length, 3);
      const jobEvents = await prisma.outboxEvent.findMany({
        where: { aggregateId: { contains: boardId } },
      });
      const failedEvents = await prisma.outboxEvent.findMany({
        where: { aggregateId: failedRun.id },
      });

      assert.equal(jobEvents.filter(({ eventType }) => eventType === 'job.created').length, 3);
      assert.equal(failedEvents.length, 1);
      assert.equal(failedEvents[0]?.eventType, 'sync.failed');

      const updateRun = await store.createRun({ provider, boardId, startedAt: timestamp });

      await store.commitPage(updateRun.id, {
        leaseGeneration: updateRun.leaseGeneration,
        jobs: [{ ...firstJob, title: 'Updated Senior Engineer' }],
        committedAt: timestamp,
      });
      await store.finishRun(updateRun.id, {
        leaseGeneration: updateRun.leaseGeneration,
        status: 'succeeded',
        completedAt: timestamp,
      });
      const updatedJob = await prisma.job.findUnique({
        where: {
          provider_boardId_externalId: { provider, boardId, externalId: 'one' },
        },
      });

      assert.equal(updatedJob?.revision, 2);
      const updateEvents = await prisma.outboxEvent.findMany({
        where: { aggregateId: `${provider}:${boardId}:one` },
      });

      assert.deepEqual(updateEvents.map(({ eventType }) => eventType).sort(), [
        'job.created',
        'job.updated',
      ]);
      assert.equal((await store.listJobs({ provider, boardId })).length, 1);

      const enrichedJob: JobDraft = {
        ...makeJob('preserve-optional-fields'),
        description: 'A detailed description',
        department: 'Engineering',
        team: 'Platform',
        employmentType: 'FULL_TIME',
        locations: [{ name: 'Pune', countryCode: 'IN', workplaceType: 'ONSITE' }],
        compensation: { currency: 'INR', minAmount: 1_000_000, interval: 'YEAR' },
        publishedAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-15T00:00:00.000Z',
      };
      const enrichedRun = await store.createRun({ provider, boardId, startedAt: timestamp });

      await store.commitPage(enrichedRun.id, {
        leaseGeneration: enrichedRun.leaseGeneration,
        jobs: [enrichedJob],
        committedAt: timestamp,
      });
      await store.finishRun(enrichedRun.id, {
        leaseGeneration: enrichedRun.leaseGeneration,
        status: 'succeeded',
        completedAt: timestamp,
      });

      const searchDocumentRows = await prisma.$queryRaw<
        { matchesDepartment: boolean; matchesTeam: boolean; matchesDescription: boolean }[]
      >`SELECT
        search_document @@ plainto_tsquery('simple', 'engineering') AS "matchesDepartment",
        search_document @@ plainto_tsquery('simple', 'platform') AS "matchesTeam",
        search_document @@ plainto_tsquery('simple', 'detailed') AS "matchesDescription"
      FROM jobs
      WHERE provider = ${provider}::ats_provider
        AND board_id = ${boardId}
        AND external_id = 'preserve-optional-fields'`;

      assert.deepEqual(searchDocumentRows[0], {
        matchesDepartment: true,
        matchesTeam: true,
        matchesDescription: true,
      });

      const searchIndexRows = await prisma.$queryRaw<{ indexname: string }[]>`
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = current_schema()
          AND indexname IN (
            'jobs_search_document_gin_idx',
            'jobs_title_trgm_gin_idx',
            'boards_company_name_trgm_gin_idx',
            'boards_company_name_idx',
            'boards_source_idx',
            'jobs_employment_type_idx',
            'jobs_published_at_idx',
            'jobs_locations_gin_idx',
            'jobs_active_provider_board_idx',
            'sync_runs_one_running_per_board_idx',
            'webhook_subscriptions_event_types_gin_idx'
          )
        ORDER BY indexname`;

      assert.deepEqual(
        searchIndexRows.map(({ indexname }) => indexname),
        [
          'boards_company_name_idx',
          'boards_company_name_trgm_gin_idx',
          'boards_source_idx',
          'jobs_active_provider_board_idx',
          'jobs_employment_type_idx',
          'jobs_locations_gin_idx',
          'jobs_published_at_idx',
          'jobs_search_document_gin_idx',
          'jobs_title_trgm_gin_idx',
          'sync_runs_one_running_per_board_idx',
          'webhook_subscriptions_event_types_gin_idx',
        ],
      );

      const trigramExtensionRows = await prisma.$queryRaw<{ installed: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'
        ) AS installed`;

      assert.equal(trigramExtensionRows[0]?.installed, true);

      const {
        description: _description,
        department: _department,
        team: _team,
        compensation: _compensation,
        publishedAt: _publishedAt,
        updatedAt: _updatedAt,
        ...sparseJobFields
      } = enrichedJob;
      const sparseRun = await store.createRun({ provider, boardId, startedAt: timestamp });

      await store.commitPage(sparseRun.id, {
        leaseGeneration: sparseRun.leaseGeneration,
        jobs: [
          {
            ...sparseJobFields,
            title: 'Updated title with sparse provider data',
            employmentType: 'UNKNOWN',
          },
        ],
        committedAt: timestamp,
      });
      await store.finishRun(sparseRun.id, {
        leaseGeneration: sparseRun.leaseGeneration,
        status: 'succeeded',
        completedAt: timestamp,
      });

      const preservedJob = await prisma.job.findUnique({
        where: {
          provider_boardId_externalId: {
            provider,
            boardId,
            externalId: 'preserve-optional-fields',
          },
        },
      });

      assert.equal(preservedJob?.title, 'Updated title with sparse provider data');
      assert.equal(preservedJob?.description, enrichedJob.description);
      assert.equal(preservedJob?.department, enrichedJob.department);
      assert.equal(preservedJob?.team, enrichedJob.team);
      assert.equal(preservedJob?.employmentType, 'FULL_TIME');
      assert.deepEqual(preservedJob?.compensation, enrichedJob.compensation);
      assert.equal(preservedJob?.publishedAt?.toISOString(), enrichedJob.publishedAt);
      assert.equal(preservedJob?.updatedAt?.toISOString(), enrichedJob.updatedAt);
      assert.deepEqual(preservedJob?.locations, enrichedJob.locations);
      assert.equal(preservedJob?.revision, 2);

      const replayCommittedAt = new Date(Date.parse(timestamp) + 1_000).toISOString();
      const replayRun = await store.createRun({ provider, boardId, startedAt: timestamp });

      await store.commitPage(replayRun.id, {
        leaseGeneration: replayRun.leaseGeneration,
        jobs: [
          {
            ...sparseJobFields,
            title: 'Updated title with sparse provider data',
            employmentType: 'UNKNOWN',
          },
        ],
        committedAt: replayCommittedAt,
      });
      await store.finishRun(replayRun.id, {
        leaseGeneration: replayRun.leaseGeneration,
        status: 'succeeded',
        completedAt: replayCommittedAt,
      });
      const unchangedJob = await prisma.job.findUnique({
        where: {
          provider_boardId_externalId: {
            provider,
            boardId,
            externalId: 'preserve-optional-fields',
          },
        },
      });

      assert.equal(unchangedJob?.revision, 2);
      assert.equal(unchangedJob?.lastSeenAt.toISOString(), replayCommittedAt);
      assert.equal(unchangedJob?.isActive, true);

      const emptyRun = await store.createRun({
        provider,
        boardId,
        startedAt: replayCommittedAt,
      });

      await store.commitPage(emptyRun.id, {
        leaseGeneration: emptyRun.leaseGeneration,
        jobs: [],
        committedAt: replayCommittedAt,
      });
      await assert.rejects(
        store.finishRun(emptyRun.id, {
          leaseGeneration: emptyRun.leaseGeneration,
          status: 'succeeded',
          completedAt: replayCommittedAt,
        }),
        /empty sync/u,
      );
      await store.finishRun(emptyRun.id, {
        leaseGeneration: emptyRun.leaseGeneration,
        status: 'failed',
        completedAt: replayCommittedAt,
        failure: {
          code: 'EMPTY_SYNC_RESULT',
          message: 'Provider returned an empty snapshot',
          retryable: true,
        },
      });
      assert.equal(await prisma.job.count({ where: { provider, boardId, isActive: true } }), 1);

      const webhookStore = new PostgresWebhookStore(prisma, Buffer.alloc(32, 7).toString('base64'));
      const subscription = await webhookStore.create({
        url: 'https://receiver.example/relay',
        eventTypes: ['job.created'],
        enabled: true,
        secret: 'integration-test-secret',
      });

      webhookSubscriptionId = subscription.id;
      const storedWebhookSecret = await prisma.webhookSubscription.findUnique({
        where: { id: subscription.id },
        select: { secret: true },
      });

      assert.match(storedWebhookSecret?.secret ?? '', /^enc:v2:primary:/u);
      const expectedOutboxCount = await prisma.outboxEvent.count({
        where: { dispatchedAt: null, deadLetteredAt: null },
      });
      const expectedDeliveryCount = await prisma.outboxEvent.count({
        where: {
          dispatchedAt: null,
          deadLetteredAt: null,
          eventType: { in: [...subscription.eventTypes] },
        },
      });
      const dispatched = await webhookStore.dispatchOutbox('integration-worker', 100, 30_000);

      assert.equal(dispatched, expectedOutboxCount);
      const queueDepths = await webhookStore.getQueueDepths();

      assert.equal(queueDepths.outboxPending, 0);
      assert.equal(queueDepths.deliveriesPending, expectedDeliveryCount);

      // Simulate a pre-encryption row; claiming its next delivery upgrades it in place.
      await prisma.webhookSubscription.update({
        where: { id: subscription.id },
        data: { secret: 'legacy-plaintext-secret' },
      });

      const [firstClaim, secondClaim] = await Promise.all([
        webhookStore.claimDeliveries('integration-worker-a', 1, 30_000),
        webhookStore.claimDeliveries('integration-worker-b', 1, 30_000),
      ]);
      const claimed = [...firstClaim, ...secondClaim];

      assert.equal(claimed.length, 2);
      assert.ok(claimed.every(({ secret }) => secret === 'legacy-plaintext-secret'));
      const upgradedSecret = await prisma.webhookSubscription.findUnique({
        where: { id: subscription.id },
        select: { secret: true },
      });

      assert.match(upgradedSecret?.secret ?? '', /^enc:v2:primary:/u);
      assert.equal(new Set(claimed.map(({ id }) => id)).size, 2);
      const delivered = firstClaim[0];
      const retried = secondClaim[0];

      assert.ok(delivered);
      assert.ok(retried);
      await webhookStore.markDelivered(
        delivered.id,
        'integration-worker-a',
        delivered.attempts,
        timestamp,
        204,
      );
      await webhookStore.scheduleRetry(
        retried.id,
        'integration-worker-b',
        retried.attempts,
        new Date(Date.now() + 60 * 60 * 1_000).toISOString(),
        'Receiver unavailable',
        false,
        503,
      );
      assert.equal(
        (await webhookStore.getQueueDepths()).deliveriesPending,
        expectedDeliveryCount - 1,
      );

      const crashedAttempt = (await webhookStore.claimDeliveries('crashed-worker', 1, 30_000))[0];

      assert.ok(crashedAttempt);
      await prisma.webhookDelivery.update({
        where: { id: crashedAttempt.id },
        data: { leaseUntil: new Date(0) },
      });
      await assert.rejects(
        webhookStore.markDelivered(
          crashedAttempt.id,
          'crashed-worker',
          crashedAttempt.attempts,
          timestamp,
          204,
        ),
        /lease was lost/,
      );
      const recoveredAttempt = (
        await webhookStore.claimDeliveries('recovery-worker', 1, 30_000)
      )[0];

      assert.ok(recoveredAttempt);
      assert.equal(recoveredAttempt.id, crashedAttempt.id);
      assert.equal(recoveredAttempt.attempts, 2);
      await assert.rejects(
        webhookStore.scheduleRetry(
          recoveredAttempt.id,
          'crashed-worker',
          crashedAttempt.attempts,
          timestamp,
          'Stale worker must not mutate the reclaimed delivery',
          false,
        ),
        /lease was lost/,
      );
      await webhookStore.scheduleRetry(
        recoveredAttempt.id,
        'recovery-worker',
        recoveredAttempt.attempts,
        timestamp,
        'Recovery test terminal failure',
        true,
      );

      for (let attemptNumber = 2; attemptNumber <= 7; attemptNumber += 1) {
        await prisma.webhookDelivery.update({
          where: { id: retried.id },
          data: { nextAttemptAt: new Date(0) },
        });
        const nextAttempt = (
          await webhookStore.claimDeliveries(`retry-worker-${attemptNumber}`, 1, 30_000)
        )[0];

        assert.ok(nextAttempt);
        assert.equal(nextAttempt.id, retried.id);
        assert.equal(nextAttempt.attempts, attemptNumber);
        await webhookStore.scheduleRetry(
          nextAttempt.id,
          `retry-worker-${attemptNumber}`,
          nextAttempt.attempts,
          timestamp,
          'Receiver unavailable',
          false,
          503,
        );
      }

      const disabledSubscription = await webhookStore.get(subscription.id);

      assert.equal(disabledSubscription?.enabled, false);
      assert.equal(disabledSubscription?.consecutiveFailures, 8);
      assert.equal(disabledSubscription?.disabledReason, 'failure_threshold');
      const deliveries = await webhookStore.listDeliveries(subscription.id, 10, 0);

      assert.equal(deliveries.length, expectedDeliveryCount);
      assert.equal(deliveries.filter(({ status }) => status === 'delivered').length, 1);
      const deadDeliveries = deliveries.filter(({ status }) => status === 'dead');

      assert.equal(deadDeliveries.length, expectedDeliveryCount - 1);
      const deliveredAttempts = await webhookStore.listAttempts(
        subscription.id,
        delivered.id,
        10,
        0,
      );
      const retriedAttempts = await webhookStore.listAttempts(subscription.id, retried.id, 10, 0);

      assert.equal(deliveredAttempts[0]?.status, 'succeeded');
      assert.equal(deliveredAttempts[0]?.httpStatus, 204);
      assert.equal(retriedAttempts.length, 7);
      assert.equal(retriedAttempts[0]?.status, 'retry');
      assert.equal(retriedAttempts[0]?.httpStatus, 503);
      assert.equal(
        retriedAttempts.find(({ attemptNumber }) => attemptNumber === 1)?.httpStatus,
        503,
      );
      const recoveredAttempts = await webhookStore.listAttempts(
        subscription.id,
        crashedAttempt.id,
        10,
        0,
      );

      assert.deepEqual(recoveredAttempts.map(({ status }) => status).sort(), ['abandoned', 'dead']);

      const duplicateRun = await store.createRun({ provider, boardId, startedAt: timestamp });
      const duplicateInitial = makeJob('duplicate-in-page');
      const duplicateUpdated = { ...duplicateInitial, title: 'Updated within same page' };

      await store.commitPage(duplicateRun.id, {
        leaseGeneration: duplicateRun.leaseGeneration,
        jobs: [duplicateInitial, duplicateUpdated],
        committedAt: timestamp,
      });
      await store.finishRun(duplicateRun.id, {
        leaseGeneration: duplicateRun.leaseGeneration,
        status: 'succeeded',
        completedAt: timestamp,
      });

      const duplicateStoredJob = await prisma.job.findUnique({
        where: {
          provider_boardId_externalId: {
            provider,
            boardId,
            externalId: 'duplicate-in-page',
          },
        },
      });
      const duplicateEvents = await prisma.outboxEvent.findMany({
        where: { aggregateId: `${provider}:${boardId}:duplicate-in-page` },
      });

      assert.equal(duplicateStoredJob?.revision, 2);
      assert.equal(duplicateStoredJob?.title, duplicateUpdated.title);
      assert.deepEqual(duplicateEvents.map(({ eventType }) => eventType).sort(), [
        'job.created',
        'job.updated',
      ]);

      // Database-level ownership rejects a second process attempting to sync
      // the same board while its current run remains active.
      const concurrentRun = await store.createRun({ provider, boardId, startedAt: timestamp });
      const competingRun = await store.tryCreateRun({ provider, boardId, startedAt: timestamp });

      assert.equal(competingRun, undefined);
      const concurrentJob = makeJob('concurrent');

      await store.commitPage(concurrentRun.id, {
        leaseGeneration: concurrentRun.leaseGeneration,
        jobs: [concurrentJob],
        committedAt: timestamp,
      });
      await store.finishRun(concurrentRun.id, {
        leaseGeneration: concurrentRun.leaseGeneration,
        status: 'succeeded',
        completedAt: timestamp,
      });

      const concurrentStoredJob = await prisma.job.findUnique({
        where: {
          provider_boardId_externalId: { provider, boardId, externalId: 'concurrent' },
        },
      });
      const concurrentEvents = await prisma.outboxEvent.findMany({
        where: { aggregateId: `${provider}:${boardId}:concurrent` },
      });

      assert.equal(concurrentStoredJob?.revision, 1);
      assert.equal(concurrentEvents.length, 1);

      for (const collisionBoardId of [collisionBoardA, collisionBoardB]) {
        await registry.upsertCandidate({
          provider,
          boardId: collisionBoardId,
          sourceUrl: `https://${collisionBoardId.replaceAll(':', '-')}.example/careers`,
          source: 'manual',
          discoveredAt: timestamp,
        });
        await registry.recordVerification(provider, collisionBoardId, {
          provider,
          boardId: collisionBoardId,
          status: 'verified',
          checkedAt: timestamp,
        });
      }

      const collisionRunA = await store.createRun({
        provider,
        boardId: collisionBoardA,
        startedAt: timestamp,
      });
      const collisionRunB = await store.createRun({
        provider,
        boardId: collisionBoardB,
        startedAt: timestamp,
      });
      const collisionJobA: JobDraft = {
        source: {
          provider,
          boardId: collisionBoardA,
          externalId: 'role',
          canonicalUrl: `https://${collisionBase}.example/jobs/a`,
        },
        title: 'Collision A',
        employmentType: 'UNKNOWN',
        locations: [],
        applicationUrl: `https://${collisionBase}.example/jobs/a/apply`,
      };
      const collisionJobB: JobDraft = {
        source: {
          provider,
          boardId: collisionBoardB,
          externalId: 'team-role',
          canonicalUrl: `https://${collisionBase}.example/jobs/b`,
        },
        title: 'Collision B',
        employmentType: 'UNKNOWN',
        locations: [],
        applicationUrl: `https://${collisionBase}.example/jobs/b/apply`,
      };

      await store.commitPage(collisionRunA.id, {
        leaseGeneration: collisionRunA.leaseGeneration,
        jobs: [collisionJobA],
        committedAt: timestamp,
      });
      await store.finishRun(collisionRunA.id, {
        leaseGeneration: collisionRunA.leaseGeneration,
        status: 'succeeded',
        completedAt: timestamp,
      });
      await store.commitPage(collisionRunB.id, {
        leaseGeneration: collisionRunB.leaseGeneration,
        jobs: [collisionJobB],
        committedAt: timestamp,
      });
      await store.finishRun(collisionRunB.id, {
        leaseGeneration: collisionRunB.leaseGeneration,
        status: 'succeeded',
        completedAt: timestamp,
      });

      const collisionAggregateA = jobAggregateId(provider, collisionBoardA, 'role');
      const collisionAggregateB = jobAggregateId(provider, collisionBoardB, 'team-role');
      const collisionEvents = await prisma.outboxEvent.findMany({
        where: { aggregateId: { in: [collisionAggregateA, collisionAggregateB] } },
      });

      assert.notEqual(collisionAggregateA, collisionAggregateB);
      assert.equal(collisionEvents.length, 2);

      const verificationRun = await store.createRun({ provider, boardId, startedAt: timestamp });

      await registry.recordVerification(provider, boardId, {
        provider,
        boardId,
        status: 'unsupported',
        checkedAt: timestamp,
      });
      await assert.rejects(
        store.commitPage(verificationRun.id, {
          leaseGeneration: verificationRun.leaseGeneration,
          jobs: [makeJob('after-board-quarantine')],
          committedAt: timestamp,
        }),
        /unverified board/u,
      );
      assert.equal((await store.listJobs({ provider, boardId })).length, 0);
      assert.equal(await prisma.job.count({ where: { provider, boardId, isActive: true } }), 0);

      const poisonEventId = randomUUID();
      const mismatchedEventId = randomUUID();

      await prisma.outboxEvent.createMany({
        data: [
          {
            id: poisonEventId,
            eventType: 'invalid.event',
            version: 1,
            aggregateType: 'test',
            aggregateId: boardId,
            dedupeKey: `test:invalid-outbox:${poisonEventId}`,
            payload: { type: 'invalid.event', version: 1 },
            occurredAt: new Date(timestamp),
          },
          {
            id: mismatchedEventId,
            eventType: 'job.updated',
            version: 1,
            aggregateType: 'job',
            aggregateId: boardId,
            dedupeKey: `test:mismatched-outbox:${mismatchedEventId}`,
            payload: {
              id: randomUUID(),
              version: 1,
              type: 'job.created',
              aggregate: { type: 'job', id: boardId },
              occurredAt: timestamp,
              data: { job: {} },
            },
            occurredAt: new Date(timestamp),
          },
        ],
      });
      await webhookStore.dispatchOutbox('poison-worker', 100, 30_000);
      const [poisonEvent, mismatchedEvent] = await Promise.all([
        prisma.outboxEvent.findUnique({ where: { id: poisonEventId } }),
        prisma.outboxEvent.findUnique({ where: { id: mismatchedEventId } }),
      ]);

      assert.ok(poisonEvent?.deadLetteredAt);
      assert.match(poisonEvent?.lastError ?? '', /Invalid outbox event payload/u);
      assert.ok(mismatchedEvent?.deadLetteredAt);
      assert.match(mismatchedEvent?.lastError ?? '', /metadata does not match/u);
      const finalQueueDepths = await webhookStore.getQueueDepths();

      assert.equal(finalQueueDepths.outboxPending, 0);
      assert.equal(finalQueueDepths.outboxDeadLettered, 2);

      await prisma.webhookSubscription.delete({ where: { id: subscription.id } });
    } finally {
      try {
        if (webhookSubscriptionId !== undefined) {
          await prisma.webhookSubscription.deleteMany({ where: { id: webhookSubscriptionId } });
        }

        const syncRunIds = await prisma.syncRun.findMany({
          where: { provider, boardId: { in: cleanupBoardIds } },
          select: { id: true },
        });

        await prisma.outboxEvent.deleteMany({
          where: {
            OR: [
              ...cleanupBoardIds.map((id) => ({ aggregateId: { contains: id } })),
              { aggregateId: { in: syncRunIds.map(({ id }) => id) } },
            ],
          },
        });
        await prisma.syncRun.deleteMany({
          where: { provider, boardId: { in: cleanupBoardIds } },
        });
        await prisma.job.deleteMany({
          where: { provider, boardId: { in: cleanupBoardIds } },
        });
        await prisma.atsSource.deleteMany({
          where: { sourceKey: { in: cleanupBoardIds.map((id) => `${provider}:${id}`) } },
        });
        await prisma.company.deleteMany({
          where: { canonicalDomain: `${boardId}.example` },
        });
        await prisma.board.deleteMany({
          where: { provider, boardId: { in: cleanupBoardIds } },
        });
        await prisma.atsSource.deleteMany({
          where: {
            sourceKey: {
              in: workdayBoardIds.map((id) => `workday:${id}`),
            },
          },
        });
        await prisma.board.deleteMany({
          where: { provider: 'workday', boardId: { in: workdayBoardIds } },
        });
      } finally {
        await prisma.$disconnect();
      }
    }
  },
);

await test(
  'PostgreSQL job search ranks title matches and applies structured filters',
  { timeout: 60_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const registry = new PostgresBoardRegistry(prisma);
    const store = new PostgresIngestionStore(prisma, {
      searchCursorSecret: Buffer.alloc(32, 7).toString('base64'),
    });
    const provider: ATSProvider = 'lever';
    const boardId = `relay-search-${randomUUID()}`;
    const timestamp = new Date().toISOString();
    const makeJob = (
      externalId: string,
      title: string,
      description: string,
      countryCode: string,
    ): JobDraft => {
      const url = `https://${boardId}.example/jobs/${externalId}`;

      return {
        source: { provider, boardId, externalId, canonicalUrl: url },
        title,
        description,
        publishedAt: '2026-06-01T00:00:00Z',
        department: 'Platform Engineering',
        employmentType: 'FULL_TIME',
        locations: [{ countryCode, workplaceType: 'REMOTE' }],
        applicationUrl: url,
      };
    };

    try {
      await registry.upsertCandidate({
        provider,
        boardId,
        sourceUrl: `https://${boardId}.example/careers`,
        source: 'manual',
        companyName: 'Northstar Systems',
        discoveredAt: timestamp,
      });
      await registry.recordVerification(provider, boardId, {
        provider,
        boardId,
        status: 'verified',
        checkedAt: timestamp,
      });

      const run = await store.createRun({ provider, boardId, startedAt: timestamp });

      await store.commitPage(run.id, {
        leaseGeneration: run.leaseGeneration,
        jobs: [
          makeJob('title-match', 'Staff Platform Engineer', 'Build distributed systems', 'US'),
          makeJob(
            'description-match',
            'Backend Engineer',
            'Staff platform engineer experience preferred',
            'IN',
          ),
          makeJob(
            'software-title-match',
            'Senior Software Engineer',
            'Build reliable application services',
            'US',
          ),
          makeJob(
            'software-description-only',
            'Hardware Engineer',
            'This role collaborates with software teams. Software engineer experience is required.',
            'US',
          ),
          makeJob(
            'frontend-title-match',
            'Senior Frontend Engineer',
            'Build accessible browser applications',
            'US',
          ),
          makeJob(
            'frontend-description-only',
            'ServiceNow Automation Developer',
            'Work with frontend engineering teams and frontend application developers.',
            'US',
          ),
        ],
        committedAt: timestamp,
      });

      const titleResults = await store.searchJobs({ query: 'Staff Platform Engineer' });

      assert.equal(titleResults[0]?.source.externalId, 'title-match');
      assert.equal(titleResults.length, 2);
      assert.equal(
        (
          await store.searchJobs({
            query: '  Staff   Platform Engineer  ',
            publishedAfter: '2026-01-01T00:00:00Z',
            publishedBefore: '2027-01-01T00:00:00+00:00',
          })
        ).length,
        2,
      );
      await assert.rejects(
        store.searchJobs({ query: 'engineer', publishedAfter: '2026-01-01T00:00:00' }),
        /explicit offset/u,
      );

      const firstPage = await store.searchJobsPage({
        query: 'Staff Platform Engineer',
        limit: 1,
      });

      assert.deepEqual(
        firstPage.jobs.map(({ source }) => source.externalId),
        ['title-match'],
      );
      assert.ok(firstPage.nextCursor);
      const secondPage = await store.searchJobsPage({
        query: 'Staff Platform Engineer',
        limit: 1,
        cursor: firstPage.nextCursor,
      });

      assert.deepEqual(
        secondPage.jobs.map(({ source }) => source.externalId),
        ['description-match'],
      );
      assert.equal(secondPage.nextCursor, undefined);
      await assert.rejects(
        store.searchJobsPage({
          query: 'different query',
          limit: 1,
          cursor: firstPage.nextCursor,
        }),
        /does not match/u,
      );

      const softwareResults = await store.searchJobs({
        query: 'software engineer',
        provider,
        boardId,
      });

      assert.deepEqual(
        softwareResults.map(({ source }) => source.externalId),
        ['software-title-match', 'software-description-only'],
      );

      const frontendResults = await store.searchJobs({
        query: 'frontend',
        provider,
        boardId,
      });

      assert.deepEqual(
        frontendResults.map(({ source }) => source.externalId),
        ['frontend-title-match', 'frontend-description-only'],
      );

      const companyResults = await store.searchJobs({ query: 'Northstar Systems' });

      assert.deepEqual(
        companyResults.map(({ source }) => source.externalId),
        [
          'description-match',
          'frontend-description-only',
          'frontend-title-match',
          'software-description-only',
          'software-title-match',
          'title-match',
        ],
      );

      const filtered = await store.searchJobs({
        query: 'engineer',
        countryCodes: ['IN'],
        workplaceTypes: ['REMOTE'],
        employmentTypes: ['FULL_TIME'],
        provider,
        boardId,
      });

      assert.deepEqual(
        filtered.map(({ source }) => source.externalId),
        ['description-match'],
      );
      assert.deepEqual(await store.searchJobs({ query: 'engineer', countryCodes: [] }), []);
      await assert.rejects(store.searchJobs({ query: '   ' }), /1–256 UTF-8 bytes/u);
      await assert.rejects(store.searchJobs({ query: 'x'.repeat(257) }), /1–256 UTF-8 bytes/u);
      await assert.rejects(store.searchJobs({ query: 'engineer', limit: 51 }), /between 1 and 50/u);
    } finally {
      const runs = await prisma.syncRun.findMany({
        where: { provider, boardId },
        select: { id: true },
      });

      await prisma.outboxEvent.deleteMany({
        where: {
          OR: [
            { aggregateId: { contains: boardId } },
            { aggregateId: { in: runs.map(({ id }) => id) } },
          ],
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
  'PostgreSQL rolls back job, outbox and checkpoint writes when a transaction fails',
  { timeout: 60_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const provider: ATSProvider = 'lever';
    const boardId = `relay-rollback-${randomUUID()}`;
    const timestamp = new Date().toISOString();
    const registry = new PostgresBoardRegistry(prisma);

    try {
      await registry.upsertCandidate({
        provider,
        boardId,
        sourceUrl: `https://${boardId}.example/careers`,
        source: 'manual',
        discoveredAt: timestamp,
      });

      await registry.recordVerification(provider, boardId, {
        provider,
        boardId,
        status: 'verified',
        checkedAt: timestamp,
      });

      const store = new PostgresIngestionStore(prisma);
      const run = await store.createRun({ provider, boardId, startedAt: timestamp });
      const failingPrisma = new Proxy(prisma, {
        get(target, property) {
          if (property !== '$transaction') {
            return Reflect.get(target, property, target);
          }

          return (callback: (transaction: Prisma.TransactionClient) => Promise<unknown>) =>
            target.$transaction((transaction) =>
              callback(
                new Proxy(transaction, {
                  get(transactionTarget, transactionProperty) {
                    if (transactionProperty !== 'outboxEvent') {
                      return Reflect.get(transactionTarget, transactionProperty, transactionTarget);
                    }

                    return new Proxy(transactionTarget.outboxEvent, {
                      get(delegate, method) {
                        if (method === 'create' || method === 'createMany') {
                          return async () => {
                            throw new Error('injected outbox write failure');
                          };
                        }

                        return Reflect.get(delegate, method, delegate);
                      },
                    });
                  },
                }),
              ),
            );
        },
      });
      const failingStore = new PostgresIngestionStore(failingPrisma);
      const externalId = 'transaction-rollback';
      const url = `https://${boardId}.example/jobs/${externalId}`;

      await assert.rejects(
        failingStore.commitPage(run.id, {
          leaseGeneration: run.leaseGeneration,
          jobs: [
            {
              source: { provider, boardId, externalId, canonicalUrl: url },
              title: 'Rollback target',
              employmentType: 'UNKNOWN',
              locations: [],
              applicationUrl: url,
            },
          ],
          committedAt: timestamp,
        }),
        /injected outbox write failure/u,
      );

      const [persistedJob, persistedRun, outboxEvents] = await Promise.all([
        prisma.job.findUnique({
          where: { provider_boardId_externalId: { provider, boardId, externalId } },
        }),
        prisma.syncRun.findUnique({ where: { id: run.id } }),
        prisma.outboxEvent.findMany({
          where: { aggregateId: `${provider}:${boardId}:${externalId}` },
        }),
      ]);

      assert.equal(persistedJob, null);
      assert.equal(persistedRun?.pagesFetched, 0);
      assert.equal(persistedRun?.jobsFetched, 0);
      assert.equal(persistedRun?.nextCursor, null);
      assert.equal(outboxEvents.length, 0);

      // A transient failure must not poison the run: the same page can be replayed successfully.
      const recovered = await store.commitPage(run.id, {
        leaseGeneration: run.leaseGeneration,
        jobs: [
          {
            source: { provider, boardId, externalId, canonicalUrl: url },
            title: 'Recovered write',
            employmentType: 'UNKNOWN',
            locations: [],
            applicationUrl: url,
          },
        ],
        committedAt: timestamp,
      });

      assert.equal(recovered.pagesFetched, 1);
      assert.equal(recovered.jobsFetched, 1);
      assert.equal(
        (
          await prisma.job.findUnique({
            where: { provider_boardId_externalId: { provider, boardId, externalId } },
          })
        )?.title,
        'Recovered write',
      );
    } finally {
      await prisma.outboxEvent.deleteMany({
        where: { aggregateId: { contains: boardId } },
      });
      await prisma.syncRun.deleteMany({ where: { provider, boardId } });
      await prisma.job.deleteMany({ where: { provider, boardId } });
      await prisma.board.deleteMany({ where: { provider, boardId } });
      await prisma.$disconnect();
    }
  },
);

await test(
  'PostgreSQL reconnects after an active backend connection is terminated',
  { timeout: 30_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const administrator = createPrismaClient(databaseUrl);

    try {
      await prisma.$connect();
      await administrator.$connect();

      await assert.rejects(
        prisma.$transaction(async (transaction) => {
          const backendRows = await transaction.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid()::int AS pid
          `;
          const pid = backendRows[0]?.pid;

          if (pid === undefined) {
            throw new Error('PostgreSQL did not return the active backend PID');
          }

          const terminated = await administrator.$queryRaw<{ terminated: boolean }[]>`
            SELECT pg_terminate_backend(${pid}) AS terminated
          `;

          assert.equal(terminated[0]?.terminated, true);
          await transaction.$queryRaw`SELECT 1`;
        }),
      );

      let recovered = false;
      let lastError: unknown;

      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          const result = await prisma.$queryRaw<{ value: number }[]>`SELECT 1::int AS value`;

          assert.equal(result[0]?.value, 1);
          recovered = true;
          break;
        } catch (error) {
          lastError = error;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }

      assert.equal(recovered, true, `PostgreSQL connection did not recover: ${String(lastError)}`);
    } finally {
      await Promise.allSettled([prisma.$disconnect(), administrator.$disconnect()]);
    }
  },
);

await test(
  'worker restart resumes persisted ingestion and reclaims an expired delivery lease',
  { timeout: 60_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    let restartedPrisma: ReturnType<typeof createPrismaClient> | undefined;
    const provider: ATSProvider = 'lever';
    const boardId = `relay-restart-${randomUUID()}`;
    const cleanupBoardIds = [boardId];
    const timestamp = new Date().toISOString();
    let subscriptionId: string | undefined;

    try {
      const registry = new PostgresBoardRegistry(prisma);

      await registry.upsertCandidate({
        provider,
        boardId,
        sourceUrl: `https://${boardId}.example/careers`,
        source: 'manual',
        discoveredAt: timestamp,
      });
      await registry.recordVerification(provider, boardId, {
        provider,
        boardId,
        status: 'verified',
        checkedAt: timestamp,
      });

      const ingestionStore = new PostgresIngestionStore(prisma);
      const webhookStore = new PostgresWebhookStore(prisma, Buffer.alloc(32, 9).toString('base64'));
      const run = await ingestionStore.createRun({ provider, boardId, startedAt: timestamp });
      const externalId = 'restart-persisted-job';
      const url = `https://${boardId}.example/jobs/${externalId}`;
      const page = {
        leaseGeneration: run.leaseGeneration,
        jobs: [
          {
            source: { provider, boardId, externalId, canonicalUrl: url },
            title: 'Persisted across worker restart',
            employmentType: 'UNKNOWN' as const,
            locations: [],
            applicationUrl: url,
          },
        ],
        committedAt: timestamp,
      };

      await ingestionStore.commitPage(run.id, page);
      const subscription = await webhookStore.create({
        url: 'https://receiver.example/relay',
        eventTypes: ['job.created'],
        enabled: true,
        secret: 'worker-restart-test-secret',
      });

      subscriptionId = subscription.id;

      // Verification emits board.verified; the page commit emits job.created.
      // Both outbox events are dispatched, but only job.created matches this subscription.
      assert.equal(await webhookStore.dispatchOutbox('worker-before-restart', 10, 30_000), 2);
      assert.equal(
        await prisma.webhookDelivery.count({ where: { subscriptionId, status: 'pending' } }),
        1,
      );

      const claimed = (await webhookStore.claimDeliveries('worker-before-restart', 1, 30_000))[0];

      assert.ok(claimed);
      await prisma.webhookDelivery.update({
        where: { id: claimed.id },
        data: { leaseUntil: new Date(0) },
      });

      // A fresh Prisma client models a new worker process with no in-memory state.
      await prisma.$disconnect();
      restartedPrisma = createPrismaClient(databaseUrl);
      await restartedPrisma.$connect();

      const restartedIngestionStore = new PostgresIngestionStore(restartedPrisma);
      const persistedRun = await restartedPrisma.syncRun.findUnique({ where: { id: run.id } });

      assert.equal(persistedRun?.pagesFetched, 1);
      assert.equal(persistedRun?.jobsFetched, 1);
      const replayedPage = await restartedIngestionStore.commitPage(run.id, page);

      assert.equal(replayedPage.pagesFetched, 1);
      assert.equal(replayedPage.jobsFetched, 1);

      const restartedWebhookStore = new PostgresWebhookStore(
        restartedPrisma,
        Buffer.alloc(32, 9).toString('base64'),
      );
      const reclaimed = (
        await restartedWebhookStore.claimDeliveries('worker-after-restart', 1, 30_000)
      )[0];

      assert.ok(reclaimed);
      assert.equal(reclaimed.id, claimed.id);
      assert.equal(reclaimed.attempts, claimed.attempts + 1);
      await restartedWebhookStore.markDelivered(
        reclaimed.id,
        'worker-after-restart',
        reclaimed.attempts,
        new Date().toISOString(),
        204,
      );

      const persistedDelivery = await restartedPrisma.webhookDelivery.findUnique({
        where: { id: claimed.id },
      });

      assert.equal(persistedDelivery?.status, 'delivered');
    } finally {
      const cleanupClient = restartedPrisma ?? prisma;

      try {
        if (subscriptionId !== undefined) {
          await cleanupClient.webhookSubscription.deleteMany({ where: { id: subscriptionId } });
        }

        const syncRuns = await cleanupClient.syncRun.findMany({
          where: { provider, boardId: { in: cleanupBoardIds } },
          select: { id: true },
        });

        await cleanupClient.outboxEvent.deleteMany({
          where: {
            OR: [
              ...cleanupBoardIds.map((id) => ({ aggregateId: { contains: id } })),
              { aggregateId: { in: syncRuns.map(({ id }) => id) } },
            ],
          },
        });
        await cleanupClient.syncRun.deleteMany({
          where: { provider, boardId: { in: cleanupBoardIds } },
        });
        await cleanupClient.job.deleteMany({
          where: { provider, boardId: { in: cleanupBoardIds } },
        });
        await cleanupClient.board.deleteMany({
          where: { provider, boardId: { in: cleanupBoardIds } },
        });
      } finally {
        await Promise.allSettled([
          prisma.$disconnect(),
          ...(restartedPrisma === undefined ? [] : [restartedPrisma.$disconnect()]),
        ]);
      }
    }
  },
);

await test(
  'PostgreSQL board verification and sync metadata remain consistent at concurrency eight',
  { timeout: 120_000 },
  async () => {
    if (databaseUrl === undefined || databaseUrl.trim() === '') {
      throw new Error('RELAY_TEST_DATABASE_URL is required.');
    }

    const prisma = createPrismaClient(databaseUrl, { maxConnections: 8 });
    const diagnostics: unknown[] = [];
    const provider: ATSProvider = 'lever';
    const boardIds = Array.from(
      { length: 8 },
      (_, index) => `relay-concurrency-${randomUUID()}-${index}`,
    );
    const sourceKeys = boardIds.map((boardId) => `${provider}:${boardId}`);
    const registry = new PostgresBoardRegistry(prisma, {
      processRole: 'integration-test',
      onTransactionDiagnostic: (event) => diagnostics.push(event),
    });
    const baseTime = Date.now();
    const timestamps = boardIds.map((_, index) => new Date(baseTime + index).toISOString());

    try {
      await Promise.all(
        boardIds.map((boardId, index) =>
          registry.upsertCandidate({
            provider,
            boardId,
            sourceUrl: `https://${boardId}.example/careers`,
            source: 'manual',
            discoveredAt: timestamps[index] as string,
          }),
        ),
      );

      await Promise.all(
        boardIds.map(async (boardId, index) => {
          const timestamp = timestamps[index] as string;

          await Promise.all([
            registry.recordVerification(provider, boardId, {
              provider,
              boardId,
              status: 'verified',
              checkedAt: timestamp,
            }),
            registry.recordSuccessfulSync(provider, boardId, timestamp, 10 + index),
          ]);
        }),
      );

      const boards = await prisma.board.findMany({
        where: { provider, boardId: { in: boardIds } },
      });

      assert.equal(boards.length, boardIds.length);

      for (let index = 0; index < boardIds.length; index += 1) {
        const boardId = boardIds[index] as string;
        const sourceKey = sourceKeys[index] as string;
        const board = boards.find((candidate) => candidate.boardId === boardId);

        assert.ok(board);
        assert.equal(board.status, 'verified');
        assert.equal(board.lastCheckedAt?.toISOString(), timestamps[index]);
        assert.equal(board.lastSuccessfulSyncAt?.toISOString(), timestamps[index]);
        assert.equal(board.jobCount, 10 + index);
        assert.equal(
          await prisma.boardVerificationAttempt.count({ where: { provider, boardId } }),
          1,
        );
        assert.equal(await prisma.outboxEvent.count({ where: { aggregateId: sourceKey } }), 1);
      }

      assert.equal(
        diagnostics.filter(
          (event) =>
            typeof event === 'object' &&
            event !== null &&
            'phase' in event &&
            event.phase === 'exhausted',
        ).length,
        0,
      );
    } finally {
      await prisma.outboxEvent.deleteMany({ where: { aggregateId: { in: sourceKeys } } });
      await prisma.atsSource.deleteMany({ where: { sourceKey: { in: sourceKeys } } });
      await prisma.board.deleteMany({ where: { provider, boardId: { in: boardIds } } });
      await prisma.$disconnect();
    }
  },
);
