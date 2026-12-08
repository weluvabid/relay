import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';

import { parse } from 'csv-parse';
import { parseCareerBoardUrl, ProviderBoardIdSchema } from '@relay/discovery';
import type { DiscoveryCandidate } from '@relay/discovery';
import type { ATSProvider } from '@relay/domain';

const REPOSITORY = 'kalil0321/ats-scrapers';
const SOURCE_DIRECTORY = 'ats-companies';
const SOURCE_REF = 'main';
const CATALOG_ROOT = join(process.cwd(), '.relay', 'catalog');
const MANIFEST_RELATIVE_PATH = '.relay/catalog/manifest.json';
const MANIFEST_PATH = join(process.cwd(), MANIFEST_RELATIVE_PATH);
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const EXPECTED_HEADERS = ['name', 'slug', 'url'];
const PARSER_VERSION = 'csv-parse@7.0.3+relay-sourcing-v4';
const MAX_REJECTION_EXAMPLES_PER_REASON = 5;
const MAX_DIAGNOSTIC_VALUE_LENGTH = 160;

/** Providers with a published tenant CSV and a supported Relay URL parser. Workday stays paused. */
export const SOURCING_PROVIDERS = [
  'ashby',
  'greenhouse',
  'lever',
  'smartrecruiters',
  'workable',
  'recruitee',
  'teamtailor',
  'pinpoint',
] as const satisfies readonly ATSProvider[];

export type SourcingProvider = (typeof SOURCING_PROVIDERS)[number];

const SOURCING_PROVIDER_SET: ReadonlySet<string> = new Set(SOURCING_PROVIDERS);

export function isSourcingProvider(value: string | undefined): value is SourcingProvider {
  return value !== undefined && SOURCING_PROVIDER_SET.has(value);
}

export interface ProviderSource {
  readonly provider: SourcingProvider;
  readonly sourcePath: string;
  readonly sourceRef: string;
}

interface GitHubFileMetadata {
  readonly path: string;
  readonly type: string;
  readonly sha: string;
  readonly size: number;
}

interface UpstreamMetadata {
  readonly blobSha: string;
  readonly downloadUrl: string;
  readonly size: number;
  readonly commitSha: string;
  readonly commitAuthorDate: string;
  readonly commitDate: string;
}

interface SourceMetadata {
  readonly provider: SourcingProvider;
  readonly repository: string;
  readonly sourcePath: string;
  readonly sourceRef: string;
  readonly blobSha: string;
  readonly commitSha: string;
  readonly commitAuthorDate: string;
  readonly commitDate: string;
  readonly sourceSizeBytes: number;
  readonly checkedAt: string;
  readonly downloadedAt?: string;
  readonly parsedAt?: string;
  readonly sha256?: string;
  readonly downloadedBytes?: number;
  readonly parsedRows?: number;
  readonly acceptedRows?: number;
  readonly rejectedRows?: number;
  readonly duplicateRows?: number;
  readonly parserVersion?: string;
  readonly artifactPath?: string;
  readonly rejectionDiagnostics?: RejectionDiagnostics;
  readonly normalizationDiagnostics?: NormalizationDiagnostics;
}

interface CatalogManifest {
  readonly schemaVersion: 1;
  readonly sources: Readonly<Record<string, SourceMetadata>>;
  readonly revisions: Readonly<Record<string, SourceMetadata>>;
}

export interface ParseCounts {
  readonly parsedRows: number;
  readonly acceptedRows: number;
  readonly rejectedRows: number;
  readonly duplicateRows: number;
}

export type ParseProgress = Pick<ParseCounts, 'parsedRows' | 'acceptedRows' | 'rejectedRows'>;

export type RejectionReason =
  | 'missing_required_fields'
  | 'unsupported_url'
  | 'invalid_board_id'
  | 'provider_mismatch'
  | 'board_id_mismatch';

export interface RejectionDiagnostic {
  readonly recordNumber: number;
  readonly reason: RejectionReason;
  readonly message: string;
  readonly fields: readonly string[];
  readonly values: Readonly<Record<string, string>>;
}

export interface RejectionDiagnostics {
  readonly total: number;
  readonly byReason: Readonly<Partial<Record<RejectionReason, number>>>;
  readonly examplesByReason: Readonly<
    Partial<Record<RejectionReason, readonly RejectionDiagnostic[]>>
  >;
  readonly omittedExamples: number;
}

export type NormalizationReason = 'slug_url' | 'case_insensitive_board_id' | 'custom_domain';

export interface NormalizationDiagnostic {
  readonly recordNumber: number;
  readonly reason: NormalizationReason;
  readonly message: string;
  readonly fields: readonly string[];
  readonly values: Readonly<Record<string, string>>;
}

export interface NormalizationDiagnostics {
  readonly total: number;
  readonly byReason: Readonly<Partial<Record<NormalizationReason, number>>>;
  readonly examplesByReason: Readonly<
    Partial<Record<NormalizationReason, readonly NormalizationDiagnostic[]>>
  >;
  readonly omittedExamples: number;
}

