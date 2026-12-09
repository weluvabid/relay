import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { Prisma } from '../generated/prisma/client.ts';
import { createPrismaClient } from '../src/index.ts';

const databaseUrl = process.env.RELAY_TEST_DATABASE_URL;

if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
  throw new Error(
    'RELAY_TEST_DATABASE_URL is required. Run this test through pnpm test:integration.',
  );
}

interface ExplainRow {
  readonly 'QUERY PLAN': unknown;
}

interface PlanNode {
  readonly 'Node Type'?: string;
  readonly 'Index Name'?: string;
  readonly 'Relation Name'?: string;
  readonly 'Actual Rows'?: number;
  readonly 'Actual Total Time'?: number;
  readonly Plans?: readonly PlanNode[];
}

function extractPlan(value: unknown): PlanNode {
  const document = Array.isArray(value) ? value[0] : value;

  if (document === null || typeof document !== 'object' || !('Plan' in document)) {
    throw new Error(`PostgreSQL returned an unexpected EXPLAIN document: ${JSON.stringify(value)}`);
  }

  return (document as { readonly Plan: PlanNode }).Plan;
}

function flattenPlan(root: PlanNode): PlanNode[] {
  const nodes: PlanNode[] = [];
  const pending = [root];

  while (pending.length > 0) {
    const node = pending.pop();

    if (node === undefined) {
      continue;
    }

    nodes.push(node);

    if (node.Plans !== undefined) {
      pending.push(...node.Plans);
    }
  }

  return nodes;
}

function describePlan(root: PlanNode): string {
  return flattenPlan(root)
    .map((node) => {
      const relation = node['Relation Name'] === undefined ? '' : ` ${node['Relation Name']}`;
      const index = node['Index Name'] === undefined ? '' : ` using ${node['Index Name']}`;
      const rows = node['Actual Rows'] === undefined ? '' : ` rows=${node['Actual Rows']}`;
      const time =
        node['Actual Total Time'] === undefined
          ? ''
          : ` time=${node['Actual Total Time'].toFixed(3)}ms`;

      return `${node['Node Type'] ?? 'Unknown'}${relation}${index}${rows}${time}`;
    })
    .join('\n');
}

async function explain(
  prisma: ReturnType<typeof createPrismaClient>,
  query: Prisma.Sql,
): Promise<PlanNode> {
  const rows = await prisma.$queryRaw<ExplainRow[]>(query);
  const row = rows[0];

  assert.ok(row, 'EXPLAIN did not return a plan');

  return extractPlan(row['QUERY PLAN']);
}

function assertIndexUsed(root: PlanNode, expectedIndex: string): void {
  const nodes = flattenPlan(root);
  const indexNames = nodes.map((node) => node['Index Name']).filter(Boolean);

  assert.ok(
    indexNames.includes(expectedIndex),
    `Expected ${expectedIndex} in the execution plan, received:\n${describePlan(root)}`,
  );
}

