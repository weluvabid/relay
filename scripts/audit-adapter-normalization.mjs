import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { normalizeCountryCode } from '../packages/domain/src/job.ts';

const PROVIDERS = [
  'ashby',
  'greenhouse',
  'lever',
  'pinpoint',
  'recruitee',
  'smartrecruiters',
  'workable',
];

const DEFINITIONS = {
  ashby: {
    module: '../adapters/ashby/src/index.ts',
    Adapter: 'AshbyAdapter',
    sourceId: ['id'],
    fields: {
      title: { source: ['title'], target: 'title', compare: 'exact' },
      description: {
        source: ['descriptionPlain', 'descriptionHtml'],
        target: 'description',
        compare: 'exact',
      },
      department: { source: ['department'], target: 'department', compare: 'exact' },
      team: { source: ['team'], target: 'team', compare: 'exact' },
      employmentType: {
        source: ['employmentType'],
        target: 'employmentType',
        compare: 'employment',
      },
      publishedAt: { source: ['publishedAt'], target: 'publishedAt', compare: 'date' },
      applicationUrl: { source: ['applyUrl', 'jobUrl'], target: 'applicationUrl', compare: 'url' },
      locationName: { source: ['location'], target: 'locations[].name', compare: 'location' },
      secondaryLocations: {
        source: ['secondaryLocations'],
        target: 'locations[].name',
        compare: 'secondaryLocations',
      },
      city: {
        source: ['address.postalAddress.addressLocality'],
        target: 'locations[].city',
        compare: 'location',
      },
      region: {
        source: ['address.postalAddress.addressRegion'],
        target: 'locations[].region',
        compare: 'location',
      },
      countryCode: {
        source: ['address.postalAddress.addressCountry'],
        target: 'locations[].countryCode',
        compare: 'country',
      },
      compensation: {
        source: ['compensation'],
        target: 'compensation',
        compare: 'compensation',
      },
      workplaceType: {
        source: ['workplaceType'],
        target: 'locations[].workplaceType',
        compare: 'workplace',
      },
    },
  },
  greenhouse: {
    module: '../adapters/greenhouse/src/index.ts',
    Adapter: 'GreenhouseAdapter',
    sourceId: ['id'],
    fields: {
      title: { source: ['title'], target: 'title', compare: 'exact' },
      description: { source: ['content'], target: 'description', compare: 'present' },
      department: { source: ['departments.0.name'], target: 'department', compare: 'exact' },
      publishedAt: { source: ['first_published'], target: 'publishedAt', compare: 'date' },
      applicationUrl: { source: ['absolute_url'], target: 'applicationUrl', compare: 'url' },
      locationName: { source: ['location.name'], target: 'locations[].name', compare: 'location' },
      // The public board payload has no employment metadata or structured geographic fields.
      employmentType: {
        source: ['employment_type', 'employmentType'],
        target: 'employmentType',
        compare: 'employment',
      },
    },
  },
  lever: {
    module: '../adapters/lever/src/index.ts',
    Adapter: 'LeverAdapter',
    sourceId: ['id'],
    fields: {
      title: { source: ['text'], target: 'title', compare: 'exact' },
      description: {
        source: ['descriptionPlain', 'description'],
        target: 'description',
        compare: 'present',
      },
      department: { source: ['categories.department'], target: 'department', compare: 'exact' },
      team: { source: ['categories.team'], target: 'team', compare: 'exact' },
      employmentType: {
        source: ['categories.commitment'],
        target: 'employmentType',
        compare: 'employment',
      },
      publishedAt: { source: ['createdAt'], target: 'publishedAt', compare: 'date' },
      applicationUrl: {
        source: ['applyUrl', 'hostedUrl'],
        target: 'applicationUrl',
        compare: 'url',
      },
      locationName: {
        source: ['categories.allLocations.0', 'categories.location'],
        target: 'locations[].name',
        compare: 'location',
      },
      countryCode: { source: ['country'], target: 'locations[].countryCode', compare: 'country' },
      workplaceType: {
        source: ['workplaceType'],
        target: 'locations[].workplaceType',
        compare: 'workplace',
      },
    },
  },
  pinpoint: {
    module: '../adapters/pinpoint/src/index.ts',
    Adapter: 'PinpointAdapter',
    sourceId: ['id'],
    fields: {
      title: { source: ['title'], target: 'title', compare: 'exact' },
      description: {
        source: ['description', 'key_responsibilities', 'skills_knowledge_expertise', 'benefits'],
        target: 'description',
        compare: 'present',
      },
      department: {
        source: ['department.name', 'job.department.name'],
        target: 'department',
        compare: 'exact',
      },
      team: { source: ['division.name', 'job.division.name'], target: 'team', compare: 'exact' },
      employmentType: {
        source: ['employment_type', 'employment_type_text'],
        target: 'employmentType',
        compare: 'employment',
      },
      applicationUrl: { source: ['url'], target: 'applicationUrl', compare: 'url' },
      locationName: { source: ['location.name'], target: 'locations[].name', compare: 'location' },
      city: { source: ['location.city'], target: 'locations[].city', compare: 'location' },
      region: { source: ['location.province'], target: 'locations[].region', compare: 'location' },
      countryCode: {
        source: ['location.country_code', 'location.countryCode', 'location.country'],
        target: 'locations[].countryCode',
        compare: 'country',
      },
      workplaceType: {
        source: ['workplace_type', 'workplace_type_text'],
        target: 'locations[].workplaceType',
        compare: 'workplace',
      },
    },
  },
  recruitee: {
    module: '../adapters/recruitee/src/index.ts',
    Adapter: 'RecruiteeAdapter',
    sourceId: ['id'],
    fields: {
      title: { source: ['title'], target: 'title', compare: 'exact' },
      description: {
        source: ['description', 'requirements', 'highlight'],
        target: 'description',
        compare: 'present',
      },
      department: { source: ['department'], target: 'department', compare: 'exact' },
      employmentType: {
        source: ['employment_type_code'],
        target: 'employmentType',
        compare: 'employment',
      },
      publishedAt: {
        source: ['published_at', 'created_at'],
        target: 'publishedAt',
        compare: 'date',
      },
      applicationUrl: {
        source: ['careers_apply_url', 'careers_url'],
        target: 'applicationUrl',
        compare: 'url',
      },
      locationName: {
        source: ['locations.0.name', 'location'],
        target: 'locations[].name',
        compare: 'location',
      },
      city: {
        source: ['locations.0.city', 'city'],
        target: 'locations[].city',
        compare: 'location',
      },
      region: {
        source: ['locations.0.state_name', 'locations.0.state', 'state_name', 'state'],
        target: 'locations[].region',
        compare: 'location',
      },
      countryCode: {
        source: ['locations.0.country_code', 'country_code'],
        target: 'locations[].countryCode',
        compare: 'country',
      },
      workplaceType: {
        source: ['remote', 'hybrid', 'on_site'],
        target: 'locations[].workplaceType',
        compare: 'workplaceFlags',
      },
    },
  },
  smartrecruiters: {
    module: '../adapters/smartrecruiters/src/index.ts',
    Adapter: 'SmartRecruitersAdapter',
    sourceId: ['id'],
    fields: {
      title: { source: ['name'], target: 'title', compare: 'exact' },
      description: {
        source: [
          'jobAd.sections.jobDescription.text',
          'jobAd.sections.companyDescription.text',
          'jobAd.sections.qualifications.text',
        ],
        target: 'description',
        compare: 'present',
      },
      department: { source: ['department.label'], target: 'department', compare: 'exact' },
      employmentType: {
        source: ['typeOfEmployment.label'],
        target: 'employmentType',
        compare: 'employment',
      },
      publishedAt: { source: ['releasedDate'], target: 'publishedAt', compare: 'date' },
      applicationUrl: {
        source: ['applyUrl', 'postingUrl'],
        target: 'applicationUrl',
        compare: 'url',
      },
      locationName: {
        source: ['location.fullLocation'],
        target: 'locations[].name',
        compare: 'location',
      },
      city: { source: ['location.city'], target: 'locations[].city', compare: 'location' },
      region: { source: ['location.region'], target: 'locations[].region', compare: 'location' },
      countryCode: {
        source: ['location.country'],
        target: 'locations[].countryCode',
        compare: 'country',
      },
      workplaceType: {
        source: ['location.remote'],
        target: 'locations[].workplaceType',
        compare: 'workplace',
      },
    },
  },
  workable: {
    module: '../adapters/workable/src/index.ts',
    Adapter: 'WorkableAdapter',
    sourceId: ['shortcode'],
    fields: {
      title: { source: ['title'], target: 'title', compare: 'exact' },
      description: {
        source: ['full_description', 'description'],
        target: 'description',
        compare: 'present',
      },
      department: { source: ['department'], target: 'department', compare: 'exact' },
      employmentType: {
        source: ['employment_type'],
        target: 'employmentType',
        compare: 'employment',
      },
      publishedAt: {
        source: ['published_on', 'created_at'],
        target: 'publishedAt',
        compare: 'date',
      },
      applicationUrl: {
        source: ['application_url', 'url', 'shortlink'],
        target: 'applicationUrl',
        compare: 'url',
      },
      city: {
        source: ['locations.0.city', 'location.city', 'city'],
        target: 'locations[].city',
        compare: 'location',
        skipWhen: ['locations.0.hidden'],
      },
      region: {
        source: [
          'locations.0.state',
          'locations.0.region',
          'location.state',
          'location.region',
          'state',
          'region',
        ],
        target: 'locations[].region',
        compare: 'location',
        skipWhen: ['locations.0.hidden'],
      },
      countryCode: {
        source: [
          'locations.0.country_code',
          'locations.0.countryCode',
          'locations.0.country',
          'location.country_code',
          'location.countryCode',
          'location.country',
          'country_code',
          'country',
        ],
        target: 'locations[].countryCode',
        compare: 'country',
      },
      workplaceType: {
        source: [
          'locations.0.workplace_type',
          'locations.0.telecommuting',
          'location.workplace_type',
          'location.telecommuting',
          'telecommuting',
        ],
        target: 'locations[].workplaceType',
        compare: 'workplace',
      },
    },
  },
};