interface MutableRejectionDiagnostics {
  total: number;
  byReason: Partial<Record<RejectionReason, number>>;
  examplesByReason: Partial<Record<RejectionReason, RejectionDiagnostic[]>>;
  omittedExamples: number;
}

interface MutableNormalizationDiagnostics {
  total: number;
  byReason: Partial<Record<NormalizationReason, number>>;
  examplesByReason: Partial<Record<NormalizationReason, NormalizationDiagnostic[]>>;
  omittedExamples: number;
}

export interface SourcingResult {
  readonly candidate: DiscoveryCandidate | undefined;
  readonly summary: Readonly<Record<string, unknown>>;
}

export async function sourceSourcingSlug(options: {
  readonly provider: SourcingProvider;
  readonly slug: string;
  readonly approveDownload: boolean;
  readonly dryRun: boolean;
  readonly signal?: AbortSignal;
}): Promise<SourcingResult> {
  const source = getProviderSource(options.provider);
  const signal = options.signal ?? new AbortController().signal;
  const upstream = await fetchSourceMetadata(source, signal);
  const checkedAt = new Date().toISOString();
  const previousManifest = await readManifest();
  const previous = previousManifest.sources[options.provider];
  const revisionKey = `${options.provider}:${upstream.blobSha}`;
  const matchingPrevious =
    previousManifest.revisions[revisionKey] ??
    (previous?.blobSha === upstream.blobSha ? previous : undefined);
  const artifactRelativePath = `.relay/catalog/revisions/${upstream.blobSha}/${options.provider}.csv`;
  const artifactPath = join(process.cwd(), artifactRelativePath);
  const localArtifactAvailable = await fileExists(artifactPath);
  const downloadRequired = !localArtifactAvailable;

  const preflight = {
    engine: 'sourcing',
    provider: options.provider,
    slug: options.slug,
    repository: REPOSITORY,
    sourcePath: source.sourcePath,
    sourceRef: source.sourceRef,
    upstreamBlobSha: upstream.blobSha,
    upstreamCommitSha: upstream.commitSha,
    upstreamCommitAuthorDate: upstream.commitAuthorDate,
    upstreamCommitDate: upstream.commitDate,
    checkedAt,
    sourceSizeBytes: upstream.size,
    downloadRequired,
    estimatedDownloadBytes: downloadRequired ? upstream.size : 0,
    estimatedAdditionalDiskBytes: downloadRequired ? upstream.size : 0,
    approvalRequired: !options.dryRun && !options.approveDownload,
    downloadApprovalRequired: !options.dryRun && !options.approveDownload && downloadRequired,
    localArtifactAvailable,
    dryRun: options.dryRun,
    nextCommand: `pnpm relay sourcing ${options.provider} --slug ${options.slug} --yes`,
  };

  if (options.dryRun) {
    return { candidate: undefined, summary: preflight };
  }

  if (!options.approveDownload) {
    const metadata = createMetadataRecord({
      source,
      upstream,
      checkedAt,
      ...(localArtifactAvailable ? { artifactPath: artifactRelativePath } : {}),
      previous: matchingPrevious,
    });

    await writeManifest({
      schemaVersion: 1,
      sources: { ...previousManifest.sources, [options.provider]: metadata },
      revisions: previousManifest.revisions,
    });

    return { candidate: undefined, summary: preflight };
  }

  if (downloadRequired && upstream.size > MAX_SOURCE_BYTES) {
    throw new Error(
      `${options.provider} source is ${upstream.size} bytes, above the ` +
        `${MAX_SOURCE_BYTES}-byte safety limit`,
    );
  }

  const transferDescription = localArtifactAvailable
    ? 'using retained source (0 bytes)'
    : `downloading approximately ${formatBytes(upstream.size)}`;
  const reportProgress = (progress: ParseProgress): void => {
    process.stderr.write(
      `  parsed ${progress.parsedRows.toLocaleString('en-US')} rows ` +
        `(accepted ${progress.acceptedRows.toLocaleString('en-US')}, ` +
        `rejected ${progress.rejectedRows.toLocaleString('en-US')})\n`,
    );
  };

  process.stderr.write(`Sourcing ${options.provider}/${options.slug}: ${transferDescription}\n`);

  let counts: ParseCounts;
  let rejectionDiagnostics: RejectionDiagnostics;
  let normalizationDiagnostics: NormalizationDiagnostics;
  let candidate: DiscoveryCandidate | undefined;
  let downloadedAt = matchingPrevious?.downloadedAt;
  let sha256 = matchingPrevious?.sha256;
  let downloadedBytes = matchingPrevious?.downloadedBytes;

  if (localArtifactAvailable) {
    const parsed = await parseSourcingFile(
      artifactPath,
      source,
      options.slug,
      {
        ...upstream,
        sourceSizeBytes: upstream.size,
        checkedAt,
        ...(downloadedAt === undefined ? {} : { downloadedAt }),
        ...(matchingPrevious?.sha256 === undefined
          ? {}
          : { expectedSha256: matchingPrevious.sha256 }),
      },
      reportProgress,
    );

    counts = parsed.counts;
    rejectionDiagnostics = parsed.rejectionDiagnostics;
    normalizationDiagnostics = parsed.normalizationDiagnostics;
    candidate = parsed.candidate;
    sha256 = parsed.sha256;
  } else {
    const result = await downloadAndParse(
      source,
      upstream,
      options.slug,
      checkedAt,
      signal,
      reportProgress,
    );

    counts = result.counts;
    rejectionDiagnostics = result.rejectionDiagnostics;
    normalizationDiagnostics = result.normalizationDiagnostics;
    candidate = result.candidate;
    downloadedAt = result.downloadedAt;
    sha256 = result.sha256;
    downloadedBytes = result.downloadedBytes;
    await mkdir(join(CATALOG_ROOT, 'revisions', upstream.blobSha), { recursive: true });
    await rename(result.temporaryPath, artifactPath);
  }

  const metadata = createMetadataRecord({
    source,
    upstream,
    checkedAt,
    artifactPath: artifactRelativePath,
    previous: matchingPrevious,
    ...(downloadedAt === undefined ? {} : { downloadedAt }),
    ...(sha256 === undefined ? {} : { sha256 }),
    ...(downloadedBytes === undefined ? {} : { downloadedBytes }),
    counts,
    rejectionDiagnostics,
    normalizationDiagnostics,
    downloaded: downloadRequired,
  });

  await writeManifest({
    schemaVersion: 1,
    sources: { ...previousManifest.sources, [options.provider]: metadata },
    revisions: { ...previousManifest.revisions, [revisionKey]: metadata },
  });

  return {
    candidate,
    summary: {
      ...preflight,
      downloaded: downloadRequired,
      slugFound: candidate !== undefined,
      downloadedAt: metadata.downloadedAt,
      parsedAt: metadata.parsedAt,
      sha256: metadata.sha256,
      downloadedBytes: metadata.downloadedBytes,
      counts,
      rejectionDiagnostics,
      normalizationDiagnostics,
      artifactPath: artifactRelativePath,
      manifestPath: MANIFEST_RELATIVE_PATH,
    },
  };
}

