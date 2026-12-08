import type { ATSProvider } from '@relay/domain';

import { DiscoveryCandidateSchema, ProviderBoardIdSchema } from './schemas.ts';
import type { DiscoveryCandidate, DiscoverySource } from './schemas.ts';

export interface DiscoveryMetadata {
  readonly source?: DiscoverySource;
  readonly companyName?: string;
  readonly companyWebsite?: string;
  readonly provenance?: Readonly<Record<string, unknown>>;
}

export function parseCareerBoardUrl(
  rawUrl: string,
  metadata: DiscoveryMetadata = {},
): DiscoveryCandidate | undefined {
  let url: URL;

  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }

  if (url.protocol !== 'https:' || url.username.length > 0 || url.password.length > 0) {
    return undefined;
  }

  const hostname = url.hostname.toLowerCase();
  let segments: string[];

  try {
    segments = getPathSegments(url);
  } catch {
    return undefined;
  }

  if (segments.some((segment) => segment.includes('/') || segment.includes('\\'))) {
    return undefined;
  }

  let provider: ATSProvider | undefined;
  let boardId: string | undefined;
  let providerBoardId: string | undefined;
  let careerSiteUrl: string | undefined;

  if (hostname === 'jobs.ashbyhq.com') {
    provider = 'ashby';
    boardId = segments[0];
    careerSiteUrl = boardUrl(url, boardId);
  } else if (hostname === 'boards.greenhouse.io' || hostname === 'job-boards.greenhouse.io') {
    provider = 'greenhouse';
    boardId = url.searchParams.get('for') ?? segments[0];
    careerSiteUrl = boardUrl(url, boardId);
  } else if (hostname === 'jobs.lever.co' || hostname === 'jobs.eu.lever.co') {
    provider = 'lever';
    boardId = segments[0];
    careerSiteUrl = boardUrl(url, boardId);
  } else if (/^[a-z0-9-]+\.wd[0-9]+\.myworkdayjobs\.com$/u.test(hostname)) {
    provider = 'workday';
    const siteDetails = parseWorkdaySite(url, segments);

    boardId = siteDetails?.boardId;
    providerBoardId = siteDetails?.providerBoardId;
    careerSiteUrl = siteDetails?.careerSiteUrl;
  } else if (
    hostname === 'careers.smartrecruiters.com' ||
    hostname === 'jobs.smartrecruiters.com'
  ) {
    provider = 'smartrecruiters';
    boardId = segments[0];
    careerSiteUrl = boardUrl(url, boardId);
  } else if (hostname === 'apply.workable.com') {
    provider = 'workable';
    boardId = segments[0];
    careerSiteUrl = boardUrl(url, boardId);
  } else if (/^[^.]+\.recruitee\.com$/u.test(hostname) && !hostname.startsWith('api.')) {
    provider = 'recruitee';
    boardId = firstHostnameLabel(hostname);
    careerSiteUrl = `${url.origin}/`;
  } else if (/^[^.]+\.teamtailor\.com$/u.test(hostname) && !hostname.startsWith('api.')) {
    provider = 'teamtailor';
    boardId = firstHostnameLabel(hostname);
    careerSiteUrl = `${url.origin}/`;
  } else if (/^[^.]+\.pinpointhq\.com$/u.test(hostname) && !hostname.startsWith('api.')) {
    provider = 'pinpoint';
    boardId = firstHostnameLabel(hostname);
    careerSiteUrl = `${url.origin}/`;
  }

  const providerId = providerBoardId ?? boardId;

  if (
    provider === undefined ||
    boardId === undefined ||
    !ProviderBoardIdSchema.safeParse(providerId).success
  ) {
    return undefined;
  }

  const candidate: {
    provider: ATSProvider;
    boardId: string;
    providerBoardId?: string;
    sourceUrl: string;
    source: DiscoverySource;
    discoveredAt: string;
    careerSiteUrl?: string;
    companyName?: string;
    companyWebsite?: string;
    provenance?: Readonly<Record<string, unknown>>;
  } = {
    provider,
    boardId,
    ...(providerBoardId === undefined ? {} : { providerBoardId }),
    sourceUrl: url.toString(),
    source: metadata.source ?? 'manual',
    discoveredAt: new Date().toISOString(),
  };

  if (careerSiteUrl !== undefined) {
    candidate.careerSiteUrl = careerSiteUrl;
  }

  if (metadata.companyName !== undefined) {
    candidate.companyName = metadata.companyName;
  }

  if (metadata.companyWebsite !== undefined) {
    candidate.companyWebsite = metadata.companyWebsite;
  }

  if (metadata.provenance !== undefined) {
    candidate.provenance = metadata.provenance;
  }

  return DiscoveryCandidateSchema.parse(candidate);
}

function getPathSegments(url: URL): string[] {
  return url.pathname
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => decodeURIComponent(segment));
}

function boardUrl(url: URL, boardId: string | undefined): string | undefined {
  if (boardId === undefined || boardId.length === 0) {
    return undefined;
  }

  return new URL(`/${encodeURIComponent(boardId)}`, url.origin).toString();
}

function firstHostnameLabel(hostname: string): string | undefined {
  return hostname.split('.')[0];
}

function parseWorkdaySite(
  url: URL,
  segments: readonly string[],
):
  | {
      readonly boardId: string;
      readonly providerBoardId: string;
      readonly careerSiteUrl: string;
    }
  | undefined {
  if (segments.length === 0) {
    return undefined;
  }

  const firstSegment = segments[0];

  if (firstSegment === undefined) {
    return undefined;
  }

  const hasLocale = /^[a-z]{2}(?:-[a-z]{2})?$/iu.test(firstSegment);
  const siteIndex = hasLocale ? 1 : 0;
  const boardId = segments[siteIndex];

  if (boardId === undefined) {
    return undefined;
  }

  const siteSegments = segments.slice(0, siteIndex + 1);
  const careerSitePath = `/${siteSegments.map(encodeURIComponent).join('/')}`;

  const tenant = url.hostname.split('.')[0];

  if (tenant === undefined || tenant.length === 0) {
    return undefined;
  }

  return {
    // Keep the operational identity tenant-scoped while preserving the provider's
    // case-sensitive site identifier separately for adapter requests.
    boardId: `workday~${tenant}~${boardId}`,
    providerBoardId: boardId,
    careerSiteUrl: new URL(careerSitePath, url.origin).toString(),
  };
}
