const enabled = ['1', 'true', 'yes'].includes((process.env.RELAY_LIVE ?? '').trim().toLowerCase());

if (!enabled) {
  process.stderr.write(
    'Live adapter checks are opt-in. Set RELAY_LIVE=1 and configure ' +
      'RELAY_LIVE_<PROVIDER>_BOARD_ID values.\n',
  );
  process.exitCode = 2;
} else {
  const maxPages = parsePositiveInteger(process.env.RELAY_LIVE_MAX_PAGES, 2, 100);
  const environment = process.env;
  const adapters = await createAdapters(environment);
  const results = [];

  for (const definition of adapters) {
    const { provider, adapter, board } = definition;

    if (board === undefined) {
      results.push({ provider, status: 'NOT_CONFIGURED' });
      continue;
    }

    try {
      const context = { signal: AbortSignal.timeout(120_000) };
      let cursor;
      let page = await adapter.fetchJobs(board, undefined, context);
      let pages = 0;
      let jobs = 0;
      const seenCursors = new Set();
      const seenExternalIds = new Set();
      let duplicateExternalIds = 0;

      while (pages < maxPages) {
        pages += 1;
        jobs += page.jobs.length;

        for (const job of page.jobs) {
          if (job.source.provider !== provider || job.source.boardId !== board.boardId) {
            throw new Error('Adapter emitted a job for a different provider or board');
          }

          if (seenExternalIds.has(job.source.externalId)) {
            duplicateExternalIds += 1;
          } else {
            seenExternalIds.add(job.source.externalId);
          }
        }

        if (page.nextCursor === undefined) {
          cursor = undefined;
          break;
        }

        if (adapter.capabilities.pagination === 'none') {
          throw new Error('Adapter declared pagination:none but returned a next cursor');
        }

        if (seenCursors.has(page.nextCursor) || page.nextCursor === cursor) {
          throw new Error('Adapter pagination cursor repeated');
        }

        if (pages >= maxPages) {
          cursor = page.nextCursor;
          break;
        }

        seenCursors.add(page.nextCursor);
        cursor = page.nextCursor;
        page = await adapter.fetchJobs(board, cursor, context);
      }

      results.push({
        provider,
        boardId: board.boardId,
        status: 'PASS',
        verification: 'fetch-succeeded',
        pages,
        jobs,
        uniqueJobs: seenExternalIds.size,
        duplicateExternalIds,
        paginationExhausted: cursor === undefined,
      });
    } catch (error) {
      results.push({
        provider,
        boardId: board.boardId,
        status: classifyFailure(error),
        error: safeErrorMessage(error),
      });
    }
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        maxPages,
        results,
        summary: {
          pass: results.filter(({ status }) => status === 'PASS').length,
          fail: results.filter(({ status }) => status === 'FAIL').length,
          blocked: results.filter(({ status }) => status === 'BLOCKED').length,
          notConfigured: results.filter(({ status }) => status === 'NOT_CONFIGURED').length,
        },
      },
      null,
      2,
    )}\n`,
  );

  if (results.every(({ status }) => status === 'NOT_CONFIGURED')) {
    process.exitCode = 2;
  } else if (results.some(({ status }) => status === 'FAIL' || status === 'BLOCKED')) {
    process.exitCode = 1;
  }
}

function parsePositiveInteger(value, fallback, maximum) {
  if (value === undefined || value.trim() === '') {
    return fallback;
  }

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new RangeError(`RELAY_LIVE_MAX_PAGES must be an integer between 1 and ${maximum}`);
  }

  return parsed;
}

function classifyFailure(error) {
  if (error && typeof error === 'object' && 'code' in error) {
    if (
      error.code === 'AUTH_REQUIRED' ||
      error.code === 'ABORTED' ||
      error.code === 'UPSTREAM_TIMEOUT' ||
      error.code === 'RATE_LIMITED' ||
      error.code === 'UPSTREAM_UNAVAILABLE'
    ) {
      return 'BLOCKED';
    }
  }

  return 'FAIL';
}

function safeErrorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);

  return message
    .replaceAll(/(authorization\s*:\s*)[^\r\n,]+/giu, '$1[REDACTED]')
    .replaceAll(/((?:api[-_ ]?)?token[=:\s]+)[^\s,]+/giu, '$1[REDACTED]');
}

async function createAdapters(env) {
  const [
    { AshbyAdapter },
    { GreenhouseAdapter },
    { LeverAdapter },
    { PinpointAdapter },
    { RecruiteeAdapter },
    { SmartRecruitersAdapter },
    { TeamtailorAdapter },
    { WorkableAdapter },
    { WorkdayAdapter },
  ] = await Promise.all([
    import('../adapters/ashby/src/index.ts'),
    import('../adapters/greenhouse/src/index.ts'),
    import('../adapters/lever/src/index.ts'),
    import('../adapters/pinpoint/src/index.ts'),
    import('../adapters/recruitee/src/index.ts'),
    import('../adapters/smartrecruiters/src/index.ts'),
    import('../adapters/teamtailor/src/index.ts'),
    import('../adapters/workable/src/index.ts'),
    import('../adapters/workday/src/index.ts'),
  ]);

  const board = (provider) => {
    const prefix = `RELAY_LIVE_${provider.toUpperCase()}_`;
    const boardId = env[`${prefix}BOARD_ID`]?.trim();
    const careerSiteUrl = env[`${prefix}CAREER_SITE_URL`]?.trim();

    if (!boardId) return undefined;

    return {
      provider,
      boardId,
      ...(careerSiteUrl ? { careerSiteUrl } : {}),
    };
  };

  const workdayUrl = env.RELAY_LIVE_WORKDAY_CAREER_SITE_URL?.trim();
  const recruiteeToken = env.RECRUITEE_CAREERS_SITE_TOKEN?.trim();
  const teamtailorToken = env.TEAMTAILOR_API_TOKEN?.trim();
  const teamtailorRegion = env.TEAMTAILOR_REGION?.trim().toLowerCase();
  let workdayBoardId = env.RELAY_LIVE_WORKDAY_BOARD_ID?.trim();

  if (!workdayBoardId && workdayUrl) {
    try {
      const siteSegment = new URL(workdayUrl).pathname.split('/').filter(Boolean).at(-1);

      workdayBoardId = siteSegment ? decodeURIComponent(siteSegment) : undefined;
    } catch {
      workdayBoardId = undefined;
    }
  }

  return [
    { provider: 'ashby', adapter: new AshbyAdapter(), board: board('ashby') },
    { provider: 'greenhouse', adapter: new GreenhouseAdapter(), board: board('greenhouse') },
    { provider: 'lever', adapter: new LeverAdapter(), board: board('lever') },
    { provider: 'pinpoint', adapter: new PinpointAdapter(), board: board('pinpoint') },
    {
      provider: 'recruitee',
      adapter: new RecruiteeAdapter({
        ...(recruiteeToken ? { careersSiteToken: recruiteeToken } : {}),
      }),
      board: board('recruitee'),
    },
    {
      provider: 'smartrecruiters',
      adapter: new SmartRecruitersAdapter(),
      board: board('smartrecruiters'),
    },
    {
      provider: 'teamtailor',
      adapter: new TeamtailorAdapter({
        ...(teamtailorToken ? { apiToken: teamtailorToken } : {}),
        region: ['eu', 'na', 'au'].includes(teamtailorRegion) ? teamtailorRegion : 'eu',
      }),
      board: board('teamtailor'),
    },
    { provider: 'workable', adapter: new WorkableAdapter(), board: board('workable') },
    {
      provider: 'workday',
      adapter: new WorkdayAdapter(),
      board:
        workdayBoardId && workdayUrl
          ? {
              provider: 'workday',
              boardId: workdayBoardId,
              careerSiteUrl: workdayUrl,
            }
          : undefined,
    },
  ];
}