export async function parseSourcingCsvStream(
  input: Readable,
  source: ProviderSource,
  slug: string,
  provenance: {
    readonly blobSha: string;
    readonly commitSha: string;
    readonly commitAuthorDate: string;
    readonly commitDate: string;
    readonly checkedAt: string;
    readonly downloadedAt?: string;
  },
  onProgress?: (progress: ParseProgress) => void,
): Promise<{
  readonly counts: ParseCounts;
  readonly candidate: DiscoveryCandidate | undefined;
  readonly rejectionDiagnostics: RejectionDiagnostics;
  readonly normalizationDiagnostics: NormalizationDiagnostics;
}> {
  let parsedRows = 0;
  let acceptedRows = 0;
  let rejectedRows = 0;
  let duplicateRows = 0;
  let candidate: DiscoveryCandidate | undefined;
  let targetMatches = 0;
  let headersSeen = false;
  let lastProgressAt = Date.now();
  const rejectionState: MutableRejectionDiagnostics = {
    total: 0,
    byReason: {},
    examplesByReason: {},
    omittedExamples: 0,
  };
  const normalizationState: MutableNormalizationDiagnostics = {
    total: 0,
    byReason: {},
    examplesByReason: {},
    omittedExamples: 0,
  };

  const reportProgress = (force = false): void => {
    const now = Date.now();

    if (
      onProgress !== undefined &&
      (force || parsedRows % 1_000 === 0 || now - lastProgressAt >= 500)
    ) {
      onProgress({ parsedRows, acceptedRows, rejectedRows });
      lastProgressAt = now;
    }
  };

  const parser = parse({
    bom: true,
    columns: (headers: string[]) => {
      headersSeen = true;

      if (
        headers.length !== EXPECTED_HEADERS.length ||
        headers.some((header, index) => header !== EXPECTED_HEADERS[index])
      ) {
        throw new Error(
          `Unexpected ${source.provider} CSV headers; expected ${EXPECTED_HEADERS.join(', ')}`,
        );
      }

      return headers;
    },
    max_record_size: 64 * 1024,
    skip_empty_lines: true,
    trim: true,
  });

  try {
    for await (const record of input.pipe(parser)) {
      parsedRows += 1;
      reportProgress();
      const row = record as Record<string, string | undefined>;
      const name = row.name?.trim();
      const rowSlug = row.slug?.trim();
      const url = row.url?.trim();

      if (
        name === undefined ||
        name.length === 0 ||
        rowSlug === undefined ||
        rowSlug.length === 0 ||
        url === undefined ||
        url.length === 0
      ) {
        const missingFields = [
          ...(name === undefined || name.length === 0 ? ['name'] : []),
          ...(rowSlug === undefined || rowSlug.length === 0 ? ['slug'] : []),
          ...(url === undefined || url.length === 0 ? ['url'] : []),
        ];

        rejectedRows += 1;
        addRejectionDiagnostic(rejectionState, {
          recordNumber: parsedRows,
          reason: 'missing_required_fields',
          message: `Required field(s) missing or empty: ${missingFields.join(', ')}`,
          fields: missingFields,
          values: diagnosticValues(row),
        });
        continue;
      }

      const slugNormalization = normalizeCatalogSlug(rowSlug, source.provider);
      const normalizedSlug = slugNormalization.value;

      if (slugNormalization.wasUrl) {
        addNormalizationDiagnostic(normalizationState, {
          recordNumber: parsedRows,
          reason: 'slug_url',
          message: `Derived the ${source.provider} board ID "${normalizedSlug}" from the URL in the CSV slug field`,
          fields: ['slug'],
          values: diagnosticValues(row),
        });
      }

      if (slugMatches(source.provider, normalizedSlug, slug)) {
        targetMatches += 1;
      }

      const parsedCandidate = parseCareerBoardUrl(url, {
        source: 'import',
        companyName: name,
        ...(source.provider === 'recruitee' || source.provider === 'teamtailor'
          ? { catalogProvider: source.provider, catalogBoardId: normalizedSlug }
          : {}),
        provenance: {
          sourcingEngine: 'relay-sourcing-engine',
          sourceRepository: REPOSITORY,
          sourcePath: source.sourcePath,
          sourceRef: source.sourceRef,
          sourceProvider: source.provider,
          sourceBlobSha: provenance.blobSha,
          sourceCommitSha: provenance.commitSha,
          sourceCommitAuthorDate: provenance.commitAuthorDate,
          sourceCommitDate: provenance.commitDate,
          sourceCheckedAt: provenance.checkedAt,
          ...(provenance.downloadedAt === undefined
            ? {}
            : { sourceDownloadedAt: provenance.downloadedAt }),
        },
      });

      if (parsedCandidate === undefined) {
        rejectedRows += 1;
        const invalidBoardId = getInvalidAshbyBoardId(url, source.provider);

        if (invalidBoardId !== undefined) {
          addRejectionDiagnostic(rejectionState, {
            recordNumber: parsedRows,
            reason: 'invalid_board_id',
            message:
              `Ashby board ID "${invalidBoardId}" contains unsupported characters; ` +
              'provider board IDs must contain only letters, digits, dots, underscores, or hyphens',
            fields: ['slug', 'url'],
            values: diagnosticValues(row),
          });
        } else {
          addRejectionDiagnostic(rejectionState, {
            recordNumber: parsedRows,
            reason: 'unsupported_url',
            message: `URL is not recognized as a supported ${source.provider} career board`,
            fields: ['url'],
            values: diagnosticValues(row),
          });
        }

        continue;
      }

      if (parsedCandidate.provider !== source.provider) {
        rejectedRows += 1;
        addRejectionDiagnostic(rejectionState, {
          recordNumber: parsedRows,
          reason: 'provider_mismatch',
          message: `URL resolves to ${parsedCandidate.provider}, not ${source.provider}`,
          fields: ['url'],
          values: diagnosticValues(row),
        });
        continue;
      }

      if (!boardIdsEqual(source.provider, parsedCandidate.boardId, normalizedSlug)) {
        rejectedRows += 1;
        addRejectionDiagnostic(rejectionState, {
          recordNumber: parsedRows,
          reason: 'board_id_mismatch',
          message: `URL resolves to board ID "${parsedCandidate.boardId}", but CSV slug resolves to "${normalizedSlug}"`,
          fields: ['slug', 'url'],
          values: diagnosticValues(row),
        });
        continue;
      }

      if (parsedCandidate.boardId !== normalizedSlug) {
        addNormalizationDiagnostic(normalizationState, {
          recordNumber: parsedRows,
          reason: 'case_insensitive_board_id',
          message:
            `Accepted case-only Ashby board ID difference: CSV slug "${normalizedSlug}", ` +
            `URL board ID "${parsedCandidate.boardId}"; preserved URL casing`,
          fields: ['slug', 'url'],
          values: diagnosticValues(row),
        });
      }

      if (parsedCandidate.provenance?.catalogCustomDomain === true) {
        addNormalizationDiagnostic(normalizationState, {
          recordNumber: parsedRows,
          reason: 'custom_domain',
          message:
            `Accepted custom career domain "${new URL(url).hostname}" for ${source.provider} ` +
            `using provider board ID "${parsedCandidate.boardId}" from the catalog slug`,
          fields: ['slug', 'url'],
          values: diagnosticValues(row),
        });
      }

      acceptedRows += 1;

      if (slugMatches(source.provider, normalizedSlug, slug)) {
        candidate = parsedCandidate;
      }
    }
  } catch (error) {
    input.destroy();

    throw new Error(
      `Unable to parse ${source.sourcePath}: ` +
        `${error instanceof Error ? error.message : 'invalid CSV'}`,
    );
  }

  reportProgress(true);

  if (!headersSeen || parsedRows === 0) {
    throw new Error(`${source.sourcePath} is empty or contains only a header row`);
  }

  if (targetMatches > 1) {
    duplicateRows = targetMatches - 1;
    throw new Error(
      `${source.provider} source contains duplicate slug "${slug}" ` +
        `(${duplicateRows} duplicate row(s))`,
    );
  }

  return {
    counts: { parsedRows, acceptedRows, rejectedRows, duplicateRows },
    candidate,
    rejectionDiagnostics: createRejectionDiagnostics(rejectionState),
    normalizationDiagnostics: createNormalizationDiagnostics(normalizationState),
  };
}