await test(
  'PostgreSQL query plans use the intended search, queue and retention indexes',
  { timeout: 120_000 },
  async () => {
    const prisma = createPrismaClient(databaseUrl);
    const fixture = `query-plan-${randomUUID()}`;
    const boardId = fixture;
    const subscriptionId = `${fixture}-subscription`;
    const rowCount = 20_000;
    const timestamp = new Date();

    try {
      await prisma.board.create({
        data: {
          provider: 'lever',
          boardId,
          providerBoardId: boardId,
          source: 'manual',
          status: 'verified',
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      });

      await prisma.webhookSubscription.create({
        data: {
          id: subscriptionId,
          url: 'https://query-plan.example.test/webhook',
          secret: 'query-plan-test-secret',
          eventTypes: ['job.created'],
          enabled: true,
        },
      });

      await prisma.$executeRaw(Prisma.sql`
        INSERT INTO jobs (
          id, provider, board_id, external_id, canonical_url, title,
          employment_type, locations, application_url, is_active,
          last_seen_at, revision, created_at, persisted_at
        )
        SELECT
          ${fixture} || '-job-' || series.i::text,
          'lever'::ats_provider,
          ${boardId},
          series.i::text,
          'https://query-plan.example.test/jobs/' || series.i::text,
          CASE
            WHEN series.i % 500 = 0 THEN 'Platform Engineer'
            ELSE 'Customer Support Associate'
          END,
          'FULL_TIME'::employment_type,
          '[]'::jsonb,
          'https://query-plan.example.test/apply/' || series.i::text,
          TRUE,
          clock_timestamp(),
          1,
          clock_timestamp() - (series.i * INTERVAL '1 second'),
          clock_timestamp()
        FROM generate_series(1, ${rowCount}) AS series(i)
      `);

      await prisma.$executeRaw(Prisma.sql`
        INSERT INTO outbox_events (
          id, event_type, version, aggregate_type, aggregate_id, dedupe_key,
          payload, occurred_at, created_at, dispatched_at, dead_lettered_at,
          lease_owner, lease_until, attempts
        )
        SELECT
          ${fixture} || '-event-' || series.i::text,
          'job.created',
          1,
          'job',
          ${fixture},
          ${fixture} || '-dedupe-' || series.i::text,
          '{}'::jsonb,
          clock_timestamp() - (series.i * INTERVAL '1 second'),
          clock_timestamp() - (series.i * INTERVAL '1 second'),
          CASE WHEN series.i % 1000 = 0 THEN NULL ELSE clock_timestamp() END,
          NULL,
          NULL,
          NULL,
          0
        FROM generate_series(1, ${rowCount}) AS series(i)
      `);

      await prisma.$executeRaw(Prisma.sql`
        INSERT INTO webhook_deliveries (
          id, event_id, subscription_id, status, attempts, next_attempt_at,
          lease_owner, lease_until, delivered_at, last_error, created_at
        )
        SELECT
          ${fixture} || '-delivery-' || series.i::text,
          ${fixture} || '-event-' || series.i::text,
          ${subscriptionId},
          CASE WHEN series.i % 1000 = 0 THEN 'pending' ELSE 'delivered' END,
          0,
          NULL,
          NULL,
          NULL,
          CASE WHEN series.i % 1000 = 0 THEN NULL ELSE clock_timestamp() END,
          NULL,
          clock_timestamp() - (series.i * INTERVAL '1 second')
        FROM generate_series(1, ${rowCount}) AS series(i)
      `);

      await prisma.$executeRaw(Prisma.sql`
        INSERT INTO sync_runs (
          id, provider, board_id, status, started_at, updated_at,
          lease_generation, completed_at, pages_fetched, jobs_fetched,
          unique_jobs_fetched, next_cursor, failure_code, failure_message,
          failure_retryable
        )
        SELECT
          ${fixture} || '-run-' || series.i::text,
          'lever'::ats_provider,
          ${boardId},
          'succeeded'::sync_run_status,
          clock_timestamp() - (series.i * INTERVAL '1 second'),
          CASE
            WHEN series.i % 5 = 0 THEN clock_timestamp() + INTERVAL '1 day'
            ELSE clock_timestamp() - INTERVAL '1 day'
          END,
          1,
          CASE
            WHEN series.i % 5 = 0 THEN clock_timestamp() + INTERVAL '1 day'
            ELSE clock_timestamp() - INTERVAL '1 day'
          END,
          1,
          1,
          1,
          NULL,
          NULL,
          NULL,
          NULL
        FROM generate_series(1, ${rowCount}) AS series(i)
      `);

      await prisma.$executeRaw`ANALYZE jobs`;
      await prisma.$executeRaw`ANALYZE outbox_events`;
      await prisma.$executeRaw`ANALYZE webhook_deliveries`;
      await prisma.$executeRaw`ANALYZE sync_runs`;

      const searchPlan = await explain(
        prisma,
        Prisma.sql`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT id
          FROM jobs
          WHERE is_active = TRUE
            AND search_document @@ plainto_tsquery('simple'::regconfig, 'platform engineer')
          LIMIT 100
        `,
      );

      assertIndexUsed(searchPlan, 'jobs_search_document_gin_idx');

      const outboxPlan = await explain(
        prisma,
        Prisma.sql`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT id
          FROM outbox_events
          WHERE dispatched_at IS NULL
            AND dead_lettered_at IS NULL
            AND (lease_until IS NULL OR lease_until < clock_timestamp())
          ORDER BY created_at ASC, id ASC
          LIMIT 100
          FOR UPDATE SKIP LOCKED
        `,
      );

      assertIndexUsed(outboxPlan, 'outbox_events_dispatch_idx');

      const deliveryPlan = await explain(
        prisma,
        Prisma.sql`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          SELECT delivery.id
          FROM webhook_deliveries AS delivery
          WHERE (
            delivery.status IN ('pending', 'retry')
            AND (delivery.next_attempt_at IS NULL OR delivery.next_attempt_at <= clock_timestamp())
          ) OR (
            delivery.status = 'delivering'
            AND (delivery.lease_until IS NULL OR delivery.lease_until < clock_timestamp())
          )
          ORDER BY delivery.created_at ASC, delivery.id ASC
          LIMIT 100
          FOR UPDATE SKIP LOCKED
        `,
      );

      assertIndexUsed(deliveryPlan, 'webhook_deliveries_claim_idx');

      const retentionPlan = await explain(
        prisma,
        Prisma.sql`
          EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
          WITH candidates AS (
            SELECT id
            FROM sync_runs
            WHERE (
              (status <> 'running'::sync_run_status
                AND completed_at IS NOT NULL
                AND completed_at < clock_timestamp())
              OR (status = 'running'::sync_run_status
                AND updated_at < clock_timestamp())
            )
            ORDER BY COALESCE(completed_at, updated_at) ASC, id ASC
            LIMIT 500
            FOR UPDATE SKIP LOCKED
          )
          SELECT id FROM candidates
        `,
      );

      assertIndexUsed(retentionPlan, 'sync_runs_retention_order_idx');

      process.stdout.write(
        [
          'PostgreSQL query-plan regression checks:',
          `  job search:\n${describePlan(searchPlan)}`,
          `  outbox dispatch:\n${describePlan(outboxPlan)}`,
          `  webhook delivery claims:\n${describePlan(deliveryPlan)}`,
          `  sync-run retention:\n${describePlan(retentionPlan)}`,
          '',
        ].join('\n'),
      );
    } finally {
      await prisma.webhookSubscription.deleteMany({ where: { id: subscriptionId } });
      await prisma.outboxEvent.deleteMany({
        where: { id: { startsWith: `${fixture}-event-` } },
      });
      await prisma.syncRun.deleteMany({ where: { boardId, provider: 'lever' } });
      await prisma.job.deleteMany({ where: { boardId, provider: 'lever' } });
      await prisma.board.deleteMany({ where: { boardId, provider: 'lever' } });
      await prisma.$disconnect();
    }
  },
);
