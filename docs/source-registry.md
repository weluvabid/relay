# Source registry

Relay separates company identity, ATS source identity, and operational board state. This model allows one company to connect to multiple ATS providers while each board retains its own verification and synchronization lifecycle.

## Three identities

- **Company:** normalized canonical website domain; represents the organization across ATS providers.
- **ATS source:** `sourceKey = <provider>:<canonical board ID>`; represents a discovered provider source and its provenance.
- **Operational board:** `(provider, boardId)`; owns verification status, sync state, and jobs.

A company can own several ATS sources. Display names and aliases remain descriptive metadata; the canonical domain is the company key.

### Provider identity

`boardId` is Relay's canonical source identity. `providerBoardId` is the identifier passed to the provider adapter. They match for Ashby, Greenhouse, Lever, SmartRecruiters, Workable, Recruitee, Teamtailor, and Pinpoint.

Workday uses a tenant-scoped Relay board ID in the form `workday~<tenant>~<site>`, while preserving the case-sensitive provider site ID in `providerBoardId`. Adapter requests receive the provider ID and complete tenant career-site URL. This keeps same-named sites in different Workday tenants distinct. The Workday adapter remains part of the frozen repository while further Workday work is on hold.

## Provenance and verification

Discovery candidates can carry structured provenance. Relay retains the latest discovery evidence on the ATS source and records every observed source URL in `ats_source_urls`. The `(source_key, url)` primary key makes repeated imports idempotent.

Company provenance is stored independently from source provenance. Company enrichment links a verified ATS source to a canonical company domain using an operator-supplied evidence URL.

Verification history is append-only in `board_verification_attempts`. Each observation records status, timestamp, job count, and failure context. The current operational status remains on the board projection.

Catalog confidence and operational eligibility are separate:

- `ats_sources.status` describes source catalog confidence.
- `boards.status` describes operational board eligibility.
- `lastVerifiedAt` advances monotonically as newer verification results are accepted.

A temporary provider outage is recorded as an operational observation while the source's catalog history remains available.

## Import and export

The CLI accepts JSON arrays and newline-delimited JSON candidate files:

```sh
pnpm relay boards import --file candidates.json
pnpm relay boards import --file candidates.jsonl

pnpm relay sources list --provider greenhouse --limit 100
pnpm relay sources export --file ./registry.jsonl
```

JSONL imports are streamed, validated with source line numbers, and persisted in batches of 500 using a bounded worker pool of eight concurrent source upserts. Source and source-URL upserts are idempotent, so an interrupted import can be replayed from the beginning.

Source exports are deterministic JSONL snapshots with a SHA-256 checksum and schema version in the command result. Exports are capped at 100,000 records per invocation; use provider filters to split larger catalogs.

The API exposes `GET /v1/sources`; GraphQL exposes `sources`. Both support provider and pagination filters. `GET /v1/boards` and GraphQL `boards` expose the operational board registry.

## Internal catalog freshness and resynchronization

The ATS company catalogs are internal sourcing inputs, not a user-facing search or data source. Relay checks the latest GitHub commit touching each provider CSV and records its commit SHA and committer timestamp as `sourceUpdatedAt`. The commit SHA is the freshness identity; the timestamp is human-readable source-update metadata.

Metadata is revalidated on demand at a 24-hour default interval. Set `RELAY_CATALOG_REVALIDATION_INTERVAL_HOURS` to change the interval, or pass `--force-refresh` to bypass the local metadata cache. The manifest keeps `sourceUpdatedAt`, `checkedAt`, `downloadedAt`, and `parsedAt` separate. An unchanged commit reuses its retained artifact when present and avoids a catalog download; if that artifact is missing, Relay fetches the same pinned revision again. A changed commit downloads the new immutable commit-pinned artifact through jsDelivr, verifies and retains the bytes, then runs the existing streaming parser and candidate import path. GitHub metadata is the freshness authority; jsDelivr is only the CDN delivery layer. A source's age alone does not trigger a download after its current revision has been revalidated.

## Cross-provider company candidates

Use the read-only CLI report to find company names appearing in more than one ATS provider catalog:

```sh
pnpm relay companies candidates --limit 50
pnpm relay --json companies candidates --limit 100 --offset 100
```

Matching is deliberately conservative: Relay applies Unicode compatibility normalization, case folding, punctuation removal, and whitespace collapse, then requires an exact normalized-name match across at least two distinct providers. Legal suffixes are retained. Each result includes the matched source records and their current statuses.

These are suggestions for operator review, not canonical company identity. The report does not merge sources, create company records, or change verification state. Use the company-domain enrichment workflow below to link verified sources after confirming their official domain.

## Company-domain enrichment

Verified ATS sources can be linked to a canonical company using an explicit JSONL enrichment file:

```sh
pnpm relay companies import-enrichment --file ./company-enrichment.jsonl
```

Each line contains:

```json
{
  "provider": "ashby",
  "boardId": "acme",
  "canonicalDomain": "acme.com",
  "displayName": "Acme Corporation",
  "evidenceUrl": "https://www.acme.com/careers",
  "evidenceType": "official_careers_page"
}
```

The importer normalizes the domain, checks that the evidence URL uses the domain or one of its subdomains, and requires an already verified ATS source with a verification timestamp. The operator supplies the evidence URL.

Each source link is committed in its own Serializable transaction with bounded conflict retries. Existing links to a different canonical domain are surfaced as conflicts. Multiple verified ATS sources can share one company record. The importer validates the file before writing, processes rows with concurrency eight, and reports partial failures with source line numbers. Successful rows remain committed and can be replayed after correcting failed rows.

## Persistence model

The source catalog uses a versioned record contract (`schemaVersion: 1`). Source URLs and discovery evidence are persisted separately from the operational board projection. Verification attempts retain history while the board stores the latest accepted status. This gives imports, audits, and operational syncs clear ownership of their data.