function normalizeCatalogSlug(
  rawSlug: string,
  provider: SourcingProvider,
): { readonly value: string; readonly wasUrl: boolean } {
  let parsedUrl: DiscoveryCandidate | undefined;

  try {
    parsedUrl = parseCareerBoardUrl(rawSlug);
  } catch {
    parsedUrl = undefined;
  }

  if (parsedUrl?.provider === provider) {
    return { value: parsedUrl.boardId, wasUrl: true };
  }

  return { value: rawSlug, wasUrl: false };
}

function slugMatches(provider: SourcingProvider, left: string, right: string): boolean {
  return provider === 'ashby' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function boardIdsEqual(provider: SourcingProvider, left: string, right: string): boolean {
  return slugMatches(provider, left, right);
}

function getInvalidAshbyBoardId(rawUrl: string, provider: SourcingProvider): string | undefined {
  if (provider !== 'ashby') {
    return undefined;
  }

  try {
    const url = new URL(rawUrl);

    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'jobs.ashbyhq.com') {
      return undefined;
    }

    const rawSegment = url.pathname.split('/').filter((segment) => segment.length > 0)[0];

    if (rawSegment === undefined) {
      return undefined;
    }

    const boardId = decodeURIComponent(rawSegment);

    return ProviderBoardIdSchema.safeParse(boardId).success ? undefined : boardId;
  } catch {
    return undefined;
  }
}

