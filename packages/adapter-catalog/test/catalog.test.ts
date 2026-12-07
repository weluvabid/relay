import assert from 'node:assert/strict';
import test from 'node:test';

import { createDefaultAdapters } from '../src/index.ts';

await test('default adapter catalog registers every supported provider exactly once', () => {
  const adapters = createDefaultAdapters({ TEAMTAILOR_REGION: 'au' });
  const providers = adapters.map((adapter) => adapter.provider);

  assert.deepEqual(providers, [
    'ashby',
    'greenhouse',
    'lever',
    'workday',
    'smartrecruiters',
    'workable',
    'recruitee',
    'teamtailor',
    'pinpoint',
  ]);
  assert.equal(new Set(providers).size, providers.length);
});

await test('adapter catalog rejects invalid environment configuration before constructing adapters', () => {
  assert.throws(() => createDefaultAdapters({ TEAMTAILOR_REGION: 'invalid' }), /TEAMTAILOR_REGION/);
});
