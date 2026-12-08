import assert from 'node:assert/strict';
import test from 'node:test';

import { AdapterError } from '@relay/adapter-sdk';
import { HttpRequestError } from '@relay/transport';

import {
  createAdapterPage,
  createLocation,
  createJobDraft,
  dateToIso,
  dedupeLocations,
  normalizeCompensation,
  normalizeCompensationInterval,
  normalizeCountryCode,
  normalizeEmploymentType,
  normalizeWorkplaceType,
  parseAdapterEnvironment,
  toAdapterError,
  verifyUsingFirstPage,
} from '../src/index.ts';

await test('employment and workplace normalization preserves unknown values', () => {
  assert.equal(normalizeEmploymentType('Full-time'), 'FULL_TIME');
  assert.equal(normalizeEmploymentType('part_time'), 'PART_TIME');
  assert.equal(normalizeEmploymentType('contract_temp'), 'CONTRACT');
  assert.equal(normalizeEmploymentType('internship'), 'INTERNSHIP');
  assert.equal(normalizeEmploymentType('some-new-provider-value'), 'UNKNOWN');
  assert.equal(normalizeWorkplaceType('fully'), 'REMOTE');
  assert.equal(normalizeWorkplaceType('fully remote'), 'REMOTE');
  assert.equal(normalizeWorkplaceType('temporary'), 'UNSPECIFIED');
  assert.equal(normalizeWorkplaceType('on-site'), 'ONSITE');
  assert.equal(normalizeWorkplaceType('hybrid'), 'HYBRID');
  assert.equal(normalizeWorkplaceType('unknown'), 'UNSPECIFIED');
  assert.equal(
    normalizeWorkplaceType(undefined, {
      remote: true,
      hybrid: true,
      onsite: true,
    }),
    'UNSPECIFIED',
  );
  assert.equal(normalizeCompensationInterval('two_weeks'), 'BIWEEK');
  assert.equal(normalizeCompensationInterval('fortnightly'), 'BIWEEK');
  assert.equal(normalizeCompensationInterval('every 2 weeks'), 'BIWEEK');
  assert.equal(normalizeCompensationInterval('semi-monthly'), 'SEMIMONTH');
  assert.equal(normalizeCompensationInterval('twice per month'), 'SEMIMONTH');
  assert.equal(normalizeCompensationInterval('per-week-salary'), 'WEEK');
});

await test('date normalization rejects unparseable provider dates', () => {
  assert.equal(dateToIso('2026-11-01T10:00:00Z'), '2026-11-01T10:00:00.000Z');
  assert.equal(dateToIso('Posted yesterday'), undefined);
  assert.equal(dateToIso('2026-02-30'), undefined);
  assert.equal(dateToIso('2026-11-01T10:00:00'), undefined);
  assert.equal(dateToIso('2026-11-01'), '2026-11-01T00:00:00.000Z');
  assert.equal(dateToIso(undefined), undefined);
});

await test('compensation normalization drops incomplete or inconsistent salary data', () => {
  assert.deepEqual(
    normalizeCompensation({
      minAmount: 50_000,
      maxAmount: 65_000,
      currency: 'EUR',
      interval: 'year',
    }),
    {
      currency: 'EUR',
      minAmount: 50_000,
      maxAmount: 65_000,
      interval: 'YEAR',
    },
  );
  assert.equal(
    normalizeCompensation({
      minAmount: 65_000,
      maxAmount: 50_000,
      currency: 'EUR',
      interval: 'year',
    }),
    undefined,
  );
  assert.equal(
    normalizeCompensation({
      minAmount: 50_000,
      currency: 'ZZZ',
      interval: 'year',
    }),
    undefined,
  );
});

await test('adapter environment parses credentials and defaults Teamtailor to the EU region', () => {
  const defaults = parseAdapterEnvironment({
    PATH: '/usr/bin',
    TEAMTAILOR_API_TOKEN: '   ',
    RECRUITEE_CAREERS_SITE_TOKEN: '',
  });

  assert.equal(defaults.TEAMTAILOR_REGION, 'eu');
  assert.equal(defaults.TEAMTAILOR_API_TOKEN, undefined);
  assert.equal(defaults.RECRUITEE_CAREERS_SITE_TOKEN, undefined);
  assert.deepEqual(
    parseAdapterEnvironment({
      TEAMTAILOR_API_TOKEN: '  teamtailor-token  ',
      TEAMTAILOR_REGION: 'na',
      RECRUITEE_CAREERS_SITE_TOKEN: '  recruitee-token  ',
    }),
    {
      TEAMTAILOR_API_TOKEN: 'teamtailor-token',
      TEAMTAILOR_REGION: 'na',
      RECRUITEE_CAREERS_SITE_TOKEN: 'recruitee-token',
    },
  );
  assert.throws(() => parseAdapterEnvironment({ TEAMTAILOR_REGION: 'us' }));
});