function addNormalizationDiagnostic(
  state: MutableNormalizationDiagnostics,
  diagnostic: NormalizationDiagnostic,
): void {
  state.total += 1;
  state.byReason[diagnostic.reason] = (state.byReason[diagnostic.reason] ?? 0) + 1;
  const examples = (state.examplesByReason[diagnostic.reason] ??= []);

  if (examples.length < MAX_REJECTION_EXAMPLES_PER_REASON) {
    examples.push(diagnostic);
  } else {
    state.omittedExamples += 1;
  }
}

function createNormalizationDiagnostics(
  state: MutableNormalizationDiagnostics,
): NormalizationDiagnostics {
  return {
    total: state.total,
    byReason: state.byReason,
    examplesByReason: state.examplesByReason,
    omittedExamples: state.omittedExamples,
  };
}

function addRejectionDiagnostic(
  state: MutableRejectionDiagnostics,
  diagnostic: RejectionDiagnostic,
): void {
  state.total += 1;
  state.byReason[diagnostic.reason] = (state.byReason[diagnostic.reason] ?? 0) + 1;
  const examples = (state.examplesByReason[diagnostic.reason] ??= []);

  if (examples.length < MAX_REJECTION_EXAMPLES_PER_REASON) {
    examples.push(diagnostic);
  } else {
    state.omittedExamples += 1;
  }
}

function diagnosticValues(
  row: Record<string, string | undefined>,
): Readonly<Record<string, string>> {
  const values: Record<string, string> = {};

  for (const field of EXPECTED_HEADERS) {
    const value = row[field]?.trim();

    if (value !== undefined && value.length > 0) {
      values[field] =
        value.length > MAX_DIAGNOSTIC_VALUE_LENGTH
          ? `${value.slice(0, MAX_DIAGNOSTIC_VALUE_LENGTH)}…`
          : value;
    }
  }

  return values;
}

function createRejectionDiagnostics(state: MutableRejectionDiagnostics): RejectionDiagnostics {
  return {
    total: state.total,
    byReason: state.byReason,
    examplesByReason: state.examplesByReason,
    omittedExamples: state.omittedExamples,
  };
}

function getProviderSource(provider: SourcingProvider): ProviderSource {
  return {
    provider,
    sourcePath: `${SOURCE_DIRECTORY}/${provider}.csv`,
    sourceRef: SOURCE_REF,
  };
}