const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;

async function readCapturedJson(response) {
  const reader = response.body?.getReader();

  if (reader === undefined || reader === null) return JSON.parse(await response.text());

  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;

      total += value.byteLength;

      if (total > MAX_CAPTURE_BYTES) {
        await reader.cancel('Normalization audit capture exceeds 32 MiB');
        throw new Error(`Normalization audit capture exceeds ${MAX_CAPTURE_BYTES}-byte limit`);
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return JSON.parse(new TextDecoder().decode(bytes));
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const selected = args.provider ? [args.provider] : PROVIDERS;
  const unknown = selected.filter((provider) => !PROVIDERS.includes(provider));

  if (unknown.length > 0) throw new Error(`Unsupported audit provider(s): ${unknown.join(', ')}`);

  const outputDirectory = resolve(args.output ?? 'artifacts/normalization-audit');

  await mkdir(outputDirectory, { recursive: true });
  const results = [];

  for (const provider of selected) {
    const definition = DEFINITIONS[provider];
    const configuredBoardId = process.env[`RELAY_LIVE_${provider.toUpperCase()}_BOARD_ID`]?.trim();
    let captured = [];
    let effectiveBoardId = configuredBoardId;
    let replay;

    try {
      const replayPath = args.replay ? resolve(args.replay, `${provider}.raw.json`) : undefined;

      replay =
        replayPath === undefined ? undefined : JSON.parse(await readFile(replayPath, 'utf8'));
      const boardId = replay?.boardId ?? configuredBoardId;

      if (!boardId) {
        results.push({
          provider,
          status: 'NOT_CONFIGURED',
          reason: `Set RELAY_LIVE_${provider.toUpperCase()}_BOARD_ID or provide a replay capture`,
        });
        continue;
      }

      effectiveBoardId = boardId;
      captured = replay?.responses ? [...replay.responses] : [];
      let replayIndex = 0;
      const { HttpClient } = await import('../packages/transport/src/index.ts');
      const fetchImpl = async (input, init) => {
        if (replay !== undefined) {
          const entry = replay.responses[replayIndex++];

          if (entry === undefined)
            throw new Error(`Replay exhausted while requesting ${String(input)}`);

          return new Response(JSON.stringify(entry.body), {
            status: entry.status,
            headers: entry.headers,
          });
        }

        const response = await fetch(input, init);
        let body;

        try {
          body = await readCapturedJson(response.clone());
        } catch (error) {
          if (error instanceof SyntaxError)
            body = { _unparsed: 'Response body was not valid JSON' };
          else throw error;
        }

        captured.push({
          url: String(input),
          status: response.status,
          headers: Object.fromEntries(
            ['content-type', 'link', 'retry-after'].flatMap((name) => {
              const value = response.headers.get(name);

              return value === null ? [] : [[name, value]];
            }),
          ),
          body,
        });

        return response;
      };
      const module = await import(definition.module);
      const Adapter = module[definition.Adapter];
      const options = { httpClient: new HttpClient({ fetch: fetchImpl }) };

      if (provider === 'recruitee' && process.env.RECRUITEE_CAREERS_SITE_TOKEN) {
        options.careersSiteToken = process.env.RECRUITEE_CAREERS_SITE_TOKEN;
      }

      const adapter = new Adapter(options);
      const careerSiteUrl =
        process.env[`RELAY_LIVE_${provider.toUpperCase()}_CAREER_SITE_URL`]?.trim();
      const board = {
        provider,
        boardId: effectiveBoardId,
        ...(careerSiteUrl ? { careerSiteUrl } : {}),
      };
      const page = await adapter.fetchJobs(board, undefined, {
        signal: AbortSignal.timeout(120_000),
      });
      const capture = {
        provider,
        boardId: effectiveBoardId,
        capturedAt: replay?.capturedAt ?? new Date().toISOString(),
        responses: captured,
      };
      const capturePath = resolve(outputDirectory, `${provider}.raw.json`);

      await writeFile(capturePath, `${JSON.stringify(capture, null, 2)}\n`);
      const report = analyzeProvider(provider, page.jobs, captured);
      const reportPath = resolve(outputDirectory, `${provider}.report.json`);

      await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
      results.push({
        provider,
        boardId: effectiveBoardId,
        status: classifyProviderStatus(report.summary),
        jobs: page.jobs.length,
        capturedResponses: captured.length,
        capturePath,
        reportPath,
        summary: report.summary,
      });
    } catch (error) {
      let capturePath;

      if (captured.length > 0 && effectiveBoardId) {
        capturePath = resolve(outputDirectory, `${provider}.raw.json`);
        await writeFile(
          capturePath,
          `${JSON.stringify({ provider, boardId: effectiveBoardId, capturedAt: new Date().toISOString(), responses: captured }, null, 2)}\n`,
        );
      }

      results.push({
        provider,
        boardId: effectiveBoardId,
        status: 'ERROR',
        error: safeError(error),
        ...(capturePath ? { capturePath } : {}),
      });
    }
  }

  const summary = {
    pass: results.filter((item) => item.status === 'PASS').length,
    mismatch: results.filter((item) => item.status === 'MISMATCH').length,
    sourceRecordNotFound: results.filter((item) => item.status === 'SOURCE_RECORD_NOT_FOUND')
      .length,
    providersWithSourceDataGaps: results.filter(
      (item) => (item.summary?.missingSourceData ?? 0) > 0,
    ).length,
    sourceDataGaps: results.reduce(
      (total, item) => total + (item.summary?.missingSourceData ?? 0),
      0,
    ),
    error: results.filter((item) => item.status === 'ERROR').length,
    notConfigured: results.filter((item) => item.status === 'NOT_CONFIGURED').length,
  };
  const finalReport = { generatedAt: new Date().toISOString(), results, summary };

  await writeFile(
    resolve(outputDirectory, 'summary.json'),
    `${JSON.stringify(finalReport, null, 2)}\n`,
  );
  process.stdout.write(`${JSON.stringify(finalReport, null, 2)}\n`);

  if (summary.mismatch > 0 || summary.sourceRecordNotFound > 0 || summary.error > 0)
    process.exitCode = 1;
  else if (summary.pass === 0) process.exitCode = 2;
}

export function classifyProviderStatus(summary) {
  if (summary.mismatches > 0) return 'MISMATCH';

  if (summary.sourceRecordsNotFound > 0) return 'SOURCE_RECORD_NOT_FOUND';

  // Missing optional source values are coverage diagnostics, not normalization failures.
  return 'PASS';
}

export function analyzeProvider(provider, jobs, responses) {
  const definition = DEFINITIONS[provider];

  if (!definition) throw new Error(`No normalization audit definition for ${provider}`);

  const sourceObjects = responses.flatMap((response) => collectObjects(response.body));
  const findings = [];
  let checkedFields = 0;

  for (const job of jobs) {
    const id = String(job.source.externalId);
    const source = sourceObjects
      .filter((candidate) =>
        definition.sourceId.some((path) => String(getPath(candidate, path) ?? '') === id),
      )
      .sort(
        (left, right) =>
          countPresentFields(right, definition.fields) -
          countPresentFields(left, definition.fields),
      )[0];

    if (!source) {
      findings.push({ externalId: id, field: '*', status: 'SOURCE_RECORD_NOT_FOUND' });
      continue;
    }

    for (const [field, spec] of Object.entries(definition.fields)) {
      if (spec.skipWhen?.some((path) => getPath(source, path) === true)) {
        findings.push({
          externalId: id,
          field,
          status: 'SOURCE_REDACTED',
          sourcePaths: spec.source,
        });
        continue;
      }

      checkedFields += 1;
      const sourceValue =
        spec.compare === 'workplaceFlags'
          ? Object.fromEntries(spec.source.map((path) => [path, getPath(source, path)]))
          : firstDefined(source, spec.source);

      if (
        spec.compare === 'workplaceFlags'
          ? !Object.values(sourceValue).some(isPresent)
          : !isPresent(sourceValue)
      ) {
        findings.push({
          externalId: id,
          field,
          status: 'MISSING_SOURCE_DATA',
          sourcePaths: spec.source,
        });
        continue;
      }

      const normalizedValue = readTarget(job, spec.target);

      if (!matches(spec.compare, sourceValue, normalizedValue)) {
        findings.push({
          externalId: id,
          field,
          status: 'MISMATCH',
          sourceValue: summarize(sourceValue),
          normalizedValue: summarize(normalizedValue),
          target: spec.target,
        });
      }
    }
  }

  const summary = {
    jobs: jobs.length,
    checkedFields,
    mismatches: findings.filter((item) => item.status === 'MISMATCH').length,
    missingSourceData: findings.filter((item) => item.status === 'MISSING_SOURCE_DATA').length,
    redactedSourceFields: findings.filter((item) => item.status === 'SOURCE_REDACTED').length,
    sourceRecordsNotFound: findings.filter((item) => item.status === 'SOURCE_RECORD_NOT_FOUND')
      .length,
  };

  return { provider, summary, findings };
}

function parseArgs(args) {
  const result = {};

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];

    if (argument === '--provider') result.provider = args[++index];
    else if (argument === '--output') result.output = args[++index];
    else if (argument === '--replay-dir') result.replay = args[++index];
    else if (argument === '--help') {
      process.stdout.write(
        'Usage: pnpm relay:audit-normalization [--provider <provider>] [--output <directory>] [--replay-dir <directory>]\nConfigure RELAY_LIVE_<PROVIDER>_BOARD_ID for live capture. Replay saved <provider>.raw.json captures without network access.\n',
      );
      process.exit(0);
    } else throw new Error(`Unknown argument: ${argument}`);
  }

  return result;
}

