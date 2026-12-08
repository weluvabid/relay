import assert from 'node:assert/strict';
import test from 'node:test';

import { analyzeProvider, classifyProviderStatus } from './audit-adapter-normalization.mjs';

await test('Greenhouse reports source employment metadata dropped by canonical normalization', () => {
  const report = analyzeProvider(
    'greenhouse',
    [
      {
        source: { externalId: '7230670' },
        title: 'Software Engineer',
        description: '<p>Build systems</p>',
        applicationUrl: 'https://boards.greenhouse.io/acme/jobs/7230670',
        employmentType: 'UNKNOWN',
        locations: [{ name: 'India Locations', workplaceType: 'UNSPECIFIED' }],
      },
    ],
    [
      {
        body: {
          jobs: [
            {
              id: 7230670,
              title: 'Software Engineer',
              content: '<p>Build systems</p>',
              employment_type: 'Full-time',
              absolute_url: 'https://boards.greenhouse.io/acme/jobs/7230670',
              location: { name: 'India Locations' },
            },
          ],
        },
      },
    ],
  );

  assert.equal(report.summary.jobs, 1);
  assert.equal(report.summary.mismatches, 1);
  assert.ok(
    report.findings.some(
      (finding) =>
        finding.field === 'employmentType' &&
        finding.status === 'MISMATCH' &&
        finding.normalizedValue === 'UNKNOWN',
    ),
  );
  assert.equal(
    report.findings.some((finding) => finding.field === 'countryCode'),
    false,
  );
});

await test('Greenhouse audit compares the job location instead of office grouping labels', () => {
  const report = analyzeProvider(
    'greenhouse',
    [
      {
        source: { externalId: '789' },
        title: 'Software Engineer',
        employmentType: 'UNKNOWN',
        locations: [{ name: 'US', workplaceType: 'UNSPECIFIED' }],
      },
    ],
    [
      {
        body: {
          jobs: [
            {
              id: 789,
              title: 'Software Engineer',
              location: { name: 'San Francisco, CA' },
              offices: [{ name: 'US', location: null }],
            },
          ],
        },
      },
    ],
  );

  assert.ok(
    report.findings.some(
      (finding) =>
        finding.field === 'locationName' &&
        finding.status === 'MISMATCH' &&
        finding.sourceValue === 'San Francisco, CA',
    ),
  );
  assert.equal(report.summary.checkedFields, 7);
});

await test('Greenhouse location audit ignores surrounding whitespace removed by the adapter', () => {
  const report = analyzeProvider(
    'greenhouse',
    [
      {
        source: { externalId: '790' },
        title: 'Software Engineer',
        employmentType: 'UNKNOWN',
        locations: [{ name: 'San Francisco, CA', workplaceType: 'UNSPECIFIED' }],
      },
    ],
    [
      {
        body: {
          jobs: [
            {
              id: 790,
              title: 'Software Engineer',
              location: { name: '  San Francisco, CA  ' },
              offices: [{ name: 'US', location: null }],
            },
          ],
        },
      },
    ],
  );

  assert.equal(report.summary.mismatches, 0);
  assert.equal(
    report.findings.some(
      (finding) => finding.field === 'locationName' && finding.status === 'MISMATCH',
    ),
    false,
  );
});

await test('SmartRecruiters nested detail fields are compared with normalized job fields', () => {
  const report = analyzeProvider(
    'smartrecruiters',
    [
      {
        source: { externalId: '74983486' },
        title: 'Platform Engineer',
        description: 'Build platform services',
        department: 'Engineering',
        employmentType: 'FULL_TIME',
        locations: [
          {
            city: 'Pune',
            region: 'Maharashtra',
            countryCode: 'IN',
            workplaceType: 'REMOTE',
          },
        ],
      },
    ],
    [
      {
        body: {
          id: '74983486',
          name: 'Platform Engineer',
          department: { label: 'Engineering' },
          typeOfEmployment: { label: 'Permanent' },
          location: { city: 'Pune', region: 'Maharashtra', country: 'IN', remote: true },
          jobAd: { sections: { jobDescription: { text: 'Build platform services' } } },
        },
      },
    ],
  );

  assert.equal(report.summary.mismatches, 0);
  assert.equal(report.summary.sourceRecordsNotFound, 0);
  assert.ok(
    report.findings.some(
      (finding) => finding.field === 'employmentType' && finding.status === 'MISSING_SOURCE_DATA',
    ) === false,
  );
});