function createMetadataRecord(options: {
  readonly source: ProviderSource;
  readonly upstream: UpstreamMetadata;
  readonly checkedAt: string;
  readonly artifactPath?: string;
  readonly previous: SourceMetadata | undefined;
  readonly downloadedAt?: string;
  readonly sha256?: string;
  readonly counts?: ParseCounts;
  readonly rejectionDiagnostics?: RejectionDiagnostics;
  readonly normalizationDiagnostics?: NormalizationDiagnostics;
  readonly downloaded?: boolean;
  readonly downloadedBytes?: number;
}): SourceMetadata {
  const { source, upstream, checkedAt, previous } = options;
  const downloadedAt = options.downloadedAt ?? previous?.downloadedAt;
  const sha256 = options.sha256 ?? previous?.sha256;
  const parsedAt = options.counts === undefined ? previous?.parsedAt : new Date().toISOString();
  const parserVersion = options.counts === undefined ? previous?.parserVersion : PARSER_VERSION;
  const counts =
    options.counts ??
    (previous?.parsedRows === undefined
      ? undefined
      : {
          parsedRows: previous.parsedRows,
          acceptedRows: previous.acceptedRows ?? 0,
          rejectedRows: previous.rejectedRows ?? 0,
          duplicateRows: previous.duplicateRows ?? 0,
        });

  return {
    provider: source.provider,
    repository: REPOSITORY,
    sourcePath: source.sourcePath,
    sourceRef: source.sourceRef,
    blobSha: upstream.blobSha,
    commitSha: upstream.commitSha,
    commitAuthorDate: upstream.commitAuthorDate,
    commitDate: upstream.commitDate,
    sourceSizeBytes: upstream.size,
    checkedAt,
    ...(downloadedAt === undefined ? {} : { downloadedAt }),
    ...(parsedAt === undefined ? {} : { parsedAt }),
    ...(sha256 === undefined ? {} : { sha256 }),
    ...(options.downloaded
      ? { downloadedBytes: options.downloadedBytes ?? upstream.size }
      : previous?.downloadedBytes === undefined
        ? {}
        : { downloadedBytes: previous.downloadedBytes }),
    ...(counts === undefined ? {} : counts),
    ...(options.rejectionDiagnostics === undefined
      ? previous?.rejectionDiagnostics === undefined
        ? {}
        : { rejectionDiagnostics: previous.rejectionDiagnostics }
      : { rejectionDiagnostics: options.rejectionDiagnostics }),
    ...(options.normalizationDiagnostics === undefined
      ? previous?.normalizationDiagnostics === undefined
        ? {}
        : { normalizationDiagnostics: previous.normalizationDiagnostics }
      : { normalizationDiagnostics: options.normalizationDiagnostics }),
    ...(parserVersion === undefined ? {} : { parserVersion }),
    ...(options.artifactPath === undefined ? {} : { artifactPath: options.artifactPath }),
  };
}

async function fetchSourceMetadata(
  source: ProviderSource,
  signal: AbortSignal,
): Promise<UpstreamMetadata> {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'relay-sourcing-engine',
    'x-github-api-version': '2022-11-28',
    ...githubAuthorizationHeaders(),
  };
  const commitUrl = new URL(`https://api.github.com/repos/${REPOSITORY}/commits`);

  commitUrl.searchParams.set('path', source.sourcePath);
  commitUrl.searchParams.set('sha', source.sourceRef);
  commitUrl.searchParams.set('per_page', '1');
  const commitResponse = await fetch(commitUrl, {
    headers,
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });

  if (!commitResponse.ok) {
    throw new Error(await githubError(commitResponse, 'GitHub commit metadata request failed'));
  }

  const commits = (await commitResponse.json()) as {
    readonly sha?: string;
    readonly commit?: {
      readonly author?: { readonly date?: string };
      readonly committer?: { readonly date?: string };
    };
  }[];
  const latestCommit = commits[0];
  const commitAuthorDate = latestCommit?.commit?.author?.date;
  const commitDate = latestCommit?.commit?.committer?.date;

  if (
    latestCommit?.sha === undefined ||
    !/^[a-f0-9]{40}$/u.test(latestCommit.sha) ||
    commitAuthorDate === undefined ||
    !Number.isFinite(Date.parse(commitAuthorDate)) ||
    commitDate === undefined ||
    !Number.isFinite(Date.parse(commitDate))
  ) {
    throw new Error(`GitHub did not return valid commit metadata for ${source.sourcePath}`);
  }

  const directoryUrl = new URL(
    `https://api.github.com/repos/${REPOSITORY}/contents/${SOURCE_DIRECTORY}`,
  );

  directoryUrl.searchParams.set('ref', latestCommit.sha);
  const directoryResponse = await fetch(directoryUrl, {
    headers,
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });

  if (!directoryResponse.ok) {
    throw new Error(await githubError(directoryResponse, 'GitHub source metadata request failed'));
  }

  const directory = (await directoryResponse.json()) as GitHubFileMetadata[];

  if (!Array.isArray(directory)) {
    throw new Error(`GitHub returned an invalid directory listing for ${source.sourcePath}`);
  }

  const file = directory.find((entry) => entry.type === 'file' && entry.path === source.sourcePath);

  if (
    file === undefined ||
    !/^[a-f0-9]{40}$/u.test(file.sha) ||
    !Number.isSafeInteger(file.size) ||
    file.size < 1
  ) {
    throw new Error(`GitHub did not return valid metadata for ${source.sourcePath}`);
  }

  return {
    blobSha: file.sha,
    size: file.size,
    downloadUrl: new URL(
      `https://raw.githubusercontent.com/${REPOSITORY}/${latestCommit.sha}/${source.sourcePath}`,
    ).toString(),
    commitSha: latestCommit.sha,
    commitAuthorDate,
    commitDate,
  };
}