function collectObjects(value, result = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectObjects(item, result);
  } else if (value !== null && typeof value === 'object') {
    result.push(value);

    for (const child of Object.values(value)) collectObjects(child, result);
  }

  return result;
}

function getPath(value, path) {
  return path.split('.').reduce((current, part) => {
    if (current === null || current === undefined) return undefined;

    if (Array.isArray(current)) return current[Number(part)];

    return current[part];
  }, value);
}

function firstDefined(value, paths) {
  for (const path of paths) {
    const result = getPath(value, path);

    if (isPresent(result)) return result;
  }

  return undefined;
}

function countPresentFields(source, fields) {
  return Object.values(fields).filter((spec) => isPresent(firstDefined(source, spec.source)))
    .length;
}

function readTarget(job, target) {
  if (!target.startsWith('locations[].')) return job[target];

  const field = target.slice('locations[].'.length);

  return job.locations.map((location) => location[field]).filter(isPresent);
}

function matches(kind, source, normalized) {
  if (kind === 'present')
    return normalized !== undefined && normalized !== null && normalized !== '';

  if (kind === 'exact') return String(source).trim() === String(normalized ?? '').trim();

  if (kind === 'employment') return normalizeEmployment(source) === normalized;

  if (kind === 'country')
    return (Array.isArray(normalized) ? normalized : [normalized]).includes(
      normalizeCountry(source),
    );

  if (kind === 'compensation') {
    const summaryComponents = source?.summaryComponents;
    const tierComponents = source?.compensationTiers?.flatMap((tier) => tier.components ?? []);
    const components =
      Array.isArray(summaryComponents) && summaryComponents.length > 0
        ? summaryComponents
        : (tierComponents ?? []);
    const salary = components.find((entry) => entry?.compensationType?.toLowerCase() === 'salary');

    if (salary === undefined) return normalized === undefined;

    if (normalized === undefined) return false;

    const interval = String(salary.interval ?? '')
      .toLowerCase()
      .replaceAll(' ', '');
    const expectedInterval = interval.includes('hour')
      ? 'HOUR'
      : interval.includes('year')
        ? 'YEAR'
        : 'UNKNOWN';

    return (
      normalized.currency === salary.currencyCode &&
      normalized.minAmount === salary.minValue &&
      normalized.maxAmount === salary.maxValue &&
      normalized.interval === expectedInterval
    );
  }

  if (kind === 'date') {
    const sourceTimestamp =
      typeof source === 'number' && Number.isFinite(source)
        ? source
        : typeof source === 'string'
          ? Date.parse(source)
          : Number.NaN;
    const normalizedTimestamp =
      typeof normalized === 'number' && Number.isFinite(normalized)
        ? normalized
        : typeof normalized === 'string'
          ? Date.parse(normalized)
          : Number.NaN;

    return (
      Number.isFinite(sourceTimestamp) &&
      Number.isFinite(normalizedTimestamp) &&
      sourceTimestamp === normalizedTimestamp
    );
  }

  if (kind === 'url') return normalized !== undefined && String(source) === String(normalized);

  if (kind === 'workplaceFlags') {
    const expected =
      source.remote === true
        ? 'REMOTE'
        : source.hybrid === true
          ? 'HYBRID'
          : source.on_site === true
            ? 'ONSITE'
            : 'UNSPECIFIED';

    return Array.isArray(normalized) ? normalized.includes(expected) : normalized === expected;
  }

  if (kind === 'workplace') {
    const expected =
      typeof source === 'boolean'
        ? source
          ? 'REMOTE'
          : 'UNSPECIFIED'
        : normalizeWorkplace(source);

    return Array.isArray(normalized) ? normalized.includes(expected) : normalized === expected;
  }

  if (kind === 'location') {
    const values = Array.isArray(normalized) ? normalized : [normalized];
    const sourceName = String(source).trim().toLowerCase();

    return values.some((value) => String(value).trim().toLowerCase() === sourceName);
  }

  if (kind === 'secondaryLocations') {
    if (!Array.isArray(source)) return true;

    const values = Array.isArray(normalized) ? normalized : [normalized];
    const normalizedNames = new Set(
      values.filter(isPresent).map((value) => String(value).trim().toLowerCase()),
    );

    return source.every(
      (entry) =>
        !isPresent(entry?.location) ||
        normalizedNames.has(String(entry.location).trim().toLowerCase()),
    );
  }

  return true;
}