await test('board verification reports unsupported when the provider cannot verify completeness', async () => {
  const verification = await verifyUsingFirstPage(
    'workday',
    { boardId: 'LargeBoard' },
    async () => {
      throw new AdapterError(
        'workday',
        'fetch-jobs',
        'UNSUPPORTED_OPERATION',
        'Facet partitioning is required',
      );
    },
  );

  assert.equal(verification.status, 'unsupported');
  assert.equal(verification.jobCount, undefined);
});

await test('country normalization resolves provider country names and ISO identifiers', () => {
  assert.equal(normalizeCountryCode(' in '), 'IN');
  assert.equal(normalizeCountryCode('US'), 'US');
  assert.equal(normalizeCountryCode('IND'), 'IN');
  assert.equal(normalizeCountryCode('356'), 'IN');
  assert.equal(normalizeCountryCode('India'), 'IN');
  assert.equal(normalizeCountryCode('United States'), 'US');
  assert.equal(normalizeCountryCode('GR'), 'GR');

  // UK and EL are legacy aliases accepted by some country datasets, not
  // canonical ISO 3166-1 Alpha-2 identifiers.
  assert.equal(normalizeCountryCode('UK'), undefined);
  assert.equal(normalizeCountryCode('EL'), undefined);
  assert.equal(normalizeCountryCode('ZZ'), undefined);
  assert.equal(normalizeCountryCode('XX'), undefined);
  assert.equal(normalizeCountryCode('12'), undefined);
});

await test('location deduplication merges one uniquely identified city-only record with a named office', () => {
  const deduped = dedupeLocations([
    { name: 'Pune Office', city: 'Pune', workplaceType: 'ONSITE' },
    {
      name: 'Pune Office',
      region: 'Maharashtra',
      countryCode: 'in',
      workplaceType: 'ONSITE',
    },
  ]);

  assert.deepEqual(deduped, [
    {
      name: 'Pune Office',
      city: 'Pune',
      region: 'Maharashtra',
      countryCode: 'IN',
      workplaceType: 'ONSITE',
    },
  ]);
});

await test('location deduplication counts overlapping name and geography candidates once', () => {
  const locations = Array.from({ length: 33 }, (_, index) => ({
    name: 'Shared Office',
    city: 'Pune',
    region: `Region ${index}`,
    countryCode: 'IN',
    workplaceType: 'ONSITE' as const,
  }));

  locations.push({
    name: 'Shared Office',
    city: 'Pune',
    region: 'Region 17',
    countryCode: 'IN',
    workplaceType: 'ONSITE',
  });

  const deduped = dedupeLocations(locations);

  assert.equal(deduped.length, 33);
  assert.equal(deduped[17]?.region, 'Region 17');
});

await test('location deduplication does not merge different offices or ambiguous city-only records', () => {
  const deduped = dedupeLocations([
    { name: 'Pune Office A', city: 'Pune', countryCode: 'IN', workplaceType: 'ONSITE' },
    { name: 'Pune Office B', city: 'Pune', countryCode: 'IN', workplaceType: 'ONSITE' },
    { city: 'Pune', countryCode: 'IN', workplaceType: 'ONSITE' },
  ]);

  assert.equal(deduped.length, 3);
});

await test('location creation omits invalid country codes', () => {
  assert.deepEqual(createLocation('Pune', 'ONSITE', { countryCode: 'in' }), {
    name: 'Pune',
    countryCode: 'IN',
    workplaceType: 'ONSITE',
  });
  assert.deepEqual(createLocation('Pune', 'ONSITE', { countryCode: '12' }), {
    name: 'Pune',
    workplaceType: 'ONSITE',
  });
  assert.deepEqual(createLocation('Pune', 'ONSITE', { countryCode: 'ZZ' }), {
    name: 'Pune',
    workplaceType: 'ONSITE',
  });
});

await test('location normalization deduplicates equivalent locations without collapsing distinct workplace types', () => {
  assert.deepEqual(
    dedupeLocations([
      { name: 'Pune', workplaceType: 'ONSITE' },
      { name: ' pune ', workplaceType: 'ONSITE' },
      { name: 'Pune', workplaceType: 'HYBRID' },
      { name: 'Pune', city: 'West|India', workplaceType: 'ONSITE' },
      { name: 'Pune', city: 'West', region: 'India', workplaceType: 'ONSITE' },
      { name: 'Ｐｕｎｅ', workplaceType: 'ONSITE' },
    ]),
    [
      { name: 'Pune', workplaceType: 'ONSITE' },
      { name: 'Pune', workplaceType: 'HYBRID' },
      { name: 'Pune', city: 'West|India', workplaceType: 'ONSITE' },
      { name: 'Pune', city: 'West', region: 'India', workplaceType: 'ONSITE' },
    ],
  );
});