await test('audit distinguishes missing upstream values from normalization mismatches', () => {
  const report = analyzeProvider(
    'greenhouse',
    [
      {
        source: { externalId: '1' },
        title: 'Engineer',
        employmentType: 'UNKNOWN',
        locations: [],
      },
    ],
    [{ body: { jobs: [{ id: 1, title: 'Engineer' }] } }],
  );

  assert.equal(report.summary.mismatches, 0);
  assert.equal(report.summary.checkedFields, 7);
  assert.ok(report.findings.every((finding) => finding.status !== 'MISMATCH'));
  assert.ok(
    report.findings.some(
      (finding) => finding.field === 'employmentType' && finding.status === 'MISSING_SOURCE_DATA',
    ),
  );
});

await test('Workable hidden locations are reported as redacted rather than normalization mismatches', () => {
  const report = analyzeProvider(
    'workable',
    [
      {
        source: { externalId: 'hidden-1' },
        title: 'Engineer',
        locations: [{ countryCode: 'US', workplaceType: 'REMOTE' }],
      },
    ],
    [
      {
        body: {
          jobs: [
            {
              shortcode: 'hidden-1',
              title: 'Engineer',
              locations: [
                {
                  country: 'United States',
                  countryCode: 'US',
                  city: 'New York',
                  region: 'New York',
                  hidden: true,
                },
              ],
            },
          ],
        },
      },
    ],
  );

  assert.equal(report.summary.mismatches, 0);
  assert.equal(report.summary.redactedSourceFields, 2);
  assert.ok(
    report.findings.every(
      (finding) =>
        !['city', 'region'].includes(finding.field) || finding.status === 'SOURCE_REDACTED',
    ),
  );
});

await test('Recruitee workplace flags preserve hybrid precedence over false remote flag', () => {
  const report = analyzeProvider(
    'recruitee',
    [
      {
        source: { externalId: '42' },
        title: 'Engineer',
        employmentType: 'UNKNOWN',
        locations: [{ name: 'Pune', workplaceType: 'HYBRID' }],
      },
    ],
    [
      {
        body: {
          offers: [
            {
              id: 42,
              title: 'Engineer',
              remote: false,
              hybrid: true,
              on_site: false,
            },
          ],
        },
      },
    ],
  );

  assert.ok(
    report.findings.some(
      (finding) => finding.field === 'workplaceType' && finding.status === 'MISMATCH',
    ) === false,
  );
});

await test('Lever audit compares Unix-millisecond timestamps with canonical ISO dates', () => {
  const timestamp = 1_788_944_388_738;
  const report = analyzeProvider(
    'lever',
    [
      {
        source: { externalId: 'lever-date-1' },
        title: 'Engineer',
        employmentType: 'FULL_TIME',
        publishedAt: '2026-09-09T08:59:48.738Z',
      },
    ],
    [
      {
        body: [
          {
            id: 'lever-date-1',
            text: 'Engineer',
            createdAt: timestamp,
            categories: { commitment: 'Full-Time' },
          },
        ],
      },
    ],
  );

  assert.equal(report.summary.mismatches, 0);
  assert.equal(report.summary.sourceRecordsNotFound, 0);
});

