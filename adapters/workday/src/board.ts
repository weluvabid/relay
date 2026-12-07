import * as z from 'zod';

import { AdapterError } from '@relay/adapter-sdk';
import type { BoardConfig } from '@relay/adapter-sdk';

const WorkdayShardVersionSchema = z
  .string()
  .regex(/^wd\d+$/u)
  .transform((value) => Number(value.slice(2)))
  .pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER));

export interface WorkdayBoardDetails {
  readonly tenant: string;
  readonly site: string;
  readonly origin: string;
  readonly sitePath: string;
  readonly apiSitePath: string;
}

export function resolveWorkdayPath(
  provider: 'workday',
  details: WorkdayBoardDetails,
  basePath: string,
  externalPath: string,
  label: string,
): URL {
  if (!externalPath.startsWith('/') || externalPath.includes('?') || externalPath.includes('#')) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      `Workday ${label} must be an absolute path without query or fragment components`,
    );
  }

  const url = new URL(`${basePath}${externalPath}`, details.origin);

  if (!url.pathname.startsWith(`${basePath}/`)) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      `Workday ${label} escaped the configured site path`,
    );
  }

  return url;
}

export function parseWorkdayBoard(board: BoardConfig): WorkdayBoardDetails {
  if (board.careerSiteUrl === undefined) {
    throw new AdapterError(
      'workday',
      'verify-board',
      'UNSUPPORTED_OPERATION',
      'Workday requires the complete public career-site URL',
    );
  }

  const url = new URL(board.careerSiteUrl);
  const authorityStart = board.careerSiteUrl.indexOf('://') + 3;
  const authorityEndCandidates = [
    board.careerSiteUrl.indexOf('/', authorityStart),
    board.careerSiteUrl.indexOf('?', authorityStart),
    board.careerSiteUrl.indexOf('#', authorityStart),
  ].filter((index) => index >= 0);
  const authorityEnd =
    authorityEndCandidates.length === 0
      ? board.careerSiteUrl.length
      : Math.min(...authorityEndCandidates);
  const rawHostname = board.careerSiteUrl
    .slice(authorityStart, authorityEnd)
    .split('@')
    .at(-1)
    ?.split(':')[0];
  const labels = url.hostname.split('.');
  const rawLabels = rawHostname?.split('.');
  const hasValidWorkdayVersion = WorkdayShardVersionSchema.safeParse(labels[1]).success;

  const isWorkdayHost =
    url.protocol === 'https:' &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    labels.length === 4 &&
    labels[0] !== '' &&
    rawLabels?.length === 4 &&
    hasValidWorkdayVersion &&
    labels[2] === 'myworkdayjobs' &&
    labels[3] === 'com';
  const segments = url.pathname.split('/').filter((segment) => segment.length > 0);
  const tenant = rawLabels?.[0];

  if (
    !isWorkdayHost ||
    tenant === undefined ||
    tenant.length === 0 ||
    segments.length === 0 ||
    segments.length > 2
  ) {
    throw new AdapterError(
      'workday',
      'verify-board',
      'INVALID_RESPONSE',
      'Career-site URL must use a public *.myworkdayjobs.com host and include a site path',
    );
  }

  let site: string;

  try {
    site = decodeURIComponent(segments[segments.length - 1] ?? '');
  } catch (cause) {
    throw new AdapterError(
      'workday',
      'verify-board',
      'INVALID_RESPONSE',
      'Workday career-site path contains invalid URL encoding',
      { cause },
    );
  }

  if (site.length === 0) {
    throw new AdapterError(
      'workday',
      'verify-board',
      'INVALID_RESPONSE',
      'Workday career-site URL is missing its site identifier',
    );
  }

  // URL.hostname is normalized to lowercase, but Workday's CXS tenant path is case-sensitive.
  let sitePath = url.pathname;

  while (sitePath.endsWith('/')) {
    sitePath = sitePath.slice(0, -1);
  }

  const apiSitePath = `/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(site)}`;

  return { tenant, site, origin: url.origin, sitePath, apiSitePath };
}