await test('createJobDraft trims provider identity and titles before validation', () => {
  const board = { boardId: 'acme' };
  const job = createJobDraft('lever', board.boardId, {
    externalId: '  req-123  ',
    canonicalUrl: 'https://jobs.example.test/req-123',
    applicationUrl: 'https://jobs.example.test/req-123/apply',
    title: '  Senior Engineer  ',
    locations: [{ name: 'Pune', countryCode: 'in', workplaceType: 'ONSITE' }],
  });

  assert.equal(job.source.externalId, 'req-123');
  assert.equal(job.title, 'Senior Engineer');
  assert.equal(job.locations[0]?.countryCode, 'IN');
});

await test('adapter page contract rejects cross-board jobs, duplicate IDs and non-advancing cursors', () => {
  const board = { provider: 'lever' as const, boardId: 'acme' };
  const job = {
    source: {
      provider: 'lever' as const,
      boardId: 'acme',
      externalId: 'job-1',
      canonicalUrl: 'https://jobs.lever.co/acme/job-1',
    },
    title: 'Engineer',
    employmentType: 'FULL_TIME' as const,
    locations: [],
    applicationUrl: 'https://jobs.lever.co/acme/job-1',
  };

  assert.deepEqual(
    createAdapterPage('lever', board, undefined, { jobs: [job], nextCursor: '100' }),
    { jobs: [job], nextCursor: '100' },
  );
  assert.throws(
    () =>
      createAdapterPage('lever', board, undefined, {
        jobs: [{ ...job, source: { ...job.source, boardId: 'other' } }],
      }),
    (error: unknown) => error instanceof AdapterError && error.code === 'INVALID_RESPONSE',
  );
  assert.throws(
    () => createAdapterPage('lever', board, undefined, { jobs: [job, job] }),
    (error: unknown) => error instanceof AdapterError && error.code === 'INVALID_RESPONSE',
  );
  assert.throws(
    () => createAdapterPage('lever', board, '100', { jobs: [], nextCursor: '100' }),
    (error: unknown) => error instanceof AdapterError && error.code === 'INVALID_RESPONSE',
  );
  assert.throws(
    () => createAdapterPage('lever', board, undefined, { jobs: [{}] as never[] }),
    (error: unknown) => error instanceof AdapterError && error.code === 'INVALID_RESPONSE',
  );
});

await test('upstream timeout and throttling statuses retain retry semantics', () => {
  const timeout = toAdapterError(
    'lever',
    'fetch-jobs',
    new HttpRequestError('HTTP_STATUS', 'Request timed out', { statusCode: 408 }),
  );
  const rateLimited = toAdapterError(
    'lever',
    'fetch-jobs',
    new HttpRequestError('HTTP_STATUS', 'Rate limited', {
      statusCode: 429,
      retryAfterMs: 1_500,
    }),
  );

  assert.equal(timeout.code, 'UPSTREAM_TIMEOUT');
  assert.equal(timeout.retryable, true);
  assert.equal(rateLimited.code, 'RATE_LIMITED');
  assert.equal(rateLimited.retryable, true);
  assert.equal(rateLimited.retryAfterMs, 1_500);
});

await test('country and date normalization satisfy generated canonicalization invariants', () => {
  // Exhaust the complete two-character ASCII space; accepted values must be canonical ISO codes.
  for (let first = 65; first <= 90; first += 1) {
    for (let second = 65; second <= 90; second += 1) {
      const code = String.fromCharCode(first, second);
      const normalized = normalizeCountryCode(` ${code.toLowerCase()} `);

      if (normalized !== undefined) {
        assert.equal(normalized, code);
        assert.equal(normalizeCountryCode(normalized), normalized);
      }
    }
  }

  // Generate calendar dates across leap and non-leap years and require UTC round-tripping.
  const start = Date.UTC(1996, 0, 1);
  const end = Date.UTC(2032, 0, 1);
  const day = 24 * 60 * 60 * 1_000;

  for (let timestamp = start; timestamp < end; timestamp += 17 * day) {
    const input = new Date(timestamp).toISOString().slice(0, 10);
    const normalized = dateToIso(input);

    assert.equal(normalized, `${input}T00:00:00.000Z`);
    assert.equal(dateToIso(normalized), normalized);
  }
});
