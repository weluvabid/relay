# Source registry

Relay keeps company identity, ATS source identity, and operational board state separate. Source catalog records carry an explicit `schemaVersion` (`1`) so exported or cached records can be validated against a known contract as the catalog evolves.

- **Company** is identified by a normalized company website hostname. Display names are descriptive metadata, not identifiers.
- **ATS source** is identified by `sourceKey = <provider>:<canonical board ID>`. A company can own multiple sources, including sources from different ATS providers.
- **Operational board** retains sync and verification projection state. Verification attempts are stored independently so the latest projection does not erase history.

## Provider identity

`boardId` is Relay's canonical source identity. `providerBoardId` is the identifier passed to the ATS adapter. They are equal for Ashby, Greenhouse, Lever, SmartRecruiters, Workable, Recruitee, Teamtailor and Pinpoint. Lever keeps its global-versus-EU endpoint in `careerSiteUrl`; its adapter uses that URL to select the matching regional API host.

Workday is tenant-scoped: Relay uses `workday~<tenant>~<site>` as `boardId` and preserves the case-sensitive Workday site identifier in `providerBoardId`. Adapter calls receive the provider identifier and the full tenant career-site URL. Jobs returned by the adapter are rewritten to the canonical Relay board ID before persistence. This prevents two Workday tenants that happen to use the same site identifier from colliding in the board, sync-run or job keys.

The identity migration adds `provider_board_id`, canonicalizes existing Workday board IDs when a complete Workday career-site URL is present, and cascades the key change through dependent rows. Workday board IDs in API/CLI results therefore change from the provider site slug to the tenant-scoped Relay ID; use `providerBoardId` only when constructing provider adapter requests. Existing Workday records without a career-site URL are retained with their legacy identity; they need to be rediscovered with a complete URL to become tenant-scoped. Pending outbox payloads and aggregate/dedupe keys are rewritten to the canonical ID before the board-key migration; already-dispatched events remain immutable historical records.

## Provenance and verification

Discovery candidates can include a JSON provenance object. Relay preserves the latest discovery evidence on the ATS source and stores every observed source URL in `ats_source_urls`, whose `(source_key, url)` primary key makes retries idempotent. Company provenance is stored separately.

`board_verification_attempts` records every verification observation, including stale observations that do not replace the current board projection. Read history through `GET /v1/boards/:provider/:boardId/verifications` or `boards verifications <provider> <board-id>`; results are newest-first and offset-paginated. `ats_sources.status` describes catalog confidence; `boards.status` describes operational eligibility. A temporary provider outage does not demote a catalog source that has already been verified. `lastVerifiedAt` is monotonic.

## Import and query

The CLI accepts JSON arrays and newline-delimited JSON candidate files:

```sh
pnpm relay boards import --file candidates.json
pnpm relay boards import --file candidates.jsonl
pnpm relay sources list --provider workday --limit 100
pnpm relay sources export --file ./registry.jsonl
```

JSONL is read incrementally and persisted in batches of 500. Each batch uses a bounded worker pool of eight concurrent source upserts. Upserts and source-URL inserts are idempotent, so an interrupted JSONL import can be safely replayed from the beginning. The CLI reports the number of committed candidates and batches. Malformed records include their source line number.

The API exposes `GET /v1/sources` and GraphQL `sources` with provider and offset-pagination filters. `sources export` writes a deterministic JSONL snapshot with a SHA-256 checksum and schema version in its command result; the file can be committed as a versioned registry artifact. Exports are capped at 100,000 records per invocation; use `--provider` to split larger catalogs. `GET /v1/boards` and GraphQL `boards` remain the operational registry views.

## Deferred

External company datasets, domain enrichment, automated career-page crawling, and bulk catalog publication are intentionally deferred. The schema and import path do not assume any particular third-party dataset or its licence.
