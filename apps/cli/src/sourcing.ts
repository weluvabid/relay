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
const MANIFEST_RELATIVE_PATH = '.relay/catalog/manifest.json';
const DEFAULT_REVALIDATION_INTERVAL_HOURS = 24;
const MAX_REVALIDATION_INTERVAL_HOURS = 8_760;
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const EXPECTED_HEADERS = ['name', 'slug', 'url'];
const PARSER_VERSION = 'csv-parse@7.0.3+relay-sourcing-v6';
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

interface UpstreamMetadata {
  readonly sourceRef: string;
  readonly sourceCommitSha: string;
  readonly sourceUpdatedAt: string;
  readonly sourceFingerprint: string;
  readonly downloadUrl: string;
  readonly size: number;
  readonly etag?: string;
}

interface SourceMetadata {
  readonly provider: SourcingProvider;
  readonly repository: string;
  readonly sourcePath: string;
  readonly sourceRef: string;
  readonly sourceFingerprint: string;
  readonly sourceCommitSha?: string;
  readonly sourceUpdatedAt?: string;
  /** Legacy field read when migrating manifests created by earlier sourcing versions. */
  readonly blobSha?: string;
  readonly etag?: string;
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
  readonly candidateFilePath?: string;
  readonly summary: Readonly<Record<string, unknown>>;
}

export function sourceSourcingSlug(options: {
  readonly provider: SourcingProvider;
  readonly slug: string;
  readonly approveDownload: boolean;
  readonly dryRun: boolean;
  readonly signal?: AbortSignal;
  readonly forceRefresh?: boolean;
  readonly quiet?: boolean;
}): Promise<SourcingResult> {
  return sourceSourcing(options);
}

export function sourceSourcingCatalog(options: {
  readonly provider: SourcingProvider;
  readonly approveDownload: boolean;
  readonly dryRun: boolean;
  readonly signal?: AbortSignal;
  readonly forceRefresh?: boolean;
  readonly quiet?: boolean;
  readonly allowStale?: boolean;
  readonly reuseStaleMetadata?: boolean;
}): Promise<SourcingResult> {
  return sourceSourcing(options);
}

