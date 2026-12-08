import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CompensationSchema,
  CountryCodeSchema,
  ExternalReferenceSchema,
  JobDraftSchema,
  JobSchema,
} from '../src/job.ts';

const validSource = {
  provider: 'greenhouse',
  boardId: 'acme',
  externalId: 'job-123',
  canonicalUrl: 'https://boards.greenhouse.io/acme/jobs/123',
} as const;

const validJobDraft = {
  source: validSource,
  title: 'Senior Software Engineer',
  employmentType: 'FULL_TIME',
  locations: [
    {
      city: 'Pune',
      countryCode: 'IN',
      workplaceType: 'HYBRID',
    },
  ],
  applicationUrl: 'https://boards.greenhouse.io/acme/jobs/123/apply',
} as const;

await test('external references require a provider, stable identifiers, and an HTTP URL', () => {
  assert.equal(ExternalReferenceSchema.safeParse(validSource).success, true);
  assert.equal(
    ExternalReferenceSchema.safeParse({ ...validSource, externalId: '   ' }).success,
    false,
  );
  assert.equal(
    ExternalReferenceSchema.safeParse({ ...validSource, canonicalUrl: 'javascript:alert(1)' })
      .success,
    false,
  );
  assert.equal(
    ExternalReferenceSchema.safeParse({ ...validSource, canonicalUrl: 'not a URL' }).success,
    false,
  );
  assert.equal(
    ExternalReferenceSchema.safeParse({
      ...validSource,
      canonicalUrl: 'https://user:secret@boards.greenhouse.io/acme/jobs/123',
    }).success,
    false,
  );
});

await test('job drafts preserve optional fields as absent and accept multiple locations', () => {
  const parsed = JobDraftSchema.parse({
    ...validJobDraft,
    locations: [...validJobDraft.locations, { name: 'Remote - India', workplaceType: 'REMOTE' }],
  });

  assert.equal(parsed.locations.length, 2);
  assert.equal('description' in parsed, false);
  assert.equal('compensation' in parsed, false);
});

await test('job location country codes are normalized to uppercase without rejecting legacy casing', () => {
  const parsed = JobDraftSchema.parse({
    ...validJobDraft,
    locations: [{ city: 'Pune', countryCode: 'in', workplaceType: 'HYBRID' }],
  });

  assert.equal(parsed.locations[0]?.countryCode, 'IN');
  assert.equal(
    JobDraftSchema.safeParse({
      ...validJobDraft,
      locations: [{ city: 'Pune', countryCode: '12', workplaceType: 'HYBRID' }],
    }).success,
    false,
  );
  assert.equal(
    JobDraftSchema.safeParse({
      ...validJobDraft,
      locations: [{ city: 'Pune', countryCode: 'ZZ', workplaceType: 'HYBRID' }],
    }).success,
    false,
  );
});

await test('country code schema accepts only canonical ISO alpha-2 identifiers', () => {
  assert.equal(CountryCodeSchema.parse(' in '), 'IN');
  assert.equal(CountryCodeSchema.parse('GR'), 'GR');

  for (const value of ['IND', '356', 'India', 'USA', 'UK', 'EL', 'ZZ']) {
    assert.equal(CountryCodeSchema.safeParse(value).success, false, value);
  }
});

await test('job drafts require timezone-qualified dates and reject invalid URLs and enums', () => {
  assert.equal(
    JobDraftSchema.safeParse({ ...validJobDraft, publishedAt: '2026-12-06T10:00:00' }).success,
    false,
  );
  assert.equal(
    JobDraftSchema.safeParse({
      ...validJobDraft,
      publishedAt: '2026-12-06T10:00:00+05:30',
    }).success,
    true,
  );
  assert.equal(
    JobDraftSchema.safeParse({ ...validJobDraft, applicationUrl: 'ftp://example.com/job' }).success,
    false,
  );
  assert.equal(
    JobDraftSchema.safeParse({ ...validJobDraft, employmentType: 'PERMANENT' }).success,
    false,
  );
});

await test('compensation requires finite non-negative values and an ordered range', () => {
  assert.equal(
    CompensationSchema.safeParse({
      currency: 'INR',
      minAmount: 1_000_000,
      maxAmount: 2_000_000,
      interval: 'YEAR',
    }).success,
    true,
  );
  assert.equal(
    CompensationSchema.safeParse({
      currency: 'INR',
      minAmount: 2_000_000,
      maxAmount: 1_000_000,
      interval: 'YEAR',
    }).success,
    false,
  );
  assert.equal(
    CompensationSchema.safeParse({
      currency: 'INR',
      minAmount: Number.POSITIVE_INFINITY,
      interval: 'YEAR',
    }).success,
    false,
  );
  assert.equal(CompensationSchema.safeParse({ currency: 'ZZZ', interval: 'YEAR' }).success, false);
});

await test('persisted jobs require a non-blank internal identifier', () => {
  assert.equal(JobSchema.safeParse({ id: 'job-internal-1', ...validJobDraft }).success, true);
  assert.equal(JobSchema.safeParse({ id: '   ', ...validJobDraft }).success, false);
});

await test('canonical domain objects reject undeclared fields', () => {
  assert.equal(JobDraftSchema.safeParse({ ...validJobDraft, providerPayload: {} }).success, false);
});

await test('job payload fields have bounded sizes before persistence', () => {
  assert.equal(
    JobDraftSchema.safeParse({ ...validJobDraft, title: 'x'.repeat(513) }).success,
    false,
  );
  assert.equal(
    JobDraftSchema.safeParse({ ...validJobDraft, description: 'x'.repeat(100_001) }).success,
    false,
  );
  assert.equal(
    JobDraftSchema.safeParse({
      ...validJobDraft,
      locations: Array.from({ length: 101 }, () => ({ workplaceType: 'REMOTE' as const })),
    }).success,
    false,
  );
  assert.equal(
    ExternalReferenceSchema.safeParse({ ...validSource, boardId: 'x'.repeat(513) }).success,
    false,
  );
  assert.equal(
    ExternalReferenceSchema.safeParse({
      ...validSource,
      canonicalUrl: `https://jobs.example/${'x'.repeat(4_100)}`,
    }).success,
    false,
  );
  assert.equal(
    JobDraftSchema.safeParse({
      ...validJobDraft,
      applicationUrl: `https://jobs.example/${'x'.repeat(4_100)}`,
    }).success,
    false,
  );
});
