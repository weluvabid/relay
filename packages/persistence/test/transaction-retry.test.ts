import assert from 'node:assert/strict';
import test from 'node:test';

import { retrySerializableTransaction } from '../src/transaction-retry.ts';
import type { TransactionDiagnosticEvent } from '../src/transaction-retry.ts';

await test('serializable transaction retries P2034 conflicts and reports recovery diagnostics', async () => {
  let attempts = 0;
  const delays: number[] = [];
  const diagnostics: TransactionDiagnosticEvent[] = [];

  const result = await retrySerializableTransaction(
    async () => {
      attempts += 1;

      if (attempts < 3) {
        throw Object.assign(new Error('Transaction write conflict'), { code: 'P2034' });
      }

      return 'committed';
    },
    {
      baseDelayMs: 10,
      maxDelayMs: 100,
      random: () => 0,
      sleep: async (delayMs) => {
        delays.push(delayMs);
      },
      context: {
        name: 'board.record_verification',
        processRole: 'test',
        provider: 'ashby',
        boardId: 'example',
      },
      onDiagnostic: (event) => diagnostics.push(event),
    },
  );

  assert.equal(result, 'committed');
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [10, 20]);
  assert.deepEqual(
    diagnostics.map(({ phase, attempt }) => ({ phase, attempt })),
    [
      { phase: 'retry_scheduled', attempt: 1 },
      { phase: 'retry_scheduled', attempt: 2 },
      { phase: 'recovered', attempt: 2 },
    ],
  );
  assert.equal(diagnostics[0]?.name, 'board.record_verification');
  assert.equal(diagnostics[0]?.provider, 'ashby');
  assert.equal(diagnostics[0]?.boardId, 'example');
  assert.equal(diagnostics[0]?.errorCode, 'P2034');
  assert.equal(diagnostics[2]?.errorCode, 'P2034');
  assert.equal(diagnostics[0]?.maxRetries, 8);
  assert.ok((diagnostics[0]?.durationMs ?? -1) >= 0);
});

await test('serializable transaction retries PostgreSQL serialization and deadlock SQLSTATEs', async () => {
  for (const sqlState of ['40001', '40P01']) {
    let attempts = 0;

    const result = await retrySerializableTransaction(
      async () => {
        attempts += 1;

        if (attempts === 1) {
          throw Object.assign(new Error('database transaction aborted'), { code: sqlState });
        }

        return 'committed';
      },
      { baseDelayMs: 0, maxDelayMs: 0, sleep: async () => undefined },
    );

    assert.equal(result, 'committed');
    assert.equal(attempts, 2);
  }
});

await test('serializable transaction recognizes wrapped Prisma conflicts', async () => {
  let attempts = 0;

  const result = await retrySerializableTransaction(
    async () => {
      attempts += 1;

      if (attempts === 1) {
        throw Object.assign(new Error('wrapped transaction failure'), {
          cause: Object.assign(new Error('serialization conflict'), { code: 'P2034' }),
        });
      }

      return 'committed';
    },
    { baseDelayMs: 0, maxDelayMs: 0, sleep: async () => undefined },
  );

  assert.equal(result, 'committed');
  assert.equal(attempts, 2);
});

await test('serializable transaction retries adapter TransactionWriteConflict errors', async () => {
  let attempts = 0;
  const diagnostics: TransactionDiagnosticEvent[] = [];

  const result = await retrySerializableTransaction(
    async () => {
      attempts += 1;

      if (attempts === 1) {
        throw new Error('TransactionWriteConflict');
      }

      return 'committed';
    },
    {
      baseDelayMs: 0,
      maxDelayMs: 0,
      sleep: async () => undefined,
      onDiagnostic: (event) => diagnostics.push(event),
    },
  );

  assert.equal(result, 'committed');
  assert.equal(attempts, 2);
  assert.equal(diagnostics[0]?.errorCode, 'TransactionWriteConflict');
});

await test('serializable transaction retries Prisma PostgreSQL adapter conflicts with original SQLSTATE', async () => {
  let attempts = 0;
  const diagnostics: TransactionDiagnosticEvent[] = [];

  const result = await retrySerializableTransaction(
    async () => {
      attempts += 1;

      if (attempts === 1) {
        throw Object.assign(new Error('TransactionWriteConflict'), {
          name: 'DriverAdapterError',
          cause: {
            originalCode: '40001',
            originalMessage:
              'could not serialize access due to read/write dependencies among transactions',
            kind: 'TransactionWriteConflict',
          },
        });
      }

      return 'committed';
    },
    {
      baseDelayMs: 0,
      maxDelayMs: 0,
      sleep: async () => undefined,
      onDiagnostic: (event) => diagnostics.push(event),
    },
  );

  assert.equal(result, 'committed');
  assert.equal(attempts, 2);
  assert.equal(diagnostics[0]?.errorCode, 'TransactionWriteConflict');
  assert.equal(diagnostics[0]?.sqlState, '40001');
});

await test('serializable transaction tolerates eight consecutive serialization conflicts', async () => {
  let attempts = 0;
  const diagnostics: TransactionDiagnosticEvent[] = [];

  const result = await retrySerializableTransaction(
    async () => {
      attempts += 1;

      if (attempts <= 8) {
        throw Object.assign(new Error('serialization failure'), { code: '40001' });
      }

      return 'committed';
    },
    {
      baseDelayMs: 0,
      maxDelayMs: 0,
      sleep: async () => undefined,
      onDiagnostic: (event) => diagnostics.push(event),
    },
  );

  assert.equal(result, 'committed');
  assert.equal(attempts, 9);
  assert.equal(diagnostics.at(-1)?.phase, 'recovered');
  assert.equal(diagnostics.at(-1)?.attempt, 8);
  assert.equal(diagnostics.at(-1)?.maxRetries, 8);
});

await test('serializable transaction does not retry unrelated errors', async () => {
  const failure = new Error('Constraint violation');
  let attempts = 0;
  const diagnostics: unknown[] = [];

  await assert.rejects(
    retrySerializableTransaction(
      async () => {
        attempts += 1;
        throw failure;
      },
      { onDiagnostic: (event) => diagnostics.push(event) },
    ),
    failure,
  );

  assert.equal(attempts, 1);
  assert.deepEqual(diagnostics, []);
});

await test('serializable transaction reports and propagates a conflict after retry exhaustion', async () => {
  const failure = Object.assign(new Error('Transaction write conflict'), { code: 'P2034' });
  let attempts = 0;
  const diagnostics: TransactionDiagnosticEvent[] = [];

  await assert.rejects(
    retrySerializableTransaction(
      async () => {
        attempts += 1;
        throw failure;
      },
      {
        maxRetries: 2,
        baseDelayMs: 0,
        maxDelayMs: 0,
        sleep: async () => undefined,
        context: { name: 'board.record_successful_sync', processRole: 'test' },
        onDiagnostic: (event) => diagnostics.push(event),
      },
    ),
    failure,
  );

  assert.equal(attempts, 3);
  assert.deepEqual(
    diagnostics.map(({ phase, attempt }) => ({ phase, attempt })),
    [
      { phase: 'retry_scheduled', attempt: 1 },
      { phase: 'retry_scheduled', attempt: 2 },
      { phase: 'exhausted', attempt: 3 },
    ],
  );
});