async function sourceSourcing(options: {
  readonly provider: SourcingProvider;
  readonly slug?: string;
  readonly approveDownload: boolean;
  readonly dryRun: boolean;
  readonly signal?: AbortSignal;
  readonly forceRefresh?: boolean;
  readonly quiet?: boolean;
  readonly allowStale?: boolean;
  readonly reuseStaleMetadata?: boolean;
}): Promise<SourcingResult> {
  const source = getProviderSource(options.provider);
  const signal = options.signal ?? new AbortController().signal;
  const previousManifest = await readManifest();
  const previous = previousManifest.sources[options.provider];
  const revalidationIntervalMs = getRevalidationIntervalMs();
  const now = Date.now();
  const cachedUpstream =
    options.forceRefresh === true
      ? undefined
      : getFreshCachedMetadata(source, previous, now, revalidationIntervalMs);
  let metadataRevalidated = cachedUpstream === undefined;
  let staleSource = false;
  let upstream: UpstreamMetadata;

  if (cachedUpstream !== undefined) {
    upstream = cachedUpstream;
  } else if (options.reuseStaleMetadata === true) {
    if (options.allowStale !== true) {
      throw new Error('Reusing a retained catalog revision requires allowStale');
    }

    const retained = await getRetainedSourceMetadata(source, options.provider, previous);

    if (retained === undefined) {
      throw new Error(`${options.provider} has no integrity-verified retained catalog revision`);
    }

    upstream = retained;
    metadataRevalidated = false;
    staleSource = true;
  } else {
    try {
      upstream = await fetchSourceMetadata(source, signal);
    } catch (error) {
      if (signal.aborted || options.allowStale !== true) throw error;

      const retained = await getRetainedSourceMetadata(source, options.provider, previous);

      if (retained === undefined) throw error;

      upstream = retained;
      metadataRevalidated = false;
      staleSource = true;
    }
  }

  const checkedAt = metadataRevalidated
    ? new Date().toISOString()
    : (previous?.checkedAt ?? new Date().toISOString());
  const nextMetadataCheckAt = new Date(
    Date.parse(checkedAt) + revalidationIntervalMs,
  ).toISOString();
  const revisionKey = `${options.provider}:${upstream.sourceFingerprint}`;
  const matchingPrevious =
    previousManifest.revisions[revisionKey] ??
    (previous?.sourceFingerprint === upstream.sourceFingerprint ? previous : undefined);
  const artifactRelativePath = `.relay/catalog/revisions/${upstream.sourceFingerprint}/${options.provider}.csv`;
  const artifactPath = join(process.cwd(), artifactRelativePath);
  const localArtifactAvailable = await fileExists(artifactPath);
  const downloadRequired = !localArtifactAvailable;

  const preflight = {
    engine: 'sourcing',
    provider: options.provider,
    ...(options.slug === undefined ? { scope: 'catalog' } : { slug: options.slug }),
    repository: REPOSITORY,
    sourcePath: source.sourcePath,
    sourceRef: source.sourceRef,
    upstreamSourceFingerprint: upstream.sourceFingerprint,
    upstreamSourceCommitSha: upstream.sourceCommitSha,
    upstreamSourceUpdatedAt: upstream.sourceUpdatedAt,
    metadataRevalidated,
    metadataRevalidationIntervalHours: revalidationIntervalMs / 3_600_000,
    nextMetadataCheckAt,
    upstreamEtag: upstream.etag,
    checkedAt,
    sourceSizeBytes: upstream.size,
    downloadRequired,
    estimatedDownloadBytes: downloadRequired ? upstream.size : 0,
    estimatedAdditionalDiskBytes: downloadRequired ? upstream.size : 0,
    approvalRequired: !options.dryRun && !options.approveDownload,
    downloadApprovalRequired: !options.dryRun && !options.approveDownload && downloadRequired,
    localArtifactAvailable,
    dryRun: options.dryRun,
    staleSource,
    nextCommand:
      options.slug === undefined
        ? `pnpm relay sourcing ${options.provider} --all --yes`
        : `pnpm relay sourcing ${options.provider} --slug ${options.slug} --yes`,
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
    if (options.quiet === true) return;

    process.stderr.write(
      `  parsed ${progress.parsedRows.toLocaleString('en-US')} rows ` +
        `(accepted ${progress.acceptedRows.toLocaleString('en-US')}, ` +
        `rejected ${progress.rejectedRows.toLocaleString('en-US')})\n`,
    );
  };

  const sourcingTarget = options.slug ?? 'catalog';

  if (options.quiet !== true) {
    process.stderr.write(
      `Sourcing ${options.provider}/${sourcingTarget}: ${transferDescription}\n`,
    );
  }

  let counts: ParseCounts;
  let rejectionDiagnostics: RejectionDiagnostics;
  let normalizationDiagnostics: NormalizationDiagnostics;
  let candidate: DiscoveryCandidate | undefined;
  let downloadedAt = matchingPrevious?.downloadedAt;
  let sha256 = matchingPrevious?.sha256;
  let downloadedBytes = matchingPrevious?.downloadedBytes;
  const catalogRoot = getCatalogRoot();
  const candidateFilePath =
    options.slug === undefined
      ? join(catalogRoot, 'staging', `${options.provider}-${randomUUID()}.candidates.jsonl`)
      : undefined;
  let candidateFile: Awaited<ReturnType<typeof open>> | undefined;
  const onCandidate =
    candidateFilePath === undefined
      ? undefined
      : async (value: DiscoveryCandidate): Promise<void> => {
          await candidateFile?.writeFile(`${JSON.stringify(value)}\n`);
        };

  if (candidateFilePath !== undefined) {
    await mkdir(join(catalogRoot, 'staging'), { recursive: true });
    candidateFile = await open(candidateFilePath, 'wx');
  }

  try {
    if (localArtifactAvailable) {
      const parsed = await parseSourcingFile(
        artifactPath,
        source,
        options.slug,
        {
          ...upstream,
          checkedAt,
          ...(downloadedAt === undefined ? {} : { downloadedAt }),
          ...(matchingPrevious?.sha256 === undefined
            ? {}
            : { expectedSha256: matchingPrevious.sha256 }),
        },
        reportProgress,
        onCandidate,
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
        options.quiet === true,
        onCandidate,
      );

      counts = result.counts;
      rejectionDiagnostics = result.rejectionDiagnostics;
      normalizationDiagnostics = result.normalizationDiagnostics;
      candidate = result.candidate;
      downloadedAt = result.downloadedAt;
      sha256 = result.sha256;
      downloadedBytes = result.downloadedBytes;
      await mkdir(join(catalogRoot, 'revisions', upstream.sourceFingerprint), { recursive: true });
      await rename(result.temporaryPath, artifactPath);
    }

    await candidateFile?.sync();
  } catch (error) {
    await candidateFile?.close();

    if (candidateFilePath !== undefined) {
      await rm(candidateFilePath, { force: true });
    }

    throw error;
  }

  await candidateFile?.close();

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

  try {
    await writeManifest({
      schemaVersion: 1,
      sources: { ...previousManifest.sources, [options.provider]: metadata },
      revisions: { ...previousManifest.revisions, [revisionKey]: metadata },
    });
  } catch (error) {
    if (candidateFilePath !== undefined) {
      await rm(candidateFilePath, { force: true });
    }

    throw error;
  }

  return {
    candidate,
    ...(candidateFilePath === undefined ? {} : { candidateFilePath }),
    summary: {
      ...preflight,
      downloaded: downloadRequired,
      ...(options.slug === undefined
        ? { uniqueCandidates: counts.acceptedRows - counts.duplicateRows }
        : { slugFound: candidate !== undefined }),
      downloadedAt: metadata.downloadedAt,
      parsedAt: metadata.parsedAt,
      sha256: metadata.sha256,
      // This summary describes the current invocation; the manifest retains the
      // historical byte count for the artifact itself.
      downloadedBytes: downloadRequired ? (downloadedBytes ?? upstream.size) : 0,
      staleSource,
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
  slug: string | undefined,
  provenance: {
    readonly sourceFingerprint: string;
    readonly sourceRef: string;
    readonly checkedAt: string;
    readonly downloadedAt?: string;
  },
  onProgress?: (progress: ParseProgress) => void,
  onCandidate?: (candidate: DiscoveryCandidate) => void | Promise<void>,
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
  const seenBoardIds = new Set<string>();
  let headersSeen = false;
  let lastProgressAt = Date.now();

  if (slug === undefined && onCandidate === undefined) {
    throw new Error('Full-catalog parsing requires an onCandidate handler');
  }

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

      if (slug !== undefined && slugMatches(source.provider, normalizedSlug, slug)) {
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
          sourceFingerprint: provenance.sourceFingerprint,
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

      if (slug === undefined) {
        const boardKey =
          source.provider === 'ashby'
            ? parsedCandidate.boardId.toLowerCase()
            : parsedCandidate.boardId;

        if (seenBoardIds.has(boardKey)) {
          duplicateRows += 1;
        } else {
          seenBoardIds.add(boardKey);
          await onCandidate?.(parsedCandidate);
        }
      } else if (slugMatches(source.provider, normalizedSlug, slug)) {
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

  if (slug !== undefined && targetMatches > 1) {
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

function getCatalogRoot(): string {
  return join(process.cwd(), '.relay', 'catalog');
}

function getManifestPath(): string {
  return join(process.cwd(), MANIFEST_RELATIVE_PATH);
}

function getRevalidationIntervalMs(): number {
  const configuredHours = process.env.RELAY_CATALOG_REVALIDATION_INTERVAL_HOURS;

  if (configuredHours === undefined) {
    return DEFAULT_REVALIDATION_INTERVAL_HOURS * 3_600_000;
  }

  if (!/^[1-9]\d*$/u.test(configuredHours)) {
    throw new Error(
      `RELAY_CATALOG_REVALIDATION_INTERVAL_HOURS must be an integer between 1 and ${MAX_REVALIDATION_INTERVAL_HOURS}`,
    );
  }

  const hours = Number(configuredHours);

  if (!Number.isSafeInteger(hours) || hours > MAX_REVALIDATION_INTERVAL_HOURS) {
    throw new Error(
      `RELAY_CATALOG_REVALIDATION_INTERVAL_HOURS must be an integer between 1 and ${MAX_REVALIDATION_INTERVAL_HOURS}`,
    );
  }

  return hours * 3_600_000;
}

async function getRetainedSourceMetadata(
  source: ProviderSource,
  provider: SourcingProvider,
  previous: SourceMetadata | undefined,
): Promise<UpstreamMetadata | undefined> {
  if (
    previous === undefined ||
    previous.provider !== provider ||
    previous.repository !== REPOSITORY ||
    previous.sourcePath !== source.sourcePath ||
    previous.sourceRef !== source.sourceRef ||
    previous.sourceCommitSha === undefined ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(previous.sourceCommitSha) ||
    previous.sourceUpdatedAt === undefined ||
    !Number.isFinite(Date.parse(previous.sourceUpdatedAt)) ||
    previous.sha256 === undefined ||
    !/^[a-f0-9]{64}$/iu.test(previous.sha256) ||
    !Number.isSafeInteger(previous.sourceSizeBytes) ||
    previous.sourceSizeBytes <= 0 ||
    previous.sourceSizeBytes > MAX_SOURCE_BYTES
  ) {
    return undefined;
  }

  const expectedFingerprint = createHash('sha256')
    .update(`${source.sourcePath}:${previous.sourceCommitSha}`)
    .digest('hex');
  const expectedArtifactPath = `.relay/catalog/revisions/${expectedFingerprint}/${provider}.csv`;

  if (
    previous.sourceFingerprint !== expectedFingerprint ||
    previous.artifactPath !== expectedArtifactPath ||
    !(await fileExists(join(process.cwd(), expectedArtifactPath)))
  ) {
    return undefined;
  }

  return {
    sourceRef: source.sourceRef,
    sourceCommitSha: previous.sourceCommitSha,
    sourceUpdatedAt: previous.sourceUpdatedAt,
    sourceFingerprint: expectedFingerprint,
    downloadUrl: buildSourceCdnUrl(previous.sourceCommitSha, source.sourcePath),
    size: previous.sourceSizeBytes,
    ...(previous.etag === undefined ? {} : { etag: previous.etag }),
  };
}

function getFreshCachedMetadata(
  source: ProviderSource,
  previous: SourceMetadata | undefined,
  now: number,
  revalidationIntervalMs: number,
): UpstreamMetadata | undefined {
  if (previous === undefined) {
    return undefined;
  }

  if (
    previous.repository !== REPOSITORY ||
    previous.sourcePath !== source.sourcePath ||
    previous.sourceRef !== source.sourceRef ||
    previous.sourceCommitSha === undefined ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(previous.sourceCommitSha)
  ) {
    return undefined;
  }

  const expectedFingerprint = createHash('sha256')
    .update(`${source.sourcePath}:${previous.sourceCommitSha}`)
    .digest('hex');

  if (
    previous.sourceFingerprint !== expectedFingerprint ||
    previous.sourceUpdatedAt === undefined ||
    !Number.isFinite(Date.parse(previous.sourceUpdatedAt)) ||
    !Number.isSafeInteger(previous.sourceSizeBytes) ||
    previous.sourceSizeBytes <= 0 ||
    previous.sourceSizeBytes > MAX_SOURCE_BYTES
  ) {
    return undefined;
  }

  const checkedAt = Date.parse(previous.checkedAt);
  const metadataAge = now - checkedAt;

  if (!Number.isFinite(checkedAt) || metadataAge < 0 || metadataAge >= revalidationIntervalMs) {
    return undefined;
  }

  return {
    sourceRef: source.sourceRef,
    sourceCommitSha: previous.sourceCommitSha,
    sourceUpdatedAt: previous.sourceUpdatedAt,
    sourceFingerprint: previous.sourceFingerprint,
    downloadUrl: buildSourceCdnUrl(previous.sourceCommitSha, source.sourcePath),
    size: previous.sourceSizeBytes,
    ...(previous.etag === undefined ? {} : { etag: previous.etag }),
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
    sourceFingerprint: upstream.sourceFingerprint,
    sourceCommitSha: upstream.sourceCommitSha,
    sourceUpdatedAt: upstream.sourceUpdatedAt,
    ...(upstream.etag === undefined ? {} : { etag: upstream.etag }),
    sourceSizeBytes: options.downloadedBytes ?? upstream.size,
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

/** Build the branch URL used for the seed catalog. */
export function buildSourceCdnUrl(sourceRef: string, sourcePath: string): string {
  if (!/^[a-zA-Z0-9._/-]+$/u.test(sourceRef) || sourceRef.includes('..')) {
    throw new Error('Invalid source ref for source CDN URL');
  }

  if (!sourcePath.startsWith(`${SOURCE_DIRECTORY}/`) || sourcePath.includes('..')) {
    throw new Error('Invalid source path for source CDN URL');
  }

  return `https://cdn.jsdelivr.net/gh/${REPOSITORY}@${sourceRef}/${sourcePath}`;
}

/**
 * Resolve the latest commit touching this catalog file, then inspect the immutable
 * commit-pinned CDN artifact. GitHub is the freshness authority; jsDelivr is only
 * the byte-delivery layer.
 */
async function fetchSourceMetadata(
  source: ProviderSource,
  signal: AbortSignal,
): Promise<UpstreamMetadata> {
  const metadataUrl = new URL(`https://api.github.com/repos/${REPOSITORY}/commits`);

  metadataUrl.searchParams.set('path', source.sourcePath);
  metadataUrl.searchParams.set('sha', source.sourceRef);
  metadataUrl.searchParams.set('per_page', '1');

  const metadataResponse = await fetch(metadataUrl, {
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'relay-sourcing-engine',
      'x-github-api-version': '2026-03-10',
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });

  if (!metadataResponse.ok) {
    throw new Error(`GitHub source metadata request failed (HTTP ${metadataResponse.status})`);
  }

  const commits: unknown = await metadataResponse.json();

  if (!Array.isArray(commits) || commits.length === 0) {
    throw new Error(`GitHub returned no commit history for ${source.sourcePath}`);
  }

  const latestRecord: unknown = commits[0];

  if (typeof latestRecord !== 'object' || latestRecord === null || Array.isArray(latestRecord)) {
    throw new Error(`GitHub returned an invalid commit record for ${source.sourcePath}`);
  }

  const latest = latestRecord as {
    readonly sha?: unknown;
    readonly commit?: {
      readonly committer?: { readonly date?: unknown } | null;
    };
  };
  const sourceCommitSha = latest.sha;
  const lastModified = latest.commit?.committer?.date;

  if (
    typeof sourceCommitSha !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(sourceCommitSha)
  ) {
    throw new Error(`GitHub returned an invalid commit SHA for ${source.sourcePath}`);
  }

  if (typeof lastModified !== 'string' || !Number.isFinite(Date.parse(lastModified))) {
    throw new Error(`GitHub returned an invalid last-modified date for ${source.sourcePath}`);
  }

  const sourceUpdatedAt = new Date(lastModified).toISOString();
  const downloadUrl = buildSourceCdnUrl(sourceCommitSha, source.sourcePath);
  const response = await fetch(downloadUrl, {
    method: 'HEAD',
    headers: { 'user-agent': 'relay-sourcing-engine' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });

  if (!response.ok) {
    throw new Error(`jsDelivr source metadata request failed (HTTP ${response.status})`);
  }

  const etag = response.headers.get('etag') ?? undefined;
  const contentLength = response.headers.get('content-length');
  const size = contentLength === null ? 0 : Number(contentLength);

  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_SOURCE_BYTES) {
    throw new Error(
      `jsDelivr returned an invalid or oversized source length for ${source.sourcePath}`,
    );
  }

  // The path-specific commit SHA remains stable even when the CDN omits ETag.
  // ETag and size are retained as delivery diagnostics, not freshness authority.
  const sourceFingerprint = createHash('sha256')
    .update(`${source.sourcePath}:${sourceCommitSha}`)
    .digest('hex');

  return {
    sourceRef: source.sourceRef,
    sourceCommitSha,
    sourceUpdatedAt,
    sourceFingerprint,
    downloadUrl,
    size,
    ...(etag === undefined ? {} : { etag }),
  };
}

async function downloadAndParse(
  source: ProviderSource,
  upstream: UpstreamMetadata,
  slug: string | undefined,
  checkedAt: string,
  signal: AbortSignal,
  reportProgress: (progress: ParseProgress) => void,
  quiet: boolean,
  onCandidate?: (candidate: DiscoveryCandidate) => void | Promise<void>,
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
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
  });

  if (!response.ok || response.body === null) {
    throw new Error(`${source.provider} source download failed (HTTP ${response.status})`);
  }

  const stagingDirectory = join(getCatalogRoot(), 'staging');

  await mkdir(stagingDirectory, { recursive: true });
  const temporaryPath = join(stagingDirectory, `${source.provider}-${randomUUID()}.csv.part`);
  const file = await open(temporaryPath, 'wx');
  const hash = createHash('sha256');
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

      if (actualBytes > MAX_SOURCE_BYTES) {
        throw new Error(`${source.provider} source exceeded the configured size limit`);
      }

      hash.update(buffer);
      await file.writeFile(buffer);

      if (!quiet && actualBytes - lastProgressBytes >= 1_000_000) {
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
      onCandidate,
    );

    counts = parsed.counts;
    candidate = parsed.candidate;
    rejectionDiagnostics = parsed.rejectionDiagnostics;
    normalizationDiagnostics = parsed.normalizationDiagnostics;

    await file.sync();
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
  slug: string | undefined,
  provenance: {
    readonly sourceFingerprint: string;
    readonly sourceRef: string;
    readonly checkedAt: string;
    readonly downloadedAt?: string;
    readonly expectedSha256?: string;
  },
  reportProgress: (progress: ParseProgress) => void,
  onCandidate?: (candidate: DiscoveryCandidate) => void | Promise<void>,
): Promise<{
  readonly counts: ParseCounts;
  readonly candidate: DiscoveryCandidate | undefined;
  readonly rejectionDiagnostics: RejectionDiagnostics;
  readonly normalizationDiagnostics: NormalizationDiagnostics;
  readonly sha256: string;
}> {
  const fileStats = await stat(path);

  if (fileStats.size > MAX_SOURCE_BYTES) {
    throw new Error(`Retained ${source.provider} source exceeds the configured size limit`);
  }

  const sha256 = createHash('sha256');

  async function* hashAndForward(): AsyncGenerator<Buffer> {
    for await (const chunk of createReadStream(path)) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

      sha256.update(buffer);
      yield buffer;
    }
  }

  const parsed = await parseSourcingCsvStream(
    Readable.from(hashAndForward()),
    source,
    slug,
    provenance,
    reportProgress,
    onCandidate,
  );
  const actualSha256 = sha256.digest('hex');

  if (provenance.expectedSha256 !== undefined && actualSha256 !== provenance.expectedSha256) {
    throw new Error(`Retained ${source.provider} source failed SHA-256 integrity verification`);
  }

  return { ...parsed, sha256: actualSha256 };
}

async function readManifest(): Promise<CatalogManifest> {
  try {
    const value = JSON.parse(await readFile(getManifestPath(), 'utf8')) as Partial<CatalogManifest>;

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

    const migrateRecords = (
      records: Readonly<Record<string, unknown>>,
    ): Readonly<Record<string, SourceMetadata>> =>
      Object.fromEntries(
        Object.entries(records).map(([key, raw]) => {
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            throw new Error(`Invalid sourcing manifest record: ${key}`);
          }

          const record = raw as Partial<SourceMetadata>;
          const sourceFingerprint = record.sourceFingerprint ?? record.blobSha;

          if (typeof sourceFingerprint !== 'string' || sourceFingerprint.length === 0) {
            throw new Error(`Sourcing manifest record has no source fingerprint: ${key}`);
          }

          return [key, { ...record, sourceFingerprint } as SourceMetadata];
        }),
      );

    return {
      schemaVersion: 1,
      sources: migrateRecords(value.sources),
      revisions: migrateRecords(value.revisions ?? {}),
    };
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) {
      return { schemaVersion: 1, sources: {}, revisions: {} };
    }

    throw error;
  }
}

async function writeManifest(manifest: CatalogManifest): Promise<void> {
  const catalogRoot = getCatalogRoot();
  const manifestPath = getManifestPath();

  await mkdir(catalogRoot, { recursive: true });
  const temporaryPath = `${manifestPath}.${randomUUID()}.tmp`;

  try {
    await writeFile(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
    await rename(temporaryPath, manifestPath);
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

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === code;
}

function formatBytes(bytes: number): string {
  if (bytes < 1_000_000) {
    return `${(bytes / 1_000).toFixed(1)} kB (${bytes.toLocaleString('en-US')} bytes)`;
  }

  return `${(bytes / 1_000_000).toFixed(2)} MB (${bytes.toLocaleString('en-US')} bytes)`;
}