async function downloadAndParse(
  source: ProviderSource,
  upstream: UpstreamMetadata,
  slug: string,
  checkedAt: string,
  signal: AbortSignal,
  reportProgress: (progress: ParseProgress) => void,
): Promise<{
  readonly temporaryPath: string;
  readonly counts: ParseCounts;
  readonly candidate: DiscoveryCandidate | undefined;
  readonly rejectionDiagnostics: RejectionDiagnostics;
  readonly normalizationDiagnostics: NormalizationDiagnostics;
  readonly downloadedAt: string;
  readonly downloadedBytes: number;
  readonly sha256: string;
}> {
  const response = await fetch(upstream.downloadUrl, {
    headers: {
      'user-agent': 'relay-sourcing-engine',
      ...githubAuthorizationHeaders(),
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
  });

  if (!response.ok || response.body === null) {
    throw new Error(await githubError(response, `${source.provider} source download failed`));
  }

  const stagingDirectory = join(CATALOG_ROOT, 'staging');

  await mkdir(stagingDirectory, { recursive: true });
  const temporaryPath = join(stagingDirectory, `${source.provider}-${randomUUID()}.csv.part`);
  const file = await open(temporaryPath, 'wx');
  const hash = createHash('sha256');
  const gitBlobHash = createHash('sha1').update(`blob ${upstream.size}\0`);
  let actualBytes = 0;
  let lastProgressBytes = 0;
  const downloadedAt = new Date().toISOString();
  let counts: ParseCounts = {
    parsedRows: 0,
    acceptedRows: 0,
    rejectedRows: 0,
    duplicateRows: 0,
  };
  let candidate: DiscoveryCandidate | undefined;
  let rejectionDiagnostics: RejectionDiagnostics = {
    total: 0,
    byReason: {},
    examplesByReason: {},
    omittedExamples: 0,
  };
  let normalizationDiagnostics: NormalizationDiagnostics = {
    total: 0,
    byReason: {},
    examplesByReason: {},
    omittedExamples: 0,
  };

  async function* persistAndForward(): AsyncGenerator<Buffer> {
    const responseStream = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);

    for await (const chunk of responseStream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

      actualBytes += buffer.byteLength;

      if (actualBytes > upstream.size || actualBytes > MAX_SOURCE_BYTES) {
        throw new Error(
          `${source.provider} source exceeded its advertised or configured size limit`,
        );
      }

      hash.update(buffer);
      gitBlobHash.update(buffer);
      await file.writeFile(buffer);

      if (actualBytes - lastProgressBytes >= 1_000_000) {
        lastProgressBytes = actualBytes;
        process.stderr.write(`  received ${formatBytes(actualBytes)}\n`);
      }

      yield buffer;
    }
  }

  let parseError: unknown;

  try {
    const parsed = await parseSourcingCsvStream(
      Readable.from(persistAndForward()),
      source,
      slug,
      { ...upstream, checkedAt, downloadedAt },
      reportProgress,
    );

    counts = parsed.counts;
    candidate = parsed.candidate;
    rejectionDiagnostics = parsed.rejectionDiagnostics;
    normalizationDiagnostics = parsed.normalizationDiagnostics;

    if (actualBytes !== upstream.size) {
      throw new Error(
        `${source.provider} source size mismatch: expected ${upstream.size}, ` +
          `received ${actualBytes}`,
      );
    }

    await file.sync();
    const actualGitBlobSha = gitBlobHash.digest('hex');

    if (actualGitBlobSha !== upstream.blobSha) {
      throw new Error(
        `${source.provider} source Git blob checksum mismatch: ` +
          `expected ${upstream.blobSha}, received ${actualGitBlobSha}`,
      );
    }
  } catch (error) {
    parseError = error;
  } finally {
    await file.close();
  }

  if (parseError !== undefined) {
    await rm(temporaryPath, { force: true });
    throw parseError;
  }

  return {
    temporaryPath,
    counts,
    candidate,
    rejectionDiagnostics,
    normalizationDiagnostics,
    downloadedAt,
    downloadedBytes: actualBytes,
    sha256: hash.digest('hex'),
  };
}