await test('all remaining supported adapters compare their mapped source fields', () => {
  const cases = [
    {
      provider: 'ashby',
      externalId: 'ashby-1',
      source: {
        id: 'ashby-1',
        title: 'Engineer',
        descriptionPlain: 'Build systems',
        department: 'Engineering',
        team: 'Platform',
        employmentType: 'Full-time',
        publishedAt: '2026-01-01T00:00:00.000Z',
        applyUrl: 'https://jobs.example/ashby-1/apply',
        location: 'Pune',
        workplaceType: 'Hybrid',
        address: {
          postalAddress: { addressLocality: 'Pune', addressRegion: 'MH', addressCountry: 'IN' },
        },
      },
      job: {
        title: 'Engineer',
        description: 'Build systems',
        department: 'Engineering',
        team: 'Platform',
        employmentType: 'FULL_TIME',
        publishedAt: '2026-01-01T00:00:00.000Z',
        applicationUrl: 'https://jobs.example/ashby-1/apply',
        locations: [
          { name: 'Pune', city: 'Pune', region: 'MH', countryCode: 'IN', workplaceType: 'HYBRID' },
        ],
      },
    },
    {
      provider: 'lever',
      externalId: 'lever-1',
      source: {
        id: 'lever-1',
        text: 'Engineer',
        descriptionPlain: 'Build systems',
        hostedUrl: 'https://jobs.example/lever-1',
        applyUrl: 'https://jobs.example/lever-1/apply',
        createdAt: '2026-01-01T00:00:00.000Z',
        country: 'IN',
        workplaceType: 'Hybrid',
        categories: {
          department: 'Engineering',
          team: 'Platform',
          location: 'Pune',
          commitment: 'Full-time',
          allLocations: ['Pune'],
        },
      },
      job: {
        title: 'Engineer',
        description: 'Build systems',
        department: 'Engineering',
        team: 'Platform',
        employmentType: 'FULL_TIME',
        publishedAt: '2026-01-01T00:00:00.000Z',
        applicationUrl: 'https://jobs.example/lever-1/apply',
        locations: [{ name: 'Pune', countryCode: 'IN', workplaceType: 'HYBRID' }],
      },
    },
    {
      provider: 'pinpoint',
      externalId: 'pinpoint-1',
      source: {
        id: 'pinpoint-1',
        title: 'Engineer',
        description: 'Build systems',
        employment_type: 'Full-time',
        url: 'https://jobs.example/pinpoint-1',
        workplace_type: 'Hybrid',
        location: { name: 'Pune', city: 'Pune', province: 'MH', country: 'IN' },
      },
      job: {
        title: 'Engineer',
        description: 'Build systems',
        employmentType: 'FULL_TIME',
        applicationUrl: 'https://jobs.example/pinpoint-1',
        locations: [
          { name: 'Pune', city: 'Pune', region: 'MH', countryCode: 'IN', workplaceType: 'HYBRID' },
        ],
      },
    },
    {
      provider: 'workable',
      externalId: 'workable-1',
      source: {
        shortcode: 'workable-1',
        title: 'Engineer',
        full_description: 'Build systems',
        department: 'Engineering',
        employment_type: 'Full-time',
        published_on: '2026-01-01T00:00:00.000Z',
        application_url: 'https://jobs.example/workable-1/apply',
        locations: [
          { name: 'Pune', city: 'Pune', state: 'MH', country_code: 'IN', workplace_type: 'Hybrid' },
        ],
      },
      job: {
        title: 'Engineer',
        description: 'Build systems',
        department: 'Engineering',
        employmentType: 'FULL_TIME',
        publishedAt: '2026-01-01T00:00:00.000Z',
        applicationUrl: 'https://jobs.example/workable-1/apply',
        locations: [
          { name: 'Pune', city: 'Pune', region: 'MH', countryCode: 'IN', workplaceType: 'HYBRID' },
        ],
      },
    },
  ];

  for (const item of cases) {
    const report = analyzeProvider(
      item.provider,
      [{ source: { externalId: item.externalId }, ...item.job }],
      [
        {
          body:
            item.provider === 'pinpoint'
              ? { data: [item.source] }
              : item.provider === 'workable'
                ? { jobs: [item.source] }
                : item.provider === 'lever'
                  ? [item.source]
                  : { jobs: [item.source] },
        },
      ],
    );

    assert.equal(
      report.summary.mismatches,
      0,
      `${item.provider}: ${JSON.stringify(report.findings)}`,
    );
    assert.equal(report.summary.sourceRecordsNotFound, 0, item.provider);
  }
});

await test('missing optional source fields do not fail normalization status', () => {
  assert.equal(
    classifyProviderStatus({
      mismatches: 0,
      missingSourceData: 404,
      sourceRecordsNotFound: 0,
    }),
    'PASS',
  );
});

await test('normalization mismatches and unmatched source records fail audit status', () => {
  assert.equal(
    classifyProviderStatus({
      mismatches: 1,
      missingSourceData: 0,
      sourceRecordsNotFound: 0,
    }),
    'MISMATCH',
  );
  assert.equal(
    classifyProviderStatus({
      mismatches: 0,
      missingSourceData: 0,
      sourceRecordsNotFound: 1,
    }),
    'SOURCE_RECORD_NOT_FOUND',
  );
});
