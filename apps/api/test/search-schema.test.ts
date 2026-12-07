import assert from 'node:assert/strict';
import test from 'node:test';

import { JobSearchQuerySchema } from '../src/schemas.ts';

await test('API search schema returns the canonical query used by the stores', () => {
  const parsed = JobSearchQuerySchema.parse({ query: '  Senior\t\nEngineer  ' });

  assert.equal(parsed.query, 'Senior Engineer');
});

await test('API search schema rejects blank and oversized normalized queries', () => {
  assert.equal(JobSearchQuerySchema.safeParse({ query: ' \t\n ' }).success, false);
  assert.equal(JobSearchQuerySchema.safeParse({ query: 'é'.repeat(129) }).success, false);
});
