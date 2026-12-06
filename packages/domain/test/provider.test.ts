import assert from 'node:assert/strict';
import test from 'node:test';

import { ATS_PROVIDERS, ATSProviderSchema, isATSProvider } from '../src/provider.ts';

await test('provider registry contains the initial nine ATS integrations', () => {
  assert.deepEqual(ATS_PROVIDERS, [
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
});

await test('provider validation accepts known providers and rejects unknown values', () => {
  assert.equal(isATSProvider('greenhouse'), true);
  assert.equal(isATSProvider('unknown-provider'), false);
  assert.equal(isATSProvider(null), false);
  assert.equal(ATSProviderSchema.safeParse('ashby').success, true);
});
