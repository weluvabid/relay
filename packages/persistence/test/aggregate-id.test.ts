import assert from 'node:assert/strict';
import test from 'node:test';

import { jobAggregateId } from '../src/aggregate-id.ts';

await test('job aggregate IDs retain compact encoding for ordinary identifiers', () => {
  assert.equal(jobAggregateId('lever', 'acme', 'role-1'), 'lever:acme:role-1');
});

await test('job aggregate IDs avoid delimiter collisions', () => {
  const boardA = 'acme:team';
  const externalA = 'role';
  const boardB = 'acme';
  const externalB = 'team:role';
  const first = jobAggregateId('lever', boardA, externalA);
  const second = jobAggregateId('lever', boardB, externalB);

  assert.equal(`lever:${boardA}:${externalA}`, `lever:${boardB}:${externalB}`);
  assert.notEqual(first, second);
  assert.equal(first, JSON.stringify(['lever', boardA, externalA]));
  assert.equal(second, JSON.stringify(['lever', boardB, externalB]));
});