function normalizeEmployment(value) {
  const normalized = String(value)
    .toLowerCase()
    .replace(/[\s_/-]+/gu, '');

  if (
    ['fulltime', 'fully', 'permanent', 'permanentfulltime', 'fulltimepermanent'].includes(
      normalized,
    )
  )
    return 'FULL_TIME';

  if (['part', 'parttime', 'permanentparttime'].includes(normalized)) return 'PART_TIME';

  if (
    [
      'contract',
      'contracttemp',
      'fixedtermcontract',
      'fixedtermfulltime',
      'fixedtermparttime',
      'freelance',
      'contracttohire',
    ].includes(normalized)
  )
    return 'CONTRACT';

  if (
    ['temporary', 'temp', 'seasonal', 'seasonalfulltime', 'seasonalparttime'].includes(normalized)
  )
    return 'TEMPORARY';

  if (['intern', 'internship'].includes(normalized)) return 'INTERNSHIP';

  if (
    ['apprentice', 'apprenticeship', 'flexible', 'programme', 'volunteer', 'zerohours'].includes(
      normalized,
    )
  )
    return 'OTHER';

  return 'UNKNOWN';
}

function normalizeCountry(value) {
  return normalizeCountryCode(String(value)) ?? String(value).trim().toUpperCase();
}

function normalizeWorkplace(value) {
  const normalized = String(value)
    .toLowerCase()
    .replace(/[\s_-]+/gu, '');

  if (['remote', 'fully', 'fullyremote', 'workfromhome', 'wfh'].includes(normalized))
    return 'REMOTE';

  if (normalized === 'hybrid') return 'HYBRID';

  if (normalized === 'onsite' || normalized === 'officebased') return 'ONSITE';

  return 'UNSPECIFIED';
}

function isPresent(value) {
  return value !== undefined && value !== null && value !== '';
}

function summarize(value) {
  if (typeof value === 'string') return value.length > 240 ? `${value.slice(0, 237)}...` : value;

  return value;
}

function safeError(error) {
  return String(error instanceof Error ? error.message : error)
    .replace(/(authorization\s*:\s*)[^\r\n,]+/giu, '$1[REDACTED]')
    .replace(/((?:api[-_ ]?)?token[=:\s]+)[^\s,]+/giu, '$1[REDACTED]');
}