async function parseSourcingFile(
  path: string,
  source: ProviderSource,
  slug: string,
  provenance: {
    readonly blobSha: string;
    readonly commitSha: string;
    readonly commitAuthorDate: string;
    readonly commitDate: string;
    readonly sourceSizeBytes: number;
    readonly checkedAt: string;
    readonly downloadedAt?: string;
    readonly expectedSha256?: string;
  },
  reportProgress: (progress: ParseProgress) => void,
): Promise<{
  readonly counts: ParseCounts;
  readonly candidate: DiscoveryCandidate | undefined;
  readonly rejectionDiagnostics: RejectionDiagnostics;
  readonly normalizationDiagnostics: NormalizationDiagnostics;
  readonly sha256: string;
}> {
  const fileStats = await stat(path);

  if (fileStats.size !== provenance.sourceSizeBytes || fileStats.size > MAX_SOURCE_BYTES) {
    throw new Error(`Retained ${source.provider} source size does not match its Git metadata`);
  }

  const sha256 = createHash('sha256');
  const gitBlobHash = createHash('sha1').update(`blob ${provenance.sourceSizeBytes}\0`);
  let bytesRead = 0;

  async function* hashAndForward(): AsyncGenerator<Buffer> {
    for await (const chunk of createReadStream(path)) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

      bytesRead += buffer.byteLength;
      sha256.update(buffer);
      gitBlobHash.update(buffer);
      yield buffer;
    }
  }

  const parsed = await parseSourcingCsvStream(
    Readable.from(hashAndForward()),
    source,
    slug,
    provenance,
    reportProgress,
  );
  const actualSha256 = sha256.digest('hex');
  const actualBlobSha = gitBlobHash.digest('hex');

  if (bytesRead !== provenance.sourceSizeBytes || actualBlobSha !== provenance.blobSha) {
    throw new Error(`Retained ${source.provider} source failed Git blob integrity verification`);
  }

  if (provenance.expectedSha256 !== undefined && actualSha256 !== provenance.expectedSha256) {
    throw new Error(`Retained ${source.provider} source failed SHA-256 integrity verification`);
  }

  return { ...parsed, sha256: actualSha256 };
}

async function readManifest(): Promise<CatalogManifest> {
  try {
    const value = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as Partial<CatalogManifest>;

    if (
      value.schemaVersion !== 1 ||
      typeof value.sources !== 'object' ||
      value.sources === null ||
      Array.isArray(value.sources) ||
      (value.revisions !== undefined &&
        (typeof value.revisions !== 'object' ||
          value.revisions === null ||
          Array.isArray(value.revisions)))
    ) {
      throw new Error('Unsupported or invalid sourcing manifest schema');
    }

    return {
      schemaVersion: 1,
      sources: value.sources,
      revisions: value.revisions ?? {},
    } as CatalogManifest;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) {
      return { schemaVersion: 1, sources: {}, revisions: {} };
    }

    throw error;
  }
}

async function writeManifest(manifest: CatalogManifest): Promise<void> {
  await mkdir(CATALOG_ROOT, { recursive: true });
  const temporaryPath = `${MANIFEST_PATH}.${randomUUID()}.tmp`;

  try {
    await writeFile(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
    await rename(temporaryPath, MANIFEST_PATH);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);

    return true;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) {
      return false;
    }

    throw error;
  }
}

async function githubError(response: Response, fallback: string): Promise<string> {
  const body = await response.text().catch(() => '');
  const detail = body.length > 0 ? `: ${body.slice(0, 500)}` : '';

  if (
    (response.status === 403 || response.status === 429) &&
    (response.headers.has('x-ratelimit-remaining') || response.status === 429)
  ) {
    const reset = response.headers.get('x-ratelimit-reset');
    const retryAfter = response.headers.get('retry-after');
    const guidance =
      retryAfter !== null
        ? `; retry after ${retryAfter} seconds`
        : reset !== null && Number.isFinite(Number(reset))
          ? `; reset at ${new Date(Number(reset) * 1000).toISOString()}`
          : '';

    return `${fallback} (GitHub API rate limit reached${guidance})${detail}`;
  }

  return `${fallback} (HTTP ${response.status})${detail}`;
}

function githubAuthorizationHeaders(): Record<string, string> {
  const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();

  return token === undefined || token.length === 0 ? {} : { authorization: `Bearer ${token}` };
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === code;
}

function formatBytes(bytes: number): string {
  if (bytes < 1_000_000) {
    return `${(bytes / 1_000).toFixed(1)} kB (${bytes.toLocaleString('en-US')} bytes)`;
  }

  return `${(bytes / 1_000_000).toFixed(2)} MB (${bytes.toLocaleString('en-US')} bytes)`;
}
